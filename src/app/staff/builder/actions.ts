"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { logAudit, requireRole, requireStaff } from "@/lib/authz";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertCanGenerate, AiPolicyError, loadAiPolicy, type AiPolicy } from "@/lib/ai-policy";
import { callEngine, extractJson, type EngineKey, type EngineUsage } from "@/lib/ai-engine";
import { isEngineKey } from "@/lib/engine-rules";
import { loadEngineConfig, type LoadedEngine } from "@/lib/engine-config";
import {
  generateAssessmentContent,
  POST_GENERATION_RESERVE_MS,
  regenerateQuestion,
  translateAssessmentText,
  parallelAssessmentText,
  mapWithConcurrency,
  sumUsage,
  questionTotalFor,
  type ParallelItem,
  type ParallelResult,
  type AssessmentLength,
  type QuestionMix,
  type GenerationLanguage,
  type TranslationItem,
} from "@/lib/generation";
import { normalizePurpose as normalizePurposeKey } from "@/lib/purpose";
import { prepareContext, type ContextItem, MAX_REFERENCE_FILES, REFERENCE_FILE_MAX_CHARS } from "@/lib/ai-context";
import { MAX_COMPETENCIES } from "./new/types";
import { sectionMinimumProblems } from "@/lib/publish-checks";
import { parseOptionForm, toStoredOptions, type KeyOption } from "@/lib/answer-key";
import { formatKeyProblem, resolveFormat, responseFormatOf, withFormatColumn, RESPONSE_FORMAT_LABELS, type ResponseFormat } from "@/lib/response-format";
import { LEVELS, isLevelKey, includesLeadership, levelLabelFor, type LevelKey } from "@/lib/levels";
import { isDifficulty, resolveDifficulty, type Difficulty } from "@/lib/difficulty";
import { OPTIONAL_COLUMNS, writeWithOptionalColumns } from "@/lib/optional-columns";
import { followsSuggestion, manualAfterSave, suggestedTimeMinutes, timedQuestionFromRow, withFollowUpTime } from "@/lib/time-estimate";
import {
  BUILDER_PAGE_MAX_DURATION_MS,
  criticEngineOrder,
  criticSummary,
  flaggedCount,
  editedCount,
  questionTextChanged,
  mergeCriticStats,
  qualityAfterEdit,
  runCriticPass,
  withQualityColumn,
  type CriticCall,
  type CriticStats,
  type EngineChoiceRow,
} from "@/lib/critic";
import type { ChunkHook, GeneratedQuestion } from "@/lib/generation";
import { loadKeyCheck } from "@/lib/key-check-server";
import { flatPrompt } from "@/lib/case-files";
import { loadActiveAgent } from "@/lib/expert-agent-server";
import { isTestType, parseSuggestions, rankByPriority, suggestSystem, suggestUser, type Suggestion, type TestType } from "@/lib/competency-admin";
import { disputedCount, isKeyDisputed, judgeEngineOrder, judgeSummary, mergeJudgeStats, runJudgePass, type JudgeEngine, type JudgeStats } from "@/lib/judges";

export type AssessmentPurpose = "hiring" | "promotion" | "development";

const STAFF_ROLE_LIST = ["recruiter", "hiring_manager", "hr_admin", "org_admin", "system_admin"];

function normalizePurpose(raw: FormDataEntryValue | null): AssessmentPurpose {
  return raw === "promotion" || raw === "development" ? raw : "hiring";
}

export async function createAssessment(formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: org } = await supabase.from("organizations").select("id").limit(1).single();

  const title = String(formData.get("title") || "");
  const description = String(formData.get("description") || "");
  // Batch 40: left empty, the limit follows the suggested time from the
  // questions; a typed limit is the person's and is never overwritten.
  const typedLimit = String(formData.get("time_limit_minutes") ?? "").trim();
  const typed = Number(typedLimit);
  const setByHand = typedLimit !== "" && Number.isFinite(typed) && typed >= 1 && typed <= 480;
  const timeLimit = setByHand ? typed : 60;
  const purpose = normalizePurpose(formData.get("purpose"));
  // Manual and blank assessments get the default AI engine too, so open
  // answers can be scored (plan v2, section 9, item 5).
  const policy = await loadAiPolicy(supabase);

  const { data, error } = await insertAssessmentRow(supabase, {
    organization_id: org?.id,
    title,
    description,
    time_limit_minutes: timeLimit,
    time_limit_manual: setByHand,
    created_by: user!.id,
    status: "draft",
    purpose,
    engine: policy.defaultEngine,
  });

  if (error || !data) redirect("/staff/builder?error=" + encodeURIComponent(error?.message || "Failed"));
  redirect(`/staff/builder/${data.id}`);
}

const LOCKED_MESSAGE = "Candidates have started this assessment, so its questions are locked. Make a copy to change them.";

// True once any candidate has started an attempt. Enforced in the database too
// (questions_lock_guard); checking here gives the staff member a clear message.
async function isLockedForEditing(supabase: Awaited<ReturnType<typeof createClient>>, assessmentId: string): Promise<boolean> {
  const { data } = await supabase.rpc("assessment_is_locked", { p_assessment_id: assessmentId });
  return data === true;
}

type Db = Awaited<ReturnType<typeof createClient>>;

// Inserts an assessment row. difficulty (0032) and time_limit_manual (0035)
// may not exist yet: the row is then saved without the missing column (and a
// limit without time_limit_manual is never changed automatically, see
// followsSuggestion).
async function insertAssessmentRow(supabase: Db, values: Record<string, unknown>) {
  return writeWithOptionalColumns(values, OPTIONAL_COLUMNS.assessments, (v) => supabase.from("assessments").insert(v).select("id").single());
}

// Bulk-inserts question rows. response_format (0033) and quality (0034) may
// not exist yet: the rows are then saved without the missing column.
async function insertQuestionRows(supabase: Db, rows: Record<string, unknown>[]) {
  return writeWithOptionalColumns(rows, OPTIONAL_COLUMNS.questions, (v) => supabase.from("questions").insert(v));
}

// The company strategy (Batch 48, org_strategy). Empty before migration 0041.
async function loadStrategy(supabase: Db): Promise<string> {
  try {
    const { data } = await supabase.from("org_strategy").select("strategy").eq("id", 1).maybeSingle();
    return typeof data?.strategy === "string" ? data.strategy : "";
  } catch {
    return "";
  }
}

const GENERAL_TITLE: Record<GenerationLanguage, string> = {
  en: "General competency test",
  az: "Ümumi kompetensiya testi",
  ru: "Общий тест компетенций",
};

// Shared cases of a test (Batch 46), by id. Empty before migration 0039.
async function loadCases(supabase: Db, assessmentId: string): Promise<Map<string, { title: string; body: string }>> {
  const { data } = await supabase.from("case_files").select("id, title, body").eq("assessment_id", assessmentId);
  return new Map(((data || []) as { id: string; title: string; body: string }[]).map((c) => [c.id, { title: c.title, body: c.body }]));
}


// Batch 40: the suggested time for a test, from its current questions.
async function loadSuggestedTime(supabase: Db, assessmentId: string) {
  const [{ data: assessment }, { data: sections }, { data: cases }] = await Promise.all([
    supabase.from("assessments").select("*").eq("id", assessmentId).maybeSingle(),
    supabase.from("assessment_sections").select("questions(*)").eq("assessment_id", assessmentId),
    // Batch 46: a linked question is read with its case. Empty before 0039.
    supabase.from("case_files").select("id, title, body").eq("assessment_id", assessmentId),
  ]);
  const level = isLevelKey(assessment?.target_level) ? (assessment!.target_level as LevelKey) : null;
  const caseBody = new Map(((cases || []) as { id: string; title: string; body: string }[]).map((c) => [c.id, `${c.title}\n\n${c.body}`]));
  const questions = (sections || []).flatMap((s) =>
    ((s.questions || []) as (Parameters<typeof timedQuestionFromRow>[0] & { case_file_id?: string | null; case_update?: string | null })[]).map((q) => {
      const body = q.case_file_id ? caseBody.get(q.case_file_id) : undefined;
      return timedQuestionFromRow(body ? { ...q, prompt: [body, q.case_update, q.prompt].filter(Boolean).join("\n\n") } : q);
    })
  );
  const base = suggestedTimeMinutes(questions, level);
  const openCount = questions.filter((q) => q.type === "text").length;
  const suggestion = (assessment as { follow_ups?: unknown } | null)?.follow_ups === true ? withFollowUpTime(base, openCount) : base;
  return { assessment: assessment as Record<string, unknown> | null, suggestion, questionCount: questions.length };
}

// After questions change, a draft whose limit nobody set by hand takes the
// new suggested time. Never fails the edit that called it.
async function syncSuggestedTime(supabase: Db, assessmentId: string) {
  try {
    const { assessment, suggestion } = await loadSuggestedTime(supabase, assessmentId);
    if (!assessment || !followsSuggestion(assessment) || assessment.time_limit_minutes === suggestion) return;
    if (await isLockedForEditing(supabase, assessmentId)) return;
    await supabase.from("assessments").update({ time_limit_minutes: suggestion }).eq("id", assessmentId);
  } catch {
    // The suggestion is a convenience; the reviewer can still set the limit.
  }
}

export async function addSection(assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  if (await isLockedForEditing(supabase, assessmentId)) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(LOCKED_MESSAGE));
  }
  const title = String(formData.get("title") || "");
  const competencyId = String(formData.get("competency_id") || "");

  const { data: lastSection } = await supabase
    .from("assessment_sections")
    .select("sequence")
    .eq("assessment_id", assessmentId)
    .order("sequence", { ascending: false })
    .limit(1)
    .maybeSingle();

  await supabase.from("assessment_sections").insert({
    assessment_id: assessmentId,
    title,
    competency_id: competencyId || null,
    sequence: ((lastSection as { sequence?: number } | null)?.sequence ?? 0) + 1,
  });

  revalidatePath(`/staff/builder/${assessmentId}`);
}

