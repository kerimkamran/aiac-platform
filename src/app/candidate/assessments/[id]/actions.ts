"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { scoreAttempt } from "@/lib/score-attempt";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { examDeadlineMs } from "@/lib/exam-time";
import { CAMERA_PROBLEM_KINDS, isIntegrityKind, type IntegrityEvent, type IntegrityKind } from "@/lib/integrity";
import { pickScoringEngine } from "@/lib/engine-config";
import { callEngine, extractJson } from "@/lib/ai-engine";
import { FOLLOW_UP_KEY_PREFIX, FOLLOW_UP_TIMEOUT_MS, MIN_FOLLOW_UP_WORDS, followUpSystem, followUpUser, parseFollowUp, wordCount } from "@/lib/follow-up";

const SUBMIT_FAILED = "We couldn't submit. Your answers are still here. Try again.";

export async function startAssessment(candidateAssessmentId: string) {
  const supabase = await createClient();
  // Server clock, ownership and the due date are checked inside start_attempt.
  await supabase.rpc("start_attempt", { p_candidate_assessment_id: candidateAssessmentId });
  revalidatePath(`/candidate/assessments/${candidateAssessmentId}`);
}

// Saves the answers so far on the server (E-05), so a closed laptop or a dead
// battery loses nothing and an expired attempt can be closed with what was
// written. Never throws: the exam keeps its on-device copy either way.
export async function saveDraft(candidateAssessmentId: string, answers: Record<string, string>): Promise<boolean> {
  try {
    const supabase = await createClient();
    const { error } = await supabase.rpc("save_attempt_draft", {
      p_candidate_assessment_id: candidateAssessmentId,
      p_answers: answers,
    });
    return !error;
  } catch {
    return false;
  }
}

// One follow-up question on the candidate's own open answer (Batch 47).
// Checks, with the server key after confirming the caller: the attempt is the
// caller's and open, the test has follow-ups on, the question is an open
// question of this test, and the answer is long enough. A second request for
// the same question returns the first follow-up. Returns null when there is
// none (switched off, too short, engine down): the exam goes on without it.
export async function requestFollowUp(candidateAssessmentId: string, questionId: string, answer: string): Promise<string | null> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    const admin = createAdminClient();
    if (!user || !admin) return null;
    const text = String(answer ?? "").slice(0, 20_000);
    if (wordCount(text) < MIN_FOLLOW_UP_WORDS) return null;

    const { data: ca } = await admin
      .from("candidate_assessments")
      .select("id, candidate_id, status, assessment_id")
      .eq("id", candidateAssessmentId)
      .maybeSingle();
    if (!ca || ca.candidate_id !== user.id || ca.status !== "in_progress") return null;

    const { data: existing } = await admin
      .from("follow_ups")
      .select("prompt")
      .eq("candidate_assessment_id", candidateAssessmentId)
      .eq("question_id", questionId)
      .maybeSingle();
    if (existing?.prompt) return existing.prompt as string;

    const [{ data: test }, { data: question }] = await Promise.all([
      admin.from("assessments").select("*").eq("id", ca.assessment_id).maybeSingle(),
      admin.from("questions").select("id, prompt, question_type, assessment_sections!inner(assessment_id)").eq("id", questionId).eq("assessment_sections.assessment_id", ca.assessment_id).maybeSingle(),
    ]);
    if (!test || (test as { follow_ups?: unknown }).follow_ups !== true) return null;
    if (!question || question.question_type !== "text") return null;

    const choice = await pickScoringEngine(admin, (test as { engine?: string | null }).engine);
    if (!choice.loaded) return null;
    const { text: reply } = await callEngine(
      choice.loaded.config,
      choice.loaded.apiKey,
      followUpSystem((test as { content_language?: string | null }).content_language),
      followUpUser(String(question.prompt ?? ""), text),
      { timeoutMs: FOLLOW_UP_TIMEOUT_MS, maxTokens: 1000 }
    );
    const prompt = parseFollowUp(extractJson(reply));
    if (!prompt) return null;
    const { error } = await admin.from("follow_ups").insert({
      candidate_assessment_id: candidateAssessmentId,
      question_id: questionId,
      prompt,
      first_answer: text,
      engine: choice.loaded.config.label,
    });
    if (error) {
      // Another tab made one first: use that.
      const { data: again } = await admin.from("follow_ups").select("prompt").eq("candidate_assessment_id", candidateAssessmentId).eq("question_id", questionId).maybeSingle();
      return (again?.prompt as string | undefined) ?? null;
    }
    return prompt;
  } catch {
    return null;
  }
}