export async function addQuestion(sectionId: string, assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  function fail(message: string): never {
    redirect(`${back}?error=` + encodeURIComponent(message));
  }
  if (await isLockedForEditing(supabase, assessmentId)) fail(LOCKED_MESSAGE);

  const questionType = String(formData.get("question_type") || "text") === "mcq" ? "mcq" : "text";
  const prompt = String(formData.get("prompt") || "").trim();
  const competencyId = String(formData.get("competency_id") || "");
  const weight = Number(formData.get("weight") || 1);
  if (prompt.length < 10) fail("A question needs a prompt of at least 10 characters.");
  if (!Number.isFinite(weight) || weight <= 0) fail("The weight must be a number above zero.");

  // Same rules as editing a question (BLD-X-01): a multiple-choice question
  // needs two options with text, a score from 0 to 100 on each and exactly one
  // worth 100 (the best answer); letters are re-assigned after blanks are dropped.
  let options: KeyOption[] | null = null;
  // Answer format (Batch 38): only a multiple-choice question can use one.
  const format: ResponseFormat = questionType === "mcq" ? responseFormatOf(formData.get("response_format")) : "single";
  if (questionType === "mcq") {
    const parsed = parseOptionForm(optionFormFields(formData));
    if (!parsed.ok) fail(parsed.error);
    options = parsed.options;
    const formatProblem = formatKeyProblem(format, options);
    if (formatProblem) fail(`${RESPONSE_FORMAT_LABELS[format]}: this question ${formatProblem}.`);
  }

  const { data: last } = await supabase
    .from("questions")
    .select("sequence")
    .eq("section_id", sectionId)
    .order("sequence", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { error } = await supabase.from("questions").insert({
    section_id: sectionId,
    question_type: questionType,
    prompt,
    options,
    competency_id: competencyId || null,
    weight,
    sequence: ((last as { sequence?: number } | null)?.sequence ?? 0) + 1,
    // Left out for 'single', so adding an ordinary question works before 0033.
    ...(format !== "single" ? { response_format: format } : {}),
  });
  if (error) fail(error.message);

  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(back);
}

export async function publishAssessment(assessmentId: string, formData?: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const reviewed = formData?.get("reviewed") === "on";
  const acceptedFlagged = formData?.get("accept_flagged") === "on";

  // At least 3 questions per competency section (quality standard). Checked
  // here before the database publish, which does not know this rule.
  // questions(*) so the read works before and after 0034 adds quality.
  const { data: sections } = await supabase
    .from("assessment_sections")
    .select("title, competency_id, questions(*)")
    .eq("assessment_id", assessmentId);
  const problems = sectionMinimumProblems(
    (sections || []).map((s) => ({ title: s.title, competency_id: s.competency_id, questionCount: ((s.questions as unknown[]) || []).length }))
  );
  if (problems.length > 0) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(problems.join(" ")));
  }

  // Expert key check (Batch 42): blocks only when the Super Admin requires it.
  const keyCheck = await loadKeyCheck(
    supabase,
    assessmentId,
    (sections || []).flatMap((s) => (s.questions || []) as unknown as Parameters<typeof loadKeyCheck>[2])
  );
  if (keyCheck?.required && keyCheck.summary.accepted < keyCheck.summary.total) {
    redirect(
      `/staff/builder/${assessmentId}?error=` +
        encodeURIComponent(
          `Experts have accepted ${keyCheck.summary.accepted} of ${keyCheck.summary.total} answer keys. The Super Admin requires every key to pass the expert key check before publishing.`
        )
    );
  }

  // Critic flags (Batch 39) do not block publishing, but the reviewer must
  // confirm they looked at every question the AI could guess, including the
  // ones edited since and not re-checked.
  const allQuestions = (sections || []).flatMap((s) => ((s.questions as { quality?: unknown }[]) || []));
  const flagged = flaggedCount(allQuestions);
  const edited = editedCount(allQuestions);
  // Judge panel (section 8): a disputed key is confirmed with the same tick.
  const disputed = disputedCount(allQuestions);
  if (flagged + edited + disputed > 0 && !acceptedFlagged) {
    const parts = [
      ...(disputed > 0 ? [`${disputed} question${disputed === 1 ? " is" : "s are"} marked "Judges disagree"`] : []),
      ...(flagged > 0 ? [`${flagged} question${flagged === 1 ? " is" : "s are"} still marked "AI guessed this"`] : []),
      ...(edited > 0 ? [`${edited} question${edited === 1 ? " was" : "s were"} edited after the AI guessed ${edited === 1 ? "it" : "them"} and not checked again`] : []),
    ];
    redirect(
      `/staff/builder/${assessmentId}?error=` +
        encodeURIComponent(
          `${parts.join("; ")}. Tick the box to confirm you checked ${flagged + edited + disputed === 1 ? "it" : "them"}, or fix ${flagged + edited + disputed === 1 ? "it" : "them"} first.`
        )
    );
  }

  const { error } = await supabase.rpc("publish_assessment", { p_assessment_id: assessmentId, p_reviewed: reviewed });
  if (error) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(error.message));
  }
  if (flagged + edited + disputed > 0) {
    await logAudit({
      module: "assessments",
      action: "published_with_guessable_questions",
      targetType: "assessment",
      targetId: assessmentId,
      details: { flagged, editedNotRechecked: edited, judgesDisagree: disputed },
    });
  }
  revalidatePath(`/staff/builder/${assessmentId}`);
  revalidatePath("/staff/builder");
  redirect(`/staff/builder/${assessmentId}?added=` + encodeURIComponent("Your test is ready. You can invite candidates to it now."));
}

// Only HR admins (and above) may publish an AI-generated draft. Everyone else
// asks one of them: each active HR admin gets an in-app notice that links to
// the draft. Nothing is published and nothing changes on the draft itself.
const AI_PUBLISHER_ROLES = ["hr_admin", "org_admin", "system_admin"];

export async function requestPublishReview(assessmentId: string) {
  const me = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  const { data: draft } = await supabase.from("assessments").select("title, status, generated_by").eq("id", assessmentId).maybeSingle();
  if (!draft) redirect(`/staff/builder?error=` + encodeURIComponent("That test wasn't found."));
  if (draft.status !== "draft") redirect(`${back}?error=` + encodeURIComponent("Only a draft can be sent for approval."));
  if (AI_PUBLISHER_ROLES.includes(me.role)) redirect(`${back}?error=` + encodeURIComponent("You can publish this yourself."));

  const reader = createAdminClient() ?? supabase;
  const { data: approvers } = await reader.from("profiles").select("id").in("role", AI_PUBLISHER_ROLES).eq("status", "active");
  const ids = ((approvers || []) as { id: string }[]).map((a) => a.id);
  if (ids.length === 0) {
    redirect(`${back}?error=` + encodeURIComponent("There is no active HR admin to send this to. Ask an administrator to add one."));
  }

  let sent = 0;
  for (const id of ids) {
    const { error } = await supabase.rpc("notify_user", {
      p_user_id: id,
      p_title: "A test needs your review",
      p_body: `${me.full_name} asked you to review and publish "${draft.title}".`,
      p_link: back,
    });
    if (!error) sent += 1;
  }
  if (sent === 0) redirect(`${back}?error=` + encodeURIComponent("The request could not be delivered. Try again, or tell an HR admin directly."));

  await logAudit({ module: "assessments", action: "publish_review_requested", targetType: "assessment", targetId: assessmentId, details: { title: draft.title, sent_to: sent } });
  redirect(`${back}?added=` + encodeURIComponent(`Sent to ${sent} HR admin${sent === 1 ? "" : "s"}. They will review the questions and publish.`));
}

export async function updateProctoringSettings(assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const cameraEnabled = formData.get("camera_enabled") === "on";
  const storageBackend = String(formData.get("storage_backend") || "supabase");

  await supabase.from("proctoring_settings").upsert(
    {
      assessment_id: assessmentId,
      camera_enabled: cameraEnabled,
      storage_backend: storageBackend,
      updated_by: user?.id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "assessment_id" }
  );

  revalidatePath(`/staff/builder/${assessmentId}`);
}

type EnginePolicy = { key: string; display_name: string; enabled: boolean; configured: boolean; allow_context: boolean };

// Uses the engine the admin picked if it is valid, else the default model from
// AI Governance.
function chooseEngine(raw: string | null | undefined, fallback: EngineKey): EngineKey {
  return isEngineKey(raw) ? raw : fallback;
}

// Records one AI generation attempt with its metadata (level, batch,
// the context that was sent, as counts and names only -- never the text). The
// quota counts these rows. The idempotency key is unique per user, so a retried
// draft gets a new key rather than generating twice under the same one.
async function startGenerationRun(
  supabase: Awaited<ReturnType<typeof createClient>>,
  run: {
    userId: string;
    engine: EngineKey;
    batchId: string | null;
    idempotencyKey: string | null;
    level: LevelKey;
    contextSnapshot: Record<string, unknown>;
  }
) {
  const { data, error } = await supabase
    .from("generation_runs")
    .insert({
      created_by: run.userId,
      engine: run.engine,
      status: "running",
      batch_id: run.batchId,
      idempotency_key: run.idempotencyKey,
      target_level: run.level,
      // v3: real dilemmas and the difficulty dial (Batch 37).
      // v4: rate-every-option and best-and-worst formats (Batch 38).
      // v5: critic guessability check and rewrite (Batch 39).
      prompt_version: "v5-critic",
      context_snapshot: run.contextSnapshot,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error("Couldn't start the generation run. Nothing was generated.");
  return data.id as string;
}

async function finishGenerationRun(
  supabase: Awaited<ReturnType<typeof createClient>>,
  runId: string,
  outcome: { assessmentId?: string; error?: string; usage?: Record<string, unknown> }
) {
  await supabase.rpc("finish_generation_run", {
    p_run_id: runId,
    p_status: outcome.error ? "failed" : "succeeded",
    p_assessment_id: outcome.assessmentId ?? null,
    p_error: outcome.error ?? null,
    p_usage: outcome.usage ?? null,
  });
}

// The name staff see for an engine, from the staff-safe engine list.
async function engineDisplayName(supabase: Awaited<ReturnType<typeof createClient>>, engineKey: EngineKey): Promise<string> {
  const { data: rows } = await supabase.rpc("engine_policy_for_staff");
  return ((rows || []) as EnginePolicy[]).find((e) => e.key === engineKey)?.display_name || "The AI engine";
}

// Loads the engine's settings and key together (src/lib/engine-config.ts).
async function loadEngine(
  supabase: Awaited<ReturnType<typeof createClient>>,
  engineKey: EngineKey
): Promise<LoadedEngine> {
  // The key lives in Supabase Vault (encrypted at rest). The browser-callable
  // key function is closed (migration 0022): the check that this person may
  // use AI runs as them, and the key is read with the server's own key, so a
  // signed-in user can never fetch it from the browser (BLD-B-25).
  const { data: allowed } = await supabase.rpc("can_use_ai");
  const admin = createAdminClient();
  const loaded = allowed && admin ? await loadEngineConfig(admin, engineKey) : null;
  if (!loaded) {
    const name = await engineDisplayName(supabase, engineKey);
    throw new Error(
      `${name === "The AI engine" ? name : `The ${name} engine`} isn't available: it has no API key or is switched off. Ask the Super Admin to check it in AI engines.`
    );
  }
  return loaded;
}

// The critic engine (Batch 39): an enabled engine with a key from a different
// provider than the writer where possible (the same family shares blind
// spots), else another engine, else the writer itself. Read with the server
// key; the caller already checked that this person may use AI. When the
// writer was sent job context, only engines approved for context
// (allow_context) may see the questions, else the writer checks itself.
async function loadCriticEngine(writer: LoadedEngine, contextSent: boolean): Promise<{ engine: LoadedEngine; sameAsWriter: boolean }> {
  const admin = createAdminClient();
  if (!admin) return { engine: writer, sameAsWriter: true };
  try {
    const { data, error } = await admin.from("generation_engines").select("key, provider, enabled, removed_at, allow_context");
    if (error) throw error;
    const order = criticEngineOrder(writer.config, (data || []) as EngineChoiceRow[], { contextSent });
    // At most three other engines are tried, so a long list costs little.
    for (const key of order.filter((k) => k !== writer.config.key).slice(0, 3)) {
      const loaded = await loadEngineConfig(admin, key);
      if (loaded) return { engine: loaded, sameAsWriter: false };
    }
  } catch {
    // Fall back to the writer.
  }
  return { engine: writer, sameAsWriter: true };
}

// The critic's answer is a few short lines per item.
const CRITIC_MAX_TOKENS = 8000;

// The judge panel (quality standard section 8): up to three engines, other
// providers first and the writer last, each loaded with its own key. Same
// context rule as the critic.
async function loadJudgeEngines(writer: LoadedEngine, contextSent: boolean): Promise<JudgeEngine[]> {
  const admin = createAdminClient();
  const asJudge = (e: LoadedEngine): JudgeEngine => ({ label: e.config.label, call: engineCall(e, CRITIC_MAX_TOKENS) });
  if (!admin) return [asJudge(writer)];
  try {
    const { data, error } = await admin.from("generation_engines").select("key, provider, enabled, removed_at, allow_context");
    if (error) throw error;
    const order = judgeEngineOrder(writer.config, (data || []) as EngineChoiceRow[], { contextSent });
    const out: JudgeEngine[] = [];
    for (const key of order) {
      if (out.length >= 3) break;
      if (key === writer.config.key) {
        out.push(asJudge(writer));
        continue;
      }
      const loaded = await loadEngineConfig(admin, key);
      if (loaded) out.push(asJudge(loaded));
    }
    return out;
  } catch {
    return [asJudge(writer)];
  }
}

// What the run log keeps about the judge panel: counts and notes only.
function judgeLog(stats: JudgeStats, final: ReturnType<typeof judgeSummary>, labels: string[]) {
  const add = (k: "inputTokens" | "outputTokens") => stats.usages.reduce((n, u) => n + (u[k] ?? 0), 0);
  return {
    engines: labels,
    calls: stats.calls,
    ...final,
    notes: stats.notes.slice(0, 5),
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
  };
}

// Staff warnings after the judge panel.
function judgeWarnings(final: ReturnType<typeof judgeSummary>, labels: string[]): string[] {
  const out: string[] = [];
  if (labels.length < 2) {
    out.push("The judge panel needs at least two AI engines switched on. Ask the Super Admin to add engines from other providers in AI engines.");
    return out;
  }
  if (final.disagree > 0) {
    out.push(
      `The judge panel (${labels.join(", ")}) mostly chose a different best answer than the key on ${final.disagree} question${final.disagree === 1 ? "" : "s"}. ${final.disagree === 1 ? "It is" : "They are"} marked "Judges disagree". Check the key or regenerate before publishing.`
    );
  }
  if (final.split > 0) {
    out.push(`On ${final.split} question${final.split === 1 ? "" : "s"} one judge chose a different best answer. Worth a second look.`);
  }
  if (final.unchecked > 0) {
    out.push(
      `${final.unchecked} multiple-choice question${final.unchecked === 1 ? " was" : "s were"} not judged (not enough time in this request, or a judge did not answer). Regenerating a question runs the panel on it again.`
    );
  }
  return out;
}

function engineCall(engine: LoadedEngine, maxTokens?: number): CriticCall {
  return (system, user, timeoutMs) => callEngine(engine.config, engine.apiKey, system, user, { timeoutMs, ...(maxTokens ? { maxTokens } : {}) });
}

// What the run log keeps about the critic: counts and notes, never item text.
function criticLog(stats: CriticStats, final: ReturnType<typeof criticSummary>, criticLabel: string, sameAsWriter: boolean) {
  const add = (k: "inputTokens" | "outputTokens") => stats.usages.reduce((n, u) => n + (u[k] ?? 0), 0);
  return {
    engine: criticLabel,
    sameAsWriter,
    calls: stats.calls,
    checked: stats.checked,
    guessedFirstPass: stats.guessed,
    rewritten: stats.rewritten,
    fixedByRewrite: stats.fixed,
    flagged: final.flagged,
    unchecked: final.unchecked,
    notes: stats.notes.slice(0, 5),
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
  };
}

// Staff warnings after the critic pass.
function criticWarnings(final: ReturnType<typeof criticSummary>, notes: string[], criticLabel: string, sameAsWriter: boolean, contextSent: boolean): string[] {
  const out: string[] = [];
  if (final.flagged > 0) {
    out.push(
      `The AI critic (${criticLabel}) could still find the intended answer of ${final.flagged} question${final.flagged === 1 ? "" : "s"} without the answer key. ${final.flagged === 1 ? "It is" : "They are"} marked "AI guessed this". Fix or accept ${final.flagged === 1 ? "it" : "them"} before publishing.`
    );
  }
  if (final.unchecked > 0) {
    out.push(`${final.unchecked} multiple-choice question${final.unchecked === 1 ? " was" : "s were"} not checked by the AI critic. ${notes.join(" ")}`.trim());
  }
  if (sameAsWriter && final.checked > 0) {
    out.push(
      `The AI critic used the same engine that wrote the questions (${contextSent ? "no other engine approved for job descriptions and files is switched on" : "no other engine is switched on"}), so it may share the writer's blind spots.`
    );
  }
  return out;
}

// Updates one question, adding quality only when there is a value. If the
// database has no quality column yet (0034 not run), it saves without it.
async function updateQuestionRow(
  supabase: Awaited<ReturnType<typeof createClient>>,
  questionId: string,
  values: Record<string, unknown>,
  quality: unknown
) {
  const row = quality === undefined ? values : { ...values, quality };
  return writeWithOptionalColumns(row, ["quality"], (v) => supabase.from("questions").update(v).eq("id", questionId));
}

// Takes competency rows the caller already fetched (avoids a second round trip
// to re-fetch the same rows) and attaches their behavioral indicators.
async function loadCompetenciesForPrompt(
  supabase: Awaited<ReturnType<typeof createClient>>,
  comps: { id: string; code: string; name: string; category: string; description: string | null; priority?: number | null }[]
): Promise<import("@/lib/generation").CompetencyForPrompt[]> {
  const competencyIds = comps.map((c) => c.id);
  const { data: indicators } = await supabase
    .from("competency_indicators")
    .select("competency_id, level, indicator_text")
    .in("competency_id", competencyIds);

  return comps.map((c) => ({
    code: c.code,
    name: c.name,
    category: c.category,
    description: c.description,
    priority: c.priority ?? null,
    indicators: (indicators || [])
      .filter((i) => i.competency_id === c.id)
      .map((i) => ({ level: i.level, indicator_text: i.indicator_text })),
  }));
}

async function insertGeneratedAssessment(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    title: string;
    description: string;
    mode: "generated";
    engine: EngineKey;
    generatedBy: string;
    competencies: { id: string; code: string; name: string }[];
    generated: import("@/lib/generation").GeneratedAssessment;
    purpose: AssessmentPurpose;
    language: GenerationLanguage;
    vacancyTitle: string | null;
    level: LevelKey;
    difficulty: Difficulty;
    testType?: TestType;
  }
) {
  const { data: org } = await supabase.from("organizations").select("id").limit(1).single();

  // Reading time plus thinking time per answer format (Batch 40). The draft
  // follows this suggestion until a reviewer sets the limit by hand.
  // A question that follows a shared case is timed with the case it is read with.
  const baseMinutes = suggestedTimeMinutes(
    params.generated.sections.flatMap((s) => s.questions.map((q) => (q.caseContext ? { ...q, prompt: `${q.caseContext}\n\n${q.prompt}` } : q))),
    params.level
  );
  // Ultimate drafts ask follow-up questions on open answers: time for them too.
  const openCount = params.generated.sections.reduce((n, s) => n + s.questions.filter((q) => q.type === "text").length, 0);
  const timeLimitMinutes = params.difficulty === "ultimate" ? withFollowUpTime(baseMinutes, openCount) : baseMinutes;
  const passMark = LEVELS[params.level].passMark;

  const { data: assessment, error } = await insertAssessmentRow(supabase, {
      organization_id: org?.id,
      title: params.title,
      description: params.description,
      time_limit_minutes: timeLimitMinutes,
      created_by: params.generatedBy,
      status: "draft",
      mode: params.mode,
      engine: params.engine,
      generated_by: params.generatedBy,
      generated_at: new Date().toISOString(),
      purpose: params.purpose,
      content_language: params.language,
      vacancy_title: params.vacancyTitle,
      target_level: params.level,
      difficulty: params.difficulty,
      // Follow-up questions on open answers (Batch 47): on by default at Ultimate.
      follow_ups: params.difficulty === "ultimate",
      // Batch 48: position or general test.
      test_type: params.testType ?? "position",
    });

  if (error || !assessment) throw new Error(error?.message || "Failed to create the generated assessment.");

  // Anything that fails after this point removes the half-built draft, so a
  // failed generation never leaves an assessment with missing questions.
  try {
    const sectionRowsToInsert = params.generated.sections.map((section, i) => {
      const comp = params.competencies.find((c) => c.code === section.competencyCode);
      return {
        assessment_id: assessment.id,
        // A Azerbaijani or Russian test gets a heading in its own language.
        title: section.sectionTitle || comp?.name || section.competencyCode,
        competency_id: comp?.id || null,
        sequence: i + 1,
        target_score: passMark,
      };
    });

    const { data: insertedSections, error: sectionsError } = await supabase
      .from("assessment_sections")
      .insert(sectionRowsToInsert)
      .select("id");

    if (sectionsError || !insertedSections) {
      throw new Error(sectionsError?.message || "Failed to create the assessment's sections.");
    }

    // Shared case files (Batch 46). Without migration 0039 the case text is
    // put into each linked question's prompt instead, so nothing is lost.
    const caseDrafts = [...new Map(
      params.generated.sections.flatMap((s) => s.questions).flatMap((q) => (q.caseFile ? [[q.caseFile.key, q.caseFile] as const] : []))
    ).values()];
    const caseIds = new Map<string, string>();
    if (caseDrafts.length > 0) {
      const { data: cases, error: casesError } = await supabase
        .from("case_files")
        .insert(caseDrafts.map((c) => ({ assessment_id: assessment.id, title: c.title, body: c.body })))
        .select("id");
      if (!casesError && cases && cases.length === caseDrafts.length) caseDrafts.forEach((c, i) => caseIds.set(c.key, cases[i].id as string));
    }

    const questionRowsToInsert = params.generated.sections.flatMap((section, i) => {
      const comp = params.competencies.find((c) => c.code === section.competencyCode);
      const sectionId = insertedSections[i]?.id;
      if (!sectionId) return [];
      return section.questions.map((q, qi) => {
        const options =
          q.type === "mcq" && q.options
            ? toStoredOptions(q.options)
            : null;
        const caseId = q.caseFile ? caseIds.get(q.caseFile.key) : undefined;
        return {
          section_id: sectionId,
          question_type: q.type,
          prompt: q.caseFile && !caseId && q.caseContext ? `${q.caseContext}\n\n${q.prompt}` : q.prompt,
          options,
          competency_id: comp?.id || null,
          weight: 1,
          sequence: qi + 1,
          response_format: q.type === "mcq" ? responseFormatOf(q.format) : "single",
          // Critic result (Batch 39), staff only.
          quality: q.quality ?? null,
          ...(caseId ? { case_file_id: caseId, case_update: q.caseUpdate ?? null } : {}),
        };
      });
    });

    if (questionRowsToInsert.length > 0) {
      // Before 0033/0034 the questions are saved without the missing column.
      const { error: questionsError } = await insertQuestionRows(supabase, withQualityColumn(withFormatColumn(questionRowsToInsert)));
      if (questionsError) throw new Error(questionsError.message || "Failed to create the assessment's questions.");
    }
  } catch (e) {
    await supabase.from("assessments").delete().eq("id", assessment.id);
    throw e;
  }

  return assessment.id as string;
}

export type DraftInput = {
  batchId: string;
  // Unique per draft and attempt, e.g. "<batch>:<level>:<attempt>".
  idempotencyKey: string;
  // Job title / vacancy (plan v2: positions were removed; this is free text).
  // Empty for a general test.
  vacancyTitle: string;
  // Batch 48: "position" (default) or "general" (competencies only).
  testType?: TestType;
  // Batch 48: steer the cases by the company strategy (default on).
  useStrategy?: boolean;
  level: LevelKey;
  purpose: AssessmentPurpose;
  language: GenerationLanguage;
  competencyIds: string[];
  length: AssessmentLength;
  mix: QuestionMix;
  // The difficulty dial. Missing or unknown = the level's default.
  difficulty?: Difficulty | null;
  // Answer format of the draft's multiple-choice items (Batch 38). Missing or
  // unknown = the level's default (entry: best_worst, others: rate_all).
  answerFormat?: ResponseFormat | null;
  engine: EngineKey | null;
  instructions: string;
  jobDescription: string;
  notes: string;
  // Reference files for this batch. They are sent but never saved.
  files: { name: string; text: string }[];
  // Create a draft with no questions (for staff without AI access).
  emptyDraft: boolean;
  // Optional title for a single draft. Ignored when a batch makes several.
  customTitle?: string;
};

export type DraftResult =
  | { ok: true; assessmentId: string; warnings: string[] }
  | { ok: false; error: string; emptyDraftAllowed: boolean };

// One draft per call. The client calls this once per level
// combination, at most two at a time, so each draft shows its own progress and
// can be retried without redoing the others.
// "Choose and rank for me" (Batch 48): the AI picks and ranks competencies
// from the catalogue for this test, steered by the company strategy and the
// HR team's priorities. Without an AI engine it ranks by priority instead.
export type SuggestResult =
  | { ok: true; ids: string[]; reasons: Record<string, string>; source: "ai" | "priority"; strategyUsed: boolean; note?: string }
  | { ok: false; error: string };

export async function suggestCompetencies(input: {
  testType: TestType;
  jobTitle: string;
  level: string;
  purpose: string;
  max?: number;
  useStrategy?: boolean;
}): Promise<SuggestResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Sign in again." };
  const { data: profile } = await supabase.from("profiles").select("role, status").eq("id", user.id).maybeSingle();
  if (!profile || profile.status !== "active" || !STAFF_ROLE_LIST.includes(profile.role)) return { ok: false, error: "Not authorized." };
  if (!isLevelKey(input.level)) return { ok: false, error: "Choose a level first." };
  const testType: TestType = isTestType(input.testType) ? input.testType : "position";
  const jobTitle = testType === "general" ? "" : String(input.jobTitle ?? "").trim().slice(0, 120);
  if (testType === "position" && jobTitle.length < 2) return { ok: false, error: "Type the job title first." };
  const max = Math.max(3, Math.min(MAX_COMPETENCIES, Math.round(Number(input.max) || 6)));
  const leadership = includesLeadership(input.level);

  const { data: rows } = await supabase.from("competencies").select("*");
  const catalogue = ((rows || []) as { id: string; code: string; name: string; category: string; description: string | null; priority?: number | null; sort_order?: number | null; active?: boolean | null }[])
    .filter((c) => c.active !== false)
    .filter((c) => leadership || c.category !== "Leadership");
  if (catalogue.length === 0) return { ok: false, error: "There are no competencies to choose from. An admin can add them in Settings, Competencies." };

  const strategy = input.useStrategy === false ? "" : await loadStrategy(supabase);
  const fallback = (note?: string): SuggestResult => ({
    ok: true,
    ids: rankByPriority(catalogue, { max, leadership }).map((c) => c.id),
    reasons: {},
    source: "priority",
    strategyUsed: false,
    ...(note ? { note } : {}),
  });

  let policy: AiPolicy;
  try {
    policy = await assertCanGenerate(supabase, profile.role, 1);
  } catch {
    return fallback("The AI isn't available, so these follow the priorities set in Settings.");
  }
  try {
    const loaded = await loadEngine(supabase, policy.defaultEngine);
    const { text } = await callEngine(
      loaded.config,
      loaded.apiKey,
      suggestSystem(),
      suggestUser({
        strategy,
        testType,
        jobTitle,
        levelLabel: levelLabelFor(input.level, "en"),
        purpose: input.purpose === "development" ? "development feedback" : "selection (hiring or promotion)",
        max,
        catalogue: catalogue.map((c) => ({ code: c.code, name: c.name, category: c.category, priority: c.priority ?? 2, description: c.description })),
      }),
      { maxTokens: 2000, timeoutMs: 45_000 }
    );
    const picks: Suggestion[] = parseSuggestions(extractJson(text), catalogue.map((c) => c.code), max);
    if (picks.length === 0) return fallback("The AI's answer couldn't be read, so these follow the priorities set in Settings.");
    const byCode = new Map(catalogue.map((c) => [c.code, c]));
    const ids = picks.map((p) => byCode.get(p.code)!.id);
    const reasons = Object.fromEntries(picks.map((p) => [byCode.get(p.code)!.id, p.reason]));
    return { ok: true, ids, reasons, source: "ai", strategyUsed: strategy.trim().length > 0 };
  } catch {
    return fallback("The AI didn't answer, so these follow the priorities set in Settings.");
  }
}