// Records the first opening of a timed section (Batch 45) with the server's
// clock and returns its start in ms, or null. Ownership and the open status
// are checked in start_section (0038). Never throws.
export async function startSection(candidateAssessmentId: string, sectionId: string): Promise<number | null> {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("start_section", { p_candidate_assessment_id: candidateAssessmentId, p_section_id: sectionId });
    if (error || typeof data !== "string") return null;
    const at = Date.parse(data);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

// Live integrity flags (Batch 31). Logs one event for the candidate's own
// attempt through log_integrity_event (ownership, status, bounds and a rate
// limit are checked in the database). Returns false only when it is worth
// trying again later (no session reached the database); a refused event is
// dropped. The exam never waits for this.
export async function logIntegrityEvent(candidateAssessmentId: string, event: IntegrityEvent): Promise<boolean> {
  if (!event || !isIntegrityKind(event.kind)) return true;
  let notifyStaff = false;
  try {
    const supabase = await createClient();
    const details: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(event.details ?? {}).slice(0, 8)) {
      if (["string", "number", "boolean"].includes(typeof v)) details[k.slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : v;
    }
    if (event.phase === "end") details.phase = "end";
    if (typeof event.at === "number" && Number.isFinite(event.at)) details.client_at = new Date(event.at).toISOString();
    const { data, error } = await supabase.rpc("log_integrity_event", {
      p_candidate_assessment_id: candidateAssessmentId,
      p_kind: event.kind,
      p_duration_ms: typeof event.durationMs === "number" && Number.isFinite(event.durationMs) ? Math.round(event.durationMs) : null,
      p_question_index: typeof event.questionIndex === "number" && Number.isInteger(event.questionIndex) ? event.questionIndex : null,
      p_details: details,
    });
    if (error) return true;
    notifyStaff = !!(data as { notify?: boolean } | null)?.notify;
  } catch {
    return false;
  }
  if (notifyStaff) await notifyStaffOfIntegrity(candidateAssessmentId, event.kind);
  return true;
}

// One in-app note to the person who created the test, on the first camera
// problem or the first screen leave of an attempt (the database decides
// "first"). The candidate's session cannot write staff notifications
// (notify_user refuses it), so this uses the server-only service client.
async function notifyStaffOfIntegrity(candidateAssessmentId: string, kind: IntegrityKind) {
  try {
    const db = createAdminClient();
    if (!db) return;
    const { data: ca } = await db
      .from("candidate_assessments")
      .select("id, assessments(title, created_by), candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, email)")
      .eq("id", candidateAssessmentId)
      .maybeSingle();
    const test = ca?.assessments as unknown as { title: string | null; created_by: string | null } | null;
    const person = ca?.candidate as unknown as { full_name: string | null; email: string | null } | null;
    if (!test?.created_by) return;
    const who = person?.full_name || person?.email || "A candidate";
    const what = CAMERA_PROBLEM_KINDS.includes(kind) ? "camera turned off or covered" : "left the test screen";
    await db.from("notifications").insert({
      user_id: test.created_by,
      title: `Integrity flag: ${what}`,
      body: `${who} (${test.title || "assessment"}): ${what} during the test. The test keeps running. Flags are for review, not automatic penalties.`,
      link: `/staff/reports/candidates/${candidateAssessmentId}`,
    });
  } catch {
    // Non-fatal: the event itself is stored and shown on the report page.
  }
}

// The current end time of an attempt in progress, so extra time granted by HR
// reaches a test that is already open (CAN-B-09). Null when it can't be read.
export async function getExamDeadline(candidateAssessmentId: string): Promise<number | null> {
  try {
    const supabase = await createClient();
    const { data: ca } = await supabase
      .from("candidate_assessments")
      .select("started_at, extra_minutes, status, assessments(time_limit_minutes)")
      .eq("id", candidateAssessmentId)
      .maybeSingle();
    if (!ca || ca.status !== "in_progress" || !ca.started_at) return null;
    const limit = (ca.assessments as unknown as { time_limit_minutes: number | null } | null)?.time_limit_minutes;
    return examDeadlineMs(ca.started_at as string, limit, (ca as { extra_minutes?: number | null }).extra_minutes ?? 0);
  } catch {
    return null;
  }
}

export async function submitAssessment(
  candidateAssessmentId: string,
  formData: FormData
): Promise<{ error: string } | void> {
  const supabase = await createClient();

  const { data: ca } = await supabase.from("candidate_assessments").select("id").eq("id", candidateAssessmentId).maybeSingle();
  if (!ca) redirect("/candidate");

  // Scores and the final status are written by the server, never by the
  // candidate's own session. Without the service key the answers stay on the
  // device and the candidate can try again.
  const db = createAdminClient();
  if (!db) return { error: "We couldn't submit right now. Your answers are still here. Try again in a moment." };

  // Locks the attempt and moves it to "submitted" exactly once. A second tab or
  // a retry after a failed scoring is safe: scored work is never touched again.
  const { data: before, error: gateError } = await supabase.rpc("begin_submit", {
    p_candidate_assessment_id: candidateAssessmentId,
  });
  if (gateError) return { error: SUBMIT_FAILED };
  if (before === "scored" || before === "reviewed") {
    redirect(`/candidate/assessments/${candidateAssessmentId}/submitted`);
  }

  // The answers in the form win; the saved draft fills any the form lacks.
  const { data: draftRow } = await db
    .from("candidate_assessments")
    .select("draft_answers")
    .eq("id", candidateAssessmentId)
    .maybeSingle();
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries((draftRow?.draft_answers as Record<string, string> | null) ?? {})) {
    answers[k] = String(v ?? "");
  }
  for (const [key, value] of formData.entries()) {
    if (key.startsWith("q_")) {
      const text = String(value ?? "");
      if (text !== "" || !(key.slice(2) in answers)) answers[key.slice(2)] = text;
    }
    // Answers to follow-up questions (Batch 47), kept under their own key.
    if (key.startsWith(FOLLOW_UP_KEY_PREFIX)) {
      const text = String(value ?? "");
      if (text !== "" || !(key in answers)) answers[key] = text;
    }
  }

  // The screen-leave count is kept by the database as events arrive
  // (log_integrity_event, 0027); nothing from the form is trusted for it.
  const result = await scoreAttempt(db, { candidateAssessmentId, answers });
  if (!result.ok) return { error: SUBMIT_FAILED };

  // The runner's submit reason reaches the confirmation page so it never
  // celebrates a submission the countdown forced through at zero.
  const reason = String(formData.get("submit_reason") || "manual");
  const suffix = reason === "expiry" ? "?reason=expiry" : "";
  redirect(`/candidate/assessments/${candidateAssessmentId}/submitted${suffix}`);
}