export async function generateDraft(input: DraftInput): Promise<DraftResult> {
  // Generation and the critic count their time from here, so the checks and
  // reads before them are inside the page's limit too.
  const startedAt = Date.now();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const { data: profile } = await supabase.from("profiles").select("role, status").eq("id", user.id).maybeSingle();
  if (!profile || profile.status !== "active" || !STAFF_ROLE_LIST.includes(profile.role)) {
    return { ok: false, error: "Not authorized.", emptyDraftAllowed: false };
  }

  const testType: TestType = isTestType(input.testType) ? input.testType : "position";
  const title = testType === "general" ? "" : input.vacancyTitle.trim();
  if (testType === "position" && title.length < 2) return { ok: false, error: "Type the job title first.", emptyDraftAllowed: false };
  if (!isLevelKey(input.level)) return { ok: false, error: "Choose a level.", emptyDraftAllowed: false };
  if (input.competencyIds.length === 0) return { ok: false, error: "Choose at least one competency.", emptyDraftAllowed: false };
  if (new Set(input.competencyIds).size > MAX_COMPETENCIES) {
    return {
      ok: false,
      error: `A test can measure at most ${MAX_COMPETENCIES} competencies. You chose ${new Set(input.competencyIds).size}. Remove some and try again.`,
      emptyDraftAllowed: false,
    };
  }

  // Governance runs before anything is written or sent to an engine.
  let policy: AiPolicy | null = null;
  if (!input.emptyDraft) {
    try {
      policy = await assertCanGenerate(supabase, profile.role, 1);
    } catch (e) {
      const message = e instanceof AiPolicyError ? e.message : "Generation isn't available right now.";
      return { ok: false, error: message, emptyDraftAllowed: true };
    }
  }

  // A key that already succeeded returns the draft it made, so a double click
  // or a retried request cannot create two drafts.
  if (input.idempotencyKey) {
    const { data: done } = await supabase
      .from("generation_runs")
      .select("assessment_id, status")
      .eq("created_by", user.id)
      .eq("idempotency_key", input.idempotencyKey)
      .maybeSingle();
    if (done?.status === "succeeded" && done.assessment_id) {
      return { ok: true, assessmentId: done.assessment_id, warnings: [] };
    }
    if (done?.status === "running") {
      return { ok: false, error: "This draft is already being generated. Wait for it to finish.", emptyDraftAllowed: false };
    }
  }

  const difficulty = resolveDifficulty(input.difficulty, input.level);
  const answerFormat = resolveFormat(input.answerFormat, input.level);
  const levelLabel = levelLabelFor(input.level, input.language);
  const customTitle = (input.customTitle ?? "").trim().slice(0, 120);
  const draftTitle = customTitle || `${testType === "general" ? GENERAL_TITLE[input.language] : title} — ${levelLabel}`;

  if (input.emptyDraft) {
    try {
      const { data: org } = await supabase.from("organizations").select("id").limit(1).single();
      const { data: created, error } = await insertAssessmentRow(supabase, {
          organization_id: org?.id,
          title: draftTitle,
          description: "",
          time_limit_minutes: 60,
          created_by: user.id,
          status: "draft",
          purpose: input.purpose,
          content_language: input.language,
          vacancy_title: title || null,
          target_level: input.level,
          difficulty,
          test_type: testType,
        });
      if (error || !created) throw new Error(error?.message || "Couldn't create the draft.");
      revalidatePath("/staff/builder");
      return { ok: true, assessmentId: created.id as string, warnings: [] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "Couldn't create the draft.", emptyDraftAllowed: false };
    }
  }

  const engineKey = chooseEngine(input.engine, policy!.defaultEngine);

  // Consent: an engine that isn't approved for context gets competencies and
  // level only. The draft still generates, and the brief card says so.
  const { data: engineRows } = await supabase.rpc("engine_policy_for_staff");
  const contextAllowed = ((engineRows || []) as EnginePolicy[]).some((e) => e.key === engineKey && e.allow_context === true);
  const hadContext = !!(input.instructions || input.jobDescription || input.notes || input.files.length > 0);

  const warnings: string[] = [];
  const allFiles = input.files;
  if (allFiles.length > MAX_REFERENCE_FILES) {
    return { ok: false, error: `Attach at most ${MAX_REFERENCE_FILES} reference files.`, emptyDraftAllowed: false };
  }
  if (allFiles.some((f) => f.text.length > REFERENCE_FILE_MAX_CHARS)) {
    return { ok: false, error: "A reference file is larger than 200 KB.", emptyDraftAllowed: false };
  }
  let prepared: ReturnType<typeof prepareContext>;
  try {
    prepared = prepareContext({
      instructions: contextAllowed ? input.instructions : "",
      jobDescription: contextAllowed ? input.jobDescription : "",
      notes: contextAllowed ? input.notes : "",
      files: contextAllowed ? allFiles : [],
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "The context couldn't be prepared.", emptyDraftAllowed: false };
  }
  if (!contextAllowed && hadContext) {
    warnings.push(`${await engineDisplayName(supabase, engineKey)} isn't approved for job descriptions or files, so this draft was generated from the competencies and level only.`);
  }
  if (prepared.trimmed.length > 0) warnings.push(`Trimmed to fit the context limit: ${prepared.trimmed.join(", ")}.`);
  if (prepared.redaction.emails + prepared.redaction.phones > 0) {
    warnings.push(`Removed ${prepared.redaction.emails} e-mail address(es) and ${prepared.redaction.phones} phone number(s) before sending.`);
  }

  const contextItems: ContextItem[] = prepared.items;
  const contextSnapshot = {
    difficulty,
    answerFormat,
    contextSent: contextItems.length > 0,
    items: contextItems.map((c) => ({ label: c.label, chars: c.text.length })),
    trimmed: prepared.trimmed,
    redaction: prepared.redaction,
  };

  let runId: string | null = null;
  try {
    const [engine, { data: comps }] = await Promise.all([
      loadEngine(supabase, engineKey),
      // * so the read works before and after 0041 adds priority.
      supabase.from("competencies").select("*").in("id", input.competencyIds),
    ]);
    // The reviewer's (or the AI's) ranking is kept: sections follow it.
    const rank = (id: string) => input.competencyIds.indexOf(id);
    const levelComps = ((comps || []) as { id: string; code: string; name: string; category: string; description: string | null; priority?: number | null }[])
      .filter((c) => includesLeadership(input.level) || c.category !== "Leadership")
      .sort((a, b) => rank(a.id) - rank(b.id));
    if (levelComps.length === 0) {
      throw new Error("None of the chosen competencies apply at this level. Choose at least one Core or Functional competency.");
    }

    runId = await startGenerationRun(supabase, {
      userId: user.id,
      engine: engineKey,
      batchId: input.batchId || null,
      idempotencyKey: input.idempotencyKey || null,
      level: input.level,
      contextSnapshot,
    });

    const competencies = await loadCompetenciesForPrompt(supabase, levelComps);
    // Critic guessability check (Batch 39): after each chunk, a different
    // engine where possible tries to find the key without seeing it; guessed
    // items get one batched rewrite by the writer if the time allows.
    const critic = await loadCriticEngine(engine, contextItems.length > 0);
    // Judge panel (section 8): after the critic, so it judges the final text.
    const judges = await loadJudgeEngines(engine, contextItems.length > 0);
    const judgeRuns: JudgeStats[] = [];
    // The Expert Agent's active version (house standard, gold examples).
    const agent = await loadActiveAgent(supabase);
    const strategy = input.useStrategy === false ? "" : await loadStrategy(supabase);
    const afterChunk: ChunkHook = async (chunk, ctx) => {
      const questions = chunk.sections.flatMap((s) => s.questions);
      const stats = await runCriticPass(questions, {
        critic: engineCall(critic.engine, CRITIC_MAX_TOKENS),
        criticLabel: critic.engine.config.label,
        rewrite: engineCall(engine),
        elapsedMs: ctx.elapsedMs,
        reserveMs: ctx.reserveMs,
      });
      judgeRuns.push(
        await runJudgePass(questions, { judges, level: input.level, elapsedMs: ctx.elapsedMs, reserveMs: ctx.reserveMs })
      );
      return stats;
    };
    const result = await generateAssessmentContent(engine.config, engine.apiKey, competencies, {
      language: input.language,
      level: input.level,
      purpose: input.purpose,
      // The chosen Length is a floor: at least 3 items per competency.
      questionTotal: questionTotalFor(input.length, levelComps.length),
      mix: input.mix,
      difficulty,
      answerFormat,
      agent,
      testType,
      strategy,
      ...(testType === "position" ? { position: { title } } : {}),
      context: contextItems,
    }, afterChunk, { startedAt, reserveMs: POST_GENERATION_RESERVE_MS });
    const criticStats = mergeCriticStats(result.critic ?? []);
    const criticFinal = criticSummary(result.assessment.sections.flatMap((s) => s.questions));
    if (result.report.droppedQuestions > 0) {
      warnings.push(`${result.report.droppedQuestions} question(s) were rejected as invalid and left out.`);
    }
    const nameOf = (code: string) => levelComps.find((c) => c.code === code)?.name ?? code;
    const short = result.report.shortCompetencies ?? [];
    if (short.length > 0) {
      warnings.push(
        `Fewer than 3 usable questions came back for: ${short
          .map((c) => `${nameOf(c.code)} (${c.count === 0 ? "none" : c.count})`)
          .join(", ")}. Add questions to those sections, or generate again, before publishing.`
      );
    }
    const noMcq = (result.report.noMcqCompetencies ?? []).filter((code) => !short.some((c) => c.code === code));
    if (noMcq.length > 0) {
      warnings.push(`No multiple-choice question came back for: ${noMcq.map(nameOf).join(", ")}. Consider adding one to each.`);
    }
    warnings.push(...criticWarnings(criticFinal, criticStats.notes, critic.engine.config.label, critic.sameAsWriter, contextItems.length > 0));
    const judgeLabels = judges.map((j) => j.label);
    const judgeFinal = judgeSummary(result.assessment.sections.flatMap((s) => s.questions));
    warnings.push(...judgeWarnings(judgeFinal, judgeLabels));

    const newId = await insertGeneratedAssessment(supabase, {
      title: draftTitle,
      description: "",
      mode: "generated",
      engine: engineKey,
      generatedBy: user.id,
      competencies: levelComps,
      generated: result.assessment,
      purpose: input.purpose,
      language: input.language,
      vacancyTitle: title || null,
      level: input.level,
      difficulty,
      testType,
    });
    await finishGenerationRun(supabase, runId, {
      assessmentId: newId,
      usage: {
        ...result.usage,
        dropped: result.report.droppedQuestions,
        calls: result.calls,
        difficulty,
        answerFormat,
        short: (result.report.shortCompetencies ?? []).map((c) => c.code),
        critic: criticLog(criticStats, criticFinal, critic.engine.config.label, critic.sameAsWriter),
        judges: judgeLog(mergeJudgeStats(judgeRuns), judgeFinal, judgeLabels),
        agentVersion: agent?.version ?? null,
        testType,
        strategyUsed: strategy.trim().length > 0,
      },
    });
    revalidatePath("/staff/builder");
    return { ok: true, assessmentId: newId, warnings };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Generation failed.";
    if (runId) await finishGenerationRun(supabase, runId, { error: message });
    return { ok: false, error: message, emptyDraftAllowed: true };
  }
}

export async function deleteAssessment(assessmentId: string) {
  await requireRole("hr_admin", "system_admin");
  const supabase = await createClient();
  const { error } = await supabase.from("assessments").delete().eq("id", assessmentId);
  if (error) redirect("/staff/builder?error=" + encodeURIComponent(error.message));
  revalidatePath("/staff/builder");
  redirect("/staff/builder");
}

export async function updateAssessmentMeta(assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const title = String(formData.get("title") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const timeLimit = Number(formData.get("time_limit_minutes") || 60);

  if (!title) redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent("Title can't be empty."));
  if (!Number.isFinite(timeLimit) || timeLimit < 1 || timeLimit > 480) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent("The time limit must be between 1 and 480 minutes."));
  }

  // Candidates who started under one limit must not see it change mid-attempt.
  const { assessment: before, suggestion } = await loadSuggestedTime(supabase, assessmentId);
  if (before && before.time_limit_minutes !== timeLimit && (await isLockedForEditing(supabase, assessmentId))) {
    redirect(
      `/staff/builder/${assessmentId}?error=` +
        encodeURIComponent("Candidates have started this test, so its time limit can't change. Make a copy to use a different limit.")
    );
  }

  const values: Record<string, unknown> = { title, description, time_limit_minutes: timeLimit };
  // Batch 40: a typed limit other than the suggestion is set by hand and is
  // never overwritten; typing the suggestion keeps it following the content.
  if (before && typeof before.time_limit_manual === "boolean") {
    values.time_limit_manual = manualAfterSave(Number(before.time_limit_minutes), timeLimit, suggestion, before.time_limit_manual);
  }
  const { error } = await supabase.from("assessments").update(values).eq("id", assessmentId);

  if (error) redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(error.message));

  revalidatePath(`/staff/builder/${assessmentId}`);
  revalidatePath("/staff/builder");
}

// Sets the time limit to the suggested time and lets it follow the content again.
export async function applySuggestedTime(assessmentId: string) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  const { assessment, suggestion, questionCount } = await loadSuggestedTime(supabase, assessmentId);
  if (!assessment) redirect(`${back}?error=` + encodeURIComponent("Assessment not found."));
  // With no questions there is nothing to base a suggestion on.
  if (questionCount === 0) redirect(`${back}?error=` + encodeURIComponent("Add questions first: the suggested time comes from them."));
  if (assessment.time_limit_minutes !== suggestion && (await isLockedForEditing(supabase, assessmentId))) {
    redirect(`${back}?error=` + encodeURIComponent("Candidates have started this test, so its time limit can't change. Make a copy to use a different limit."));
  }
  const values: Record<string, unknown> = { time_limit_minutes: suggestion };
  if (typeof assessment.time_limit_manual === "boolean") values.time_limit_manual = false;
  const { error } = await supabase.from("assessments").update(values).eq("id", assessmentId);
  if (error) redirect(`${back}?error=` + encodeURIComponent(error.message));
  revalidatePath(back);
  revalidatePath("/staff/builder");
  redirect(`${back}?added=` + encodeURIComponent(`Time limit set to the suggested ${suggestion} minutes.`));
}

export async function deleteSection(sectionId: string, assessmentId: string) {
  await requireStaff();
  const supabase = await createClient();
  if (await isLockedForEditing(supabase, assessmentId)) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(LOCKED_MESSAGE));
  }
  const { error } = await supabase.from("assessment_sections").delete().eq("id", sectionId);
  if (error) redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(error.message));
  await resequence("assessment_sections", "assessment_id", assessmentId);
  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(`/staff/builder/${assessmentId}`);
}

export async function deleteQuestion(questionId: string, sectionId: string, assessmentId: string) {
  await requireStaff();
  const supabase = await createClient();
  if (await isLockedForEditing(supabase, assessmentId)) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(LOCKED_MESSAGE));
  }
  const { error } = await supabase.from("questions").delete().eq("id", questionId);
  if (error) redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(error.message));
  await resequence("questions", "section_id", sectionId);
  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(`/staff/builder/${assessmentId}`);
}

// Design-execution-plan Phase 5 / T5.3: there was no reorder capability at
// all before this -- only add and delete, so fixing a section or question
// order meant deleting and re-adding everything after the mistake. These
// swap this row's `sequence` with its immediate neighbor's rather than
// renumbering the whole list, which keeps every other row's sequence
// untouched (and the two updates are trivially safe to run in either order,
// since a swap can't collide with any sequence outside the pair). Keyboard-
// operable up/down controls only -- no drag reordering, per the plan's
// explicit WCAG 2.5.7 note that a drag path must never be the only one.
async function moveRow(
  table: "assessment_sections" | "questions",
  parentColumn: "assessment_id" | "section_id",
  parentId: string,
  rowId: string,
  direction: "up" | "down"
) {
  const supabase = await createClient();
  const { data: rows } = await supabase
    .from(table)
    .select("id, sequence")
    .eq(parentColumn, parentId)
    .order("sequence");
  const ordered = (rows || []) as { id: string; sequence: number }[];
  const idx = ordered.findIndex((r) => r.id === rowId);
  const swapWith = direction === "up" ? idx - 1 : idx + 1;
  if (idx === -1 || swapWith < 0 || swapWith >= ordered.length) return; // already at an edge -- no-op

  // Rewrite the whole order as 1..n with the two rows swapped. Swapping the two
  // stored numbers is not enough: after a delete the numbers can repeat, and
  // swapping two equal numbers changes nothing.
  const next = [...ordered];
  [next[idx], next[swapWith]] = [next[swapWith], next[idx]];
  await Promise.all(
    next
      .map((r, i) => ({ id: r.id, from: r.sequence, to: i + 1 }))
      .filter((r) => r.from !== r.to)
      .map((r) => supabase.from(table).update({ sequence: r.to }).eq("id", r.id))
  );
}

// Closes the gap left by a delete, so the order stays 1..n.
async function resequence(table: "assessment_sections" | "questions", parentColumn: "assessment_id" | "section_id", parentId: string) {
  const supabase = await createClient();
  const { data: rows } = await supabase.from(table).select("id, sequence").eq(parentColumn, parentId).order("sequence");
  await Promise.all(
    ((rows || []) as { id: string; sequence: number }[])
      .map((r, i) => ({ id: r.id, from: r.sequence, to: i + 1 }))
      .filter((r) => r.from !== r.to)
      .map((r) => supabase.from(table).update({ sequence: r.to }).eq("id", r.id))
  );
}

export async function moveSection(sectionId: string, assessmentId: string, direction: "up" | "down") {
  await requireStaff();
  if (await isLockedForEditing(await createClient(), assessmentId)) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(LOCKED_MESSAGE));
  }
  await moveRow("assessment_sections", "assessment_id", assessmentId, sectionId, direction);
  revalidatePath(`/staff/builder/${assessmentId}`);
}

export async function moveQuestion(questionId: string, sectionId: string, assessmentId: string, direction: "up" | "down") {
  await requireStaff();
  if (await isLockedForEditing(await createClient(), assessmentId)) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(LOCKED_MESSAGE));
  }
  await moveRow("questions", "section_id", sectionId, questionId, direction);
  revalidatePath(`/staff/builder/${assessmentId}`);
}

// Sets (or clears) the target competency level for one section -- the bar
// this assessment's reports compare each candidate's competency score
// against (meets / below / exceeds). Empty input clears the target.
export async function updateSectionTarget(sectionId: string, assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const raw = String(formData.get("target_score") || "").trim();
  const target = raw === "" ? null : Math.max(0, Math.min(100, Number(raw)));

  if (raw !== "" && Number.isNaN(target)) {
    // Every section on the page has its own "Set target" form sharing the
    // same input name, so the field id needs the section id folded in --
    // otherwise the message would show up next to every section's target
    // input instead of just the one that was actually submitted.
    redirect(
      `/staff/builder/${assessmentId}?error=` +
        encodeURIComponent("Target must be a number from 0 to 100.") +
        `&field=target_score-${sectionId}`
    );
  }

  const { error } = await supabase
    .from("assessment_sections")
    .update({ target_score: target })
    .eq("id", sectionId);

  if (error) {
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(error.message));
  }
  revalidatePath(`/staff/builder/${assessmentId}`);
}

// A section's own time limit (Batch 45, migration 0038). Blank = none. Like
// the overall limit, it cannot change once candidates have started.
export async function updateSectionTimeLimit(sectionId: string, assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  const raw = String(formData.get("section_minutes") || "").trim();
  const minutes = raw === "" ? null : Number(raw);
  if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 240)) {
    redirect(`${back}?error=` + encodeURIComponent("Section time must be a whole number of minutes from 1 to 240, or blank for none.") + `&field=target_score-${sectionId}`);
  }
  const { data: lockedData } = await supabase.rpc("assessment_is_locked", { p_assessment_id: assessmentId });
  if (lockedData === true) redirect(`${back}?error=` + encodeURIComponent("Candidates have started this test, so its time limits can no longer change."));
  const { error } = await supabase.from("assessment_sections").update({ time_limit_minutes: minutes }).eq("id", sectionId).eq("assessment_id", assessmentId);
  if (error) {
    redirect(
      `${back}?error=` +
        encodeURIComponent(/time_limit_minutes/.test(error.message) ? "Section time limits need database migration 0038. Ask the Super Admin to run it." : error.message)
    );
  }
  revalidatePath(back);
}

// Clones an assessment -- sections (including targets), questions, weights,
// proctoring settings -- as a fresh draft. Regenerating via AI produces
// different content and burns tokens; duplicating preserves a known-good
// assessment exactly.
export async function duplicateAssessment(assessmentId: string) {
  await requireStaff();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const [{ data: source }, { data: sections }, { data: proctoring }] = await Promise.all([
    supabase.from("assessments").select("*").eq("id", assessmentId).single(),
    supabase
      .from("assessment_sections")
      // questions(*) so the copy carries response_format (0033) when it exists.
      .select("id, title, sequence, competency_id, target_score, questions(*)")
      .eq("assessment_id", assessmentId)
      .order("sequence"),
    supabase.from("proctoring_settings").select("*").eq("assessment_id", assessmentId).maybeSingle(),
  ]);

  if (!source) redirect("/staff/builder?error=" + encodeURIComponent("Assessment not found."));

  const { data: created, error } = await insertAssessmentRow(supabase, {
      organization_id: source.organization_id,
      title: `${source.title} (copy)`,
      description: source.description,
      time_limit_minutes: source.time_limit_minutes,
      // A limit set by hand stays set by hand on the copy (Batch 40).
      ...(typeof source.time_limit_manual === "boolean" ? { time_limit_manual: source.time_limit_manual } : {}),
      created_by: user!.id,
      status: "draft",
      purpose: source.purpose,
      mode: source.mode,
      engine: source.engine,
      content_language: source.content_language,
      // Level and job title carry over. An AI-generated source stays an
      // AI draft, so the copy still needs a reviewer before it can be published.
      target_level: source.target_level,
      difficulty: isDifficulty(source.difficulty) ? source.difficulty : null,
      vacancy_title: source.vacancy_title,
      ...(isTestType(source.test_type) ? { test_type: source.test_type } : {}),
      generated_by: source.generated_by,
      generated_at: source.generated_at,
    });

  if (error || !created) redirect("/staff/builder?error=" + encodeURIComponent(error?.message || "Couldn't duplicate."));

  // A copy that is missing parts is worse than no copy: remove it (its sections
  // and questions go with it) and say what failed (BLD-B-24).
  async function abandonCopy(reason: string): Promise<never> {
    // Cleaned up with the server key: deleting tests is admin-only for a signed-in user (0022).
    await (createAdminClient() ?? supabase).from("assessments").delete().eq("id", created!.id);
    redirect(`/staff/builder/${assessmentId}?error=` + encodeURIComponent(`The copy was not made (${reason}). Nothing was changed.`));
  }

  // Shared cases (Batch 46) are copied first, so the questions can point at
  // the copies. Old id -> new id.
  const srcCases = await loadCases(supabase, assessmentId);
  const caseCopy = new Map<string, string>();
  if (srcCases.size > 0) {
    const entries = [...srcCases.entries()];
    const { data: newCases } = await supabase
      .from("case_files")
      .insert(entries.map(([, c]) => ({ assessment_id: created.id, title: c.title, body: c.body })))
      .select("id");
    if (newCases && newCases.length === entries.length) entries.forEach(([oldId], i) => caseCopy.set(oldId, newCases[i].id as string));
  }

  for (const s of sections || []) {
    const { data: newSection, error: sErr } = await supabase
      .from("assessment_sections")
      .insert({
        assessment_id: created.id,
        title: s.title,
        sequence: s.sequence,
        competency_id: s.competency_id,
        target_score: s.target_score,
      })
      .select("id")
      .single();
    if (sErr || !newSection) return abandonCopy(sErr?.message || "a section could not be copied");

    const qs = ((s.questions || []) as unknown as {
      question_type: string;
      prompt: string;
      options: unknown;
      competency_id: string | null;
      weight: number;
      sequence: number;
      response_format?: string | null;
      quality?: unknown;
      case_file_id?: string | null;
      case_update?: string | null;
    }[]).map((q) => ({
      section_id: newSection.id,
      question_type: q.question_type,
      // A shared case is copied with the test; if that failed, its text goes into the prompt.
      prompt: q.case_file_id && !caseCopy.has(q.case_file_id) ? flatPrompt(q, srcCases) : q.prompt,
      ...(q.case_file_id && caseCopy.has(q.case_file_id) ? { case_file_id: caseCopy.get(q.case_file_id), case_update: q.case_update ?? null } : {}),
      options: q.options,
      competency_id: q.competency_id,
      weight: q.weight,
      sequence: q.sequence,
      response_format: q.response_format,
      // The critic result describes the same text, so it travels with it.
      quality: q.quality ?? null,
    }));
    if (qs.length > 0) {
      const { error: qErr } = await insertQuestionRows(supabase, withQualityColumn(withFormatColumn(qs)));
      if (qErr) return abandonCopy(qErr.message);
    }
  }

  if (proctoring) {
    const rest: Record<string, unknown> = { ...(proctoring as Record<string, unknown>) };
    delete rest.id;
    delete rest.assessment_id;
    // Upsert: the database already gave the copy a default row (0025).
    const { error: pErr } = await supabase
      .from("proctoring_settings")
      .upsert({ ...rest, assessment_id: created.id }, { onConflict: "assessment_id" });
    if (pErr) return abandonCopy(pErr.message);
  }

  await syncSuggestedTime(supabase, created.id as string);
  revalidatePath("/staff/builder");
  redirect(`/staff/builder/${created.id}`);
}

// Archives / restores an assessment. Archived assessments keep all candidate
// data but drop out of the default Builder list and can't be assigned.
export async function setAssessmentArchived(assessmentId: string, archived: boolean) {
  await requireStaff();
  const supabase = await createClient();
  // Archiving records the previous status (trigger in migration 0016);
  // restoring goes back to it, so a published assessment comes back published.
  const { error } = archived
    ? await supabase.from("assessments").update({ status: "archived" }).eq("id", assessmentId)
    : await supabase.rpc("restore_archived_assessment", { p_assessment_id: assessmentId });
  if (error) redirect("/staff/builder?error=" + encodeURIComponent(error.message));
  let restoredAs = "draft";
  if (!archived) {
    const { data: now } = await supabase.from("assessments").select("status").eq("id", assessmentId).maybeSingle();
    if (now?.status === "published") restoredAs = "published";
  }
  revalidatePath("/staff/builder");
  revalidatePath(`/staff/builder/${assessmentId}`);
  redirect("/staff/builder?added=" + encodeURIComponent(archived ? "Assessment archived." : `Assessment restored as ${restoredAs}.`));
}

// ---------------------------------------------------------------------------
// Review tools (Phase 2)
// ---------------------------------------------------------------------------

// The option rows of the add/edit question forms, in order.
function optionFormFields(formData: FormData) {
  const all = (name: string) => (formData.getAll(name) as string[]).map((v) => String(v));
  return {
    texts: all("option_text"),
    scores: all("option_score"),
    failureTypes: all("option_failure_type"),
    rationales: all("option_rationale"),
  };
}

// Edits one question's prompt and, for multiple choice, its options and the
// graded answer key (a score per option, exactly one 100). Blank options are
// dropped; the answer key is re-lettered.
export async function updateQuestion(questionId: string, assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  function fail(message: string): never {
    redirect(`${back}?error=` + encodeURIComponent(message));
  }

  if (await isLockedForEditing(supabase, assessmentId)) fail(LOCKED_MESSAGE);

  // "*" so the read works before and after 0033 adds response_format.
  const { data: question } = await supabase.from("questions").select("*").eq("id", questionId).maybeSingle();
  if (!question) fail("That question no longer exists.");

  const prompt = String(formData.get("prompt") || "").trim();
  if (prompt.length < 10) fail("A question needs a prompt of at least 10 characters.");

  let options: KeyOption[] | null = null;
  const before = responseFormatOf((question as { response_format?: unknown }).response_format);
  // A form without the field (older page) keeps the question's format.
  const format: ResponseFormat =
    question.question_type === "mcq" ? (formData.has("response_format") ? responseFormatOf(formData.get("response_format")) : before) : "single";
  if (question.question_type === "mcq") {
    const parsed = parseOptionForm(optionFormFields(formData));
    if (!parsed.ok) fail(parsed.error);
    options = parsed.options;
    const formatProblem = formatKeyProblem(format, options);
    if (formatProblem) fail(`${RESPONSE_FORMAT_LABELS[format]}: this question ${formatProblem}.`);
  }

  // A critic flag (Batch 39) describes the old wording: once staff change the
  // text, a guessed item is marked "edited" instead of "AI guessed this".
  // Whitespace-only changes are not edits.
  const changed = questionTextChanged(
    { prompt: question.prompt, options: ((question.options || []) as KeyOption[]).map((o) => o.text) },
    { prompt, options: (options || []).map((o) => o.text) }
  );
  const storedQuality = (question as { quality?: unknown }).quality;
  const nextQuality = storedQuality ? qualityAfterEdit(storedQuality, changed, options ?? undefined) : null;

  const { error } = await updateQuestionRow(
    supabase,
    questionId,
    // The format is written only when it is or was something other than 'single'.
    { prompt, options, ...(format !== "single" || before !== "single" ? { response_format: format } : {}) },
    nextQuality ?? undefined
  );
  if (error) fail(error.message);

  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(back);
  redirect(`${back}?added=` + encodeURIComponent("Question saved. Check the answer key before publishing."));
}

// Replaces one question with a new one for the same competency and level. The
// reviewer's note shapes the scenario only; it cannot change the answer format.
export async function regenerateOneQuestion(questionId: string, assessmentId: string, formData: FormData) {
  // The critic check runs only if it still fits in this page's time limit.
  const startedAt = Date.now();
  const profile = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  function fail(message: string): never {
    redirect(`${back}?error=` + encodeURIComponent(message));
  }

  if (await isLockedForEditing(supabase, assessmentId)) fail(LOCKED_MESSAGE);

  let policy: AiPolicy;
  try {
    policy = await assertCanGenerate(supabase, profile.role, 1);
  } catch (e) {
    fail(e instanceof AiPolicyError ? e.message : "Generation isn't available right now.");
    return;
  }

  const [{ data: question }, { data: assessment }] = await Promise.all([
    // "*" so the read works before and after 0033 adds response_format.
    supabase.from("questions").select("*").eq("id", questionId).maybeSingle(),
    supabase
      .from("assessments")
      // "*" so the read works before 0032 adds difficulty.
      .select("*")
      .eq("id", assessmentId)
      .maybeSingle(),
  ]);
  if (!question || !assessment) fail("That question or assessment couldn't be found.");
  if (!question.competency_id) fail("This question isn't linked to a competency, so it can't be regenerated. Edit it by hand.");

  const level: LevelKey = isLevelKey(assessment.target_level) ? assessment.target_level : "manager";
  const note = String(formData.get("note") || "").trim().slice(0, 300);
  const engineKey = chooseEngine(assessment.engine, policy.defaultEngine);
  const language: GenerationLanguage = assessment.content_language === "az" || assessment.content_language === "ru" ? assessment.content_language : "en";

  const positionTitle = assessment.vacancy_title || assessment.title;
  const regenTestType: TestType = isTestType((assessment as { test_type?: unknown }).test_type) ? ((assessment as { test_type: TestType }).test_type) : "position";
  const context: ContextItem[] = [];

  const [engine, { data: compRows }] = await Promise.all([
    loadEngine(supabase, engineKey).catch((e: Error) => fail(e.message)),
    supabase.from("competencies").select("*").eq("id", question.competency_id!),
  ]);
  const compRow = (compRows || [])[0];
  if (!compRow) fail("The competency for this question couldn't be found.");
  const [competency] = await loadCompetenciesForPrompt(supabase, [compRow]);

  const runId = await startGenerationRun(supabase, {
    userId: profile.id,
    engine: engineKey,
    batchId: null,
    idempotencyKey: null,
    level,
    contextSnapshot: { purpose: "regenerate_question", contextSent: context.length > 0, items: context.map((c) => ({ label: c.label, chars: c.text.length })) },
  });

  let guessedCue: string | null = null;
  let keyDisputed = false;
  try {
    const loadedEngine = engine as LoadedEngine;
    const agent = await loadActiveAgent(supabase);
    const strategy = await loadStrategy(supabase);
    const result = await regenerateQuestion(loadedEngine.config, loadedEngine.apiKey, competency, {
      agent,
      strategy,
      testType: regenTestType,
      language,
      level,
      // A replacement matches the draft's difficulty (null = the level's default).
      difficulty: resolveDifficulty(assessment!.difficulty, level),
      purpose: normalizePurposeKey(assessment.purpose),
      questionTotal: 1,
      mix: "balanced",
      ...(regenTestType === "position" ? { position: { title: positionTitle } } : {}),
      context,
    }, {
      type: question!.question_type === "mcq" ? "mcq" : "text",
      // The replacement keeps the question's answer format.
      format: question!.question_type === "mcq" ? responseFormatOf((question as { response_format?: unknown }).response_format) : undefined,
      previousPrompt: question!.prompt,
      note,
    });

    // Critic check on the replacement (Batch 39), flag only: no rewrite in a
    // single regeneration, and skipped with a note when time is short.
    let criticUsage: Record<string, unknown> | undefined;
    const replaced: GeneratedQuestion = result.question;
    if (replaced.type === "mcq") {
      // No job context is sent when regenerating one question.
      const critic = await loadCriticEngine(loadedEngine, context.length > 0);
      const stats = await runCriticPass([replaced], {
        critic: engineCall(critic.engine, CRITIC_MAX_TOKENS),
        criticLabel: critic.engine.config.label,
        rewrite: null,
        elapsedMs: () => Date.now() - startedAt,
        pageMs: BUILDER_PAGE_MAX_DURATION_MS,
      });
      criticUsage = criticLog(stats, criticSummary([replaced]), critic.engine.config.label, critic.sameAsWriter);
      const judges = await loadJudgeEngines(loadedEngine, context.length > 0);
      const judgeStats = await runJudgePass([replaced], {
        judges,
        level,
        elapsedMs: () => Date.now() - startedAt,
        pageMs: BUILDER_PAGE_MAX_DURATION_MS,
      });
      criticUsage = { ...criticUsage, judges: judgeLog(judgeStats, judgeSummary([replaced]), judges.map((j) => j.label)) };
    }

    const newOptions =
      replaced.type === "mcq" && replaced.options
        ? toStoredOptions(replaced.options)
        : null;
    // The old question's critic result goes with it (null for an open item).
    const { error } = await updateQuestionRow(
      supabase,
      question!.id,
      // A replacement is a standalone question with its own case (Batch 46).
      { prompt: replaced.prompt, options: newOptions, ...((question as { case_file_id?: string | null }).case_file_id ? { case_file_id: null, case_update: null } : {}) },
      "quality" in (question as object) || replaced.quality ? replaced.quality ?? null : undefined
    );
    if (error) throw new Error(error.message);

    await finishGenerationRun(supabase, runId, { assessmentId, usage: { ...result.usage, ...(criticUsage ? { critic: criticUsage } : {}) } });
    if (replaced.quality?.critic?.status === "guessed") guessedCue = replaced.quality.critic.cue ?? "no cue named";
    keyDisputed = isKeyDisputed(replaced.quality);
  } catch (e) {
    const message = e instanceof Error ? e.message : "The question couldn't be regenerated.";
    await finishGenerationRun(supabase, runId, { error: message });
    fail(message);
  }

  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(back);
  if (keyDisputed) {
    redirect(
      `${back}?added=` +
        encodeURIComponent('Question replaced. Most AI judges chose a different best answer than the key, so it is marked "Judges disagree". Check the key before publishing.')
    );
  }
  if (guessedCue !== null) {
    redirect(
      `${back}?added=` +
        encodeURIComponent(`Question replaced. The AI critic found its intended answer without the key (${guessedCue}), so it is marked "AI guessed this". Check it before publishing.`)
    );
  }
  redirect(`${back}?added=` + encodeURIComponent("Question replaced. Check it before publishing."));
}

// Makes a translated copy of a draft: same job title, level and
// questions, with the candidate-facing text in another language. The correct
// option stays the same option. The copy is an AI draft and needs its own
// review before it can be published.
export async function createTranslatedVersion(assessmentId: string, formData: FormData) {
  const profile = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  function fail(message: string): never {
    redirect(`${back}?error=` + encodeURIComponent(message));
  }

  const language = String(formData.get("language") || "");
  if (language !== "az" && language !== "ru") fail("Choose Azerbaijani or Russian.");

  let policy: AiPolicy;
  try {
    policy = await assertCanGenerate(supabase, profile.role, 1);
  } catch (e) {
    fail(e instanceof AiPolicyError ? e.message : "Generation isn't available right now.");
    return;
  }

  const { data: src } = await supabase.from("assessments").select("*").eq("id", assessmentId).maybeSingle();
  if (!src) fail("That assessment couldn't be found.");
  if (src.content_language === language) fail("This draft is already in that language.");

  const { data: sections } = await supabase
    .from("assessment_sections")
    // questions(*) so the copy carries response_format (0033) when it exists.
    .select("id, title, sequence, competency_id, target_score, questions(*)")
    .eq("assessment_id", assessmentId)
    .order("sequence");
  const sectionList = sections || [];
  type SrcQuestion = {
    id: string;
    question_type: string;
    prompt: string;
    options: KeyOption[] | null;
    weight: number;
    sequence: number;
    competency_id: string | null;
    response_format?: string | null;
    quality?: unknown;
  };

  // A translation does not keep shared cases: each linked question takes its
  // case and stage update into its own prompt first (Batch 46).
  const cases = await loadCases(supabase, assessmentId);
  const items: TranslationItem[] = [];
  for (const s of sectionList) {
    for (const q of (s.questions || []) as unknown as (SrcQuestion & { case_file_id?: string | null; case_update?: string | null })[]) {
      items.push({ id: q.id, prompt: flatPrompt(q, cases), options: (q.options || []).map((o) => o.text) });
    }
  }
  if (items.length === 0) fail("There are no questions to translate yet.");
  const sourcePrompt = new Map(items.map((i) => [i.id, i.prompt]));

  const engineKey = chooseEngine(src!.engine, policy.defaultEngine);
  let engine: LoadedEngine;
  try {
    engine = await loadEngine(supabase, engineKey);
  } catch (e) {
    fail(e instanceof Error ? e.message : "The AI engine isn't available.");
    return;
  }

  const level: LevelKey = isLevelKey(src!.target_level) ? src!.target_level : "manager";
  const runId = await startGenerationRun(supabase, {
    userId: profile.id,
    engine: engineKey,
    batchId: null,
    idempotencyKey: null,
    level,
    contextSnapshot: { purpose: "translate", language, contextSent: false, items: [] },
  });

  let translated: Awaited<ReturnType<typeof translateAssessmentText>>;
  try {
    translated = await translateAssessmentText(
      engine.config,
      engine.apiKey,
      language,
      sectionList.map((s) => ({ id: s.id, title: s.title })),
      items
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : "The translation failed.";
    await finishGenerationRun(supabase, runId, { error: message });
    fail(message);
    return;
  }

  const { data: org } = await supabase.from("organizations").select("id").limit(1).single();
  const suffix = language === "az" ? "AZ" : "RU";
  const { data: created, error: createError } = await insertAssessmentRow(supabase, {
      organization_id: org?.id,
      title: `${src!.title} (${suffix})`,
      description: src!.description,
      time_limit_minutes: src!.time_limit_minutes,
      // Batch 40: a limit set by hand stays; otherwise it follows the translated text.
      ...(typeof (src as { time_limit_manual?: unknown }).time_limit_manual === "boolean"
        ? { time_limit_manual: (src as { time_limit_manual: boolean }).time_limit_manual }
        : {}),
      created_by: profile.id,
      status: "draft",
      purpose: src!.purpose,
      mode: src!.mode,
      engine: engineKey,
      generated_by: profile.id,
      generated_at: new Date().toISOString(),
      content_language: language,
      vacancy_title: src!.vacancy_title,
      ...(isTestType((src as { test_type?: unknown }).test_type) ? { test_type: (src as { test_type: string }).test_type } : {}),
      target_level: src!.target_level,
      difficulty: isDifficulty(src!.difficulty) ? src!.difficulty : null,
    });
  if (createError || !created) {
    await finishGenerationRun(supabase, runId, { error: createError?.message || "Couldn't create the translated copy." });
    fail(createError?.message || "Couldn't create the translated copy.");
    return;
  }

  try {
    const { data: newSections, error: sectionsError } = await supabase
      .from("assessment_sections")
      .insert(
        sectionList.map((s, i) => ({
          assessment_id: created.id,
          title: translated.sections[s.id] ?? s.title,
          sequence: s.sequence ?? i + 1,
          competency_id: s.competency_id,
          target_score: s.target_score,
        }))
      )
      .select("id");
    if (sectionsError || !newSections) throw new Error(sectionsError?.message || "Couldn't copy the sections.");

    const rows = sectionList.flatMap((s, i) =>
      ((s.questions || []) as unknown as SrcQuestion[]).map((q) => {
        const t = translated.questions[q.id];
        const options =
          q.question_type === "mcq" && q.options
            ? // Only the text is translated: key, correct, score, failure
              // type and the staff rationale are carried over unchanged.
              q.options.map((o, oi) => ({ ...o, text: t?.options[oi] ?? o.text }))
            : null;
        return {
          section_id: newSections[i].id,
          question_type: q.question_type,
          prompt: t?.prompt ?? sourcePrompt.get(q.id) ?? q.prompt,
          options,
          competency_id: q.competency_id,
          weight: q.weight,
          sequence: q.sequence,
          response_format: q.response_format,
          // Cues usually survive translation, so a critic flag stays.
          quality: q.quality ?? null,
        };
      })
    );
    if (rows.length > 0) {
      const { error: questionsError } = await insertQuestionRows(supabase, withQualityColumn(withFormatColumn(rows)));
      if (questionsError) throw new Error(questionsError.message);
    }
  } catch (e) {
    await supabase.from("assessments").delete().eq("id", created.id);
    const message = e instanceof Error ? e.message : "Couldn't copy the questions.";
    await finishGenerationRun(supabase, runId, { error: message });
    fail(message);
    return;
  }

  // The translated copy keeps the camera settings of the original.
  const { data: srcProctoring } = await supabase.from("proctoring_settings").select("*").eq("assessment_id", src!.id).maybeSingle();
  if (srcProctoring) {
    const rest: Record<string, unknown> = { ...(srcProctoring as Record<string, unknown>) };
    delete rest.id;
    delete rest.assessment_id;
    await supabase.from("proctoring_settings").upsert({ ...rest, assessment_id: created.id }, { onConflict: "assessment_id" });
  }

  await syncSuggestedTime(supabase, created.id as string);
  await finishGenerationRun(supabase, runId, { assessmentId: created.id, usage: { ...translated.usage } });
  revalidatePath("/staff/builder");
  redirect(`/staff/builder/${created.id}?added=` + encodeURIComponent(`${suffix} version created. Review every question before publishing.`));
}

// Makes a parallel version of a test (Batch 44, quality standard section 10):
// the same competencies, decisions, trade-offs and answer key, with a new
// setting, names and figures. Use it when a test has been seen by many
// candidates. Each section is rewritten in its own engine call, four at a
// time, so a long test still fits in the page's time limit. Items the
// rewrite could not change safely keep their original text, and the
// reviewer is told how many. The copy is a new draft with no critic or
// judge results: it needs its own review and expert key check.
export async function createParallelVersion(assessmentId: string) {
  const startedAt = Date.now();
  const profile = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  function fail(message: string): never {
    redirect(`${back}?error=` + encodeURIComponent(message));
  }

  let policy: AiPolicy;
  try {
    policy = await assertCanGenerate(supabase, profile.role, 1);
  } catch (e) {
    fail(e instanceof AiPolicyError ? e.message : "Generation isn't available right now.");
    return;
  }

  const { data: src } = await supabase.from("assessments").select("*").eq("id", assessmentId).maybeSingle();
  if (!src) fail("That assessment couldn't be found.");
  const { data: sections } = await supabase
    .from("assessment_sections")
    .select("id, title, sequence, competency_id, target_score, questions(*)")
    .eq("assessment_id", assessmentId)
    .order("sequence");
  const sectionList = sections || [];
  type SrcQuestion = {
    id: string;
    question_type: string;
    prompt: string;
    options: KeyOption[] | null;
    weight: number;
    sequence: number;
    competency_id: string | null;
    response_format?: string | null;
  };
  // Shared cases are rewritten with each linked question (Batch 46).
  const cases = await loadCases(supabase, assessmentId);
  const groups: ParallelItem[][] = sectionList
    .map((s) =>
      ((s.questions || []) as unknown as (SrcQuestion & { case_file_id?: string | null; case_update?: string | null })[]).map((q) => ({
        id: q.id,
        prompt: flatPrompt(q, cases),
        options: (q.options || []).map((o) => ({
          text: o.text,
          score: typeof o.score === "number" ? o.score : o.correct ? 100 : 0,
          ...(o.failure_type ? { failure_type: o.failure_type } : {}),
          ...(o.rationale ? { rationale: o.rationale } : {}),
        })),
      }))
    )
    .filter((g) => g.length > 0);
  const total = groups.reduce((n, g) => n + g.length, 0);
  if (total === 0) fail("There are no questions to rewrite yet.");

  const engineKey = chooseEngine(src!.engine, policy.defaultEngine);
  let engine: LoadedEngine;
  try {
    engine = await loadEngine(supabase, engineKey);
  } catch (e) {
    fail(e instanceof Error ? e.message : "The AI engine isn't available.");
    return;
  }
  const level: LevelKey = isLevelKey(src!.target_level) ? src!.target_level : "manager";
  const runId = await startGenerationRun(supabase, {
    userId: profile.id,
    engine: engineKey,
    batchId: null,
    idempotencyKey: null,
    level,
    contextSnapshot: { purpose: "parallel", contextSent: false, items: [] },
  });

  // Leave 20 s of the page's 120 s for saving.
  const timeoutMs = Math.max(30_000, BUILDER_PAGE_MAX_DURATION_MS - 20_000 - (Date.now() - startedAt));
  const settled = await mapWithConcurrency(groups, 4, (g) => parallelAssessmentText(engine.config, engine.apiKey, g, timeoutMs));
  const rewritten: ParallelResult["questions"] = {};
  const usages: EngineUsage[] = [];
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    Object.assign(rewritten, r.value.questions);
    usages.push(r.value.usage);
  }
  const changed = Object.keys(rewritten).length;
  if (changed === 0) {
    await finishGenerationRun(supabase, runId, { error: "No item came back in a usable form." });
    fail("The rewrite didn't come back in a usable form. Try again.");
  }

  const { data: existing } = await supabase.from("assessments").select("title").like("title", `${src!.title} (parallel %`);
  const n = (existing?.length ?? 0) + 1;
  const { data: org } = await supabase.from("organizations").select("id").limit(1).single();
  const { data: created, error: createError } = await insertAssessmentRow(supabase, {
    organization_id: org?.id,
    title: `${src!.title} (parallel ${n})`,
    description: src!.description,
    time_limit_minutes: src!.time_limit_minutes,
    ...(typeof (src as { time_limit_manual?: unknown }).time_limit_manual === "boolean"
      ? { time_limit_manual: (src as { time_limit_manual: boolean }).time_limit_manual }
      : {}),
    created_by: profile.id,
    status: "draft",
    purpose: src!.purpose,
    mode: src!.mode,
    engine: engineKey,
    generated_by: profile.id,
    generated_at: new Date().toISOString(),
    content_language: src!.content_language,
    vacancy_title: src!.vacancy_title,
    ...(isTestType((src as { test_type?: unknown }).test_type) ? { test_type: (src as { test_type: string }).test_type } : {}),
    target_level: src!.target_level,
    difficulty: isDifficulty(src!.difficulty) ? src!.difficulty : null,
  });
  if (createError || !created) {
    await finishGenerationRun(supabase, runId, { error: createError?.message || "Couldn't create the parallel version." });
    fail(createError?.message || "Couldn't create the parallel version.");
    return;
  }

  try {
    const { data: newSections, error: sectionsError } = await supabase
      .from("assessment_sections")
      .insert(
        sectionList.map((s, i) => ({
          assessment_id: created.id,
          title: s.title,
          sequence: s.sequence ?? i + 1,
          competency_id: s.competency_id,
          target_score: s.target_score,
        }))
      )
      .select("id");
    if (sectionsError || !newSections) throw new Error(sectionsError?.message || "Couldn't copy the sections.");
    const rows = sectionList.flatMap((s, i) =>
      ((s.questions || []) as unknown as SrcQuestion[]).map((q) => {
        const t = rewritten[q.id];
        const options =
          q.question_type === "mcq" && q.options
            ? // Text and rationale change; key, score, correct and failure type stay.
              q.options.map((o, oi) => ({ ...o, text: t?.options[oi] ?? o.text, ...(t?.rationales[oi] ? { rationale: t.rationales[oi] } : {}) }))
            : null;
        return {
          section_id: newSections[i].id,
          question_type: q.question_type,
          prompt: t?.prompt ?? flatPrompt(q as SrcQuestion & { case_file_id?: string | null; case_update?: string | null }, cases),
          options,
          competency_id: q.competency_id,
          weight: q.weight,
          sequence: q.sequence,
          response_format: q.response_format,
        };
      })
    );
    const { error: questionsError } = await insertQuestionRows(supabase, withFormatColumn(rows));
    if (questionsError) throw new Error(questionsError.message);
  } catch (e) {
    await supabase.from("assessments").delete().eq("id", created.id);
    const message = e instanceof Error ? e.message : "Couldn't copy the questions.";
    await finishGenerationRun(supabase, runId, { error: message });
    fail(message);
    return;
  }

  const { data: srcProctoring } = await supabase.from("proctoring_settings").select("*").eq("assessment_id", src!.id).maybeSingle();
  if (srcProctoring) {
    const rest: Record<string, unknown> = { ...(srcProctoring as Record<string, unknown>) };
    delete rest.id;
    delete rest.assessment_id;
    await supabase.from("proctoring_settings").upsert({ ...rest, assessment_id: created.id }, { onConflict: "assessment_id" });
  }

  await syncSuggestedTime(supabase, created.id as string);
  await finishGenerationRun(supabase, runId, { assessmentId: created.id, usage: { ...sumUsage(usages), changed, unchanged: total - changed } });
  revalidatePath("/staff/builder");
  const kept = total - changed;
  redirect(
    `/staff/builder/${created.id}?added=` +
      encodeURIComponent(
        `Parallel version created: ${changed} of ${total} questions rewritten${kept > 0 ? `, ${kept} kept as they were (rewrite them by hand or regenerate)` : ""}. Review every question and run the expert key check before publishing.`
      )
  );
}

// Follow-up questions on open answers (Batch 47, migration 0040). Fixed once
// candidates have started, like the rest of the test.
export async function updateFollowUps(assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  const on = formData.get("follow_ups") === "on";
  const { data: lockedData } = await supabase.rpc("assessment_is_locked", { p_assessment_id: assessmentId });
  if (lockedData === true) redirect(`${back}?error=` + encodeURIComponent("Candidates have started this test, so this setting can no longer change."));
  const { error } = await supabase.from("assessments").update({ follow_ups: on }).eq("id", assessmentId);
  if (error) {
    redirect(
      `${back}?error=` +
        encodeURIComponent(/follow_ups/.test(error.message) ? "Follow-up questions need database migration 0040. Ask the Super Admin to run it." : error.message)
    );
  }
  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(back);
  redirect(`${back}?added=` + encodeURIComponent(on ? "Follow-up questions are on for open answers." : "Follow-up questions are off."));
}

// Edits a shared case's title and text (Batch 46). The database refuses once
// candidates have started (case_files_lock_guard, 0039). Answers of the
// expert key check for its questions no longer count after a change, since
// the wording the experts saw is gone: the key check hashes the prompt, so a
// case change is recorded as an edit of each linked question's critic and
// judge results.
export async function updateCaseFile(caseFileId: string, assessmentId: string, formData: FormData) {
  await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}`;
  const title = String(formData.get("case_title") ?? "").trim().slice(0, 200);
  const body = String(formData.get("case_body") ?? "").trim();
  if (body.length < 20 || body.length > 6000) redirect(`${back}?error=` + encodeURIComponent("The case text must be 20 to 6,000 characters."));
  const { error } = await supabase.from("case_files").update({ title, body }).eq("id", caseFileId).eq("assessment_id", assessmentId);
  if (error) redirect(`${back}?error=` + encodeURIComponent(error.message));
  // The critic and judges read the case with each question, so their results
  // describe the old wording now.
  const { data: linked } = await supabase.from("questions").select("id, quality").eq("case_file_id", caseFileId);
  for (const q of (linked || []) as { id: string; quality: unknown }[]) {
    const next = q.quality ? qualityAfterEdit(q.quality, true) : null;
    if (next) await supabase.from("questions").update({ quality: next }).eq("id", q.id);
  }
  await syncSuggestedTime(supabase, assessmentId);
  revalidatePath(back);
  redirect(`${back}?added=` + encodeURIComponent("Case saved. Check its questions and run the expert key check again."));
}
