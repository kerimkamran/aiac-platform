import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  addSection,
  addQuestion,
  publishAssessment,
  updateProctoringSettings,
  updateFollowUps,
  deleteAssessment,
  updateAssessmentMeta,
  updateSectionTarget,
  updateSectionTimeLimit,
  updateCaseFile,
  deleteSection,
  deleteQuestion,
  moveSection,
  moveQuestion,
  updateQuestion,
  regenerateOneQuestion,
  createTranslatedVersion,
  createParallelVersion,
  duplicateAssessment,
  setAssessmentArchived,
  requestPublishReview,
  applySuggestedTime,
} from "../actions";
import { PublishChecklist } from "./PublishChecklist";
import { publishChecks as publishChecksFor, type CheckQuestion, type PublishCheck } from "@/lib/publish-checks";
import { Card, Icon, PageHeader, StatusBadge } from "@/components/ui";
import { normalizePurpose } from "@/lib/purpose";
import { ConfirmSubmitButton } from "@/components/ConfirmSubmitButton";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { InlineFormError } from "@/components/InlineFormError";
import { LEVELS, isLevelKey } from "@/lib/levels";
import { DIFFICULTY_INFO, resolveDifficulty } from "@/lib/difficulty";
import { buttonClass } from "@/components/ui/Button";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { AnswerKeyList, OptionRowsFields, ResponseFormatField } from "./AnswerKey";
import { newQuestionFormat, RESPONSE_FORMAT_LABELS, responseFormatOf } from "@/lib/response-format";
import type { KeyOption } from "@/lib/answer-key";
import { criticResultOf, editedCount, flaggedCount } from "@/lib/critic";
import { CriticBadge } from "./CriticBadge";
import { JudgeBadge } from "./JudgeBadge";
import { CaseFileBlock, type CaseFileRow } from "./CaseFileBlock";
import { loadKeyCheck } from "@/lib/key-check-server";
import { exposureCount, exposureState, retireAfterOf } from "@/lib/exposure";
import { disputedCount, judgeResultOf } from "@/lib/judges";
import { suggestedTimeMinutes, timedQuestionFromRow } from "@/lib/time-estimate";

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "added", variant: "success" },
];

// AI generation can legitimately take 30-90+ seconds; give the underlying
// Server Action room to finish instead of racing an unnecessarily tight default.
export const maxDuration = 120;

function CompetencySelect({
  name,
  competencies,
  required = false,
  placeholder,
}: {
  name: string;
  competencies: { id: string; name: string; category: string }[];
  required?: boolean;
  placeholder: string;
}) {
  const groups = ["Core", "Leadership", "Functional"]
    .map((cat) => ({ cat, items: competencies.filter((c) => c.category === cat) }))
    .filter((g) => g.items.length > 0);
  return (
    <select
      name={name}
      required={required}
      defaultValue=""
      className="w-full bg-surface border border-line-control rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
    >
      <option value="">{placeholder}</option>
      {groups.map((g) => (
        <optgroup key={g.cat} label={`${g.cat} (${g.items.length})`}>
          {g.items.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export default async function BuilderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; added?: string }>;
}) {
  const { id } = await params;
  await searchParams;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user?.id || "").maybeSingle();
  const isAdmin = profile?.role === "hr_admin" || profile?.role === "system_admin";
  // The database lets only these roles publish an AI-generated draft.
  const canPublishAi = profile?.role === "hr_admin" || profile?.role === "org_admin" || profile?.role === "system_admin";

  const { data: assessment } = await supabase.from("assessments").select("*").eq("id", id).single();
  if (!assessment) notFound();
  const purpose = normalizePurpose((assessment as { purpose?: string | null }).purpose);

  const [{ data: sections }, { data: competencies }, { data: invitees }, { data: proctoring }] = await Promise.all([
    supabase
      .from("assessment_sections")
      // * so the read works before and after 0038 adds time_limit_minutes.
      .select("*, competencies(name, category), questions(*)")
      .eq("assessment_id", id)
      .order("sequence"),
    // * so this works before and after 0041 adds active.
    supabase.from("competencies").select("*").order("category").order("name"),
    supabase
      .from("candidate_assessments")
      .select("id, status, candidate_id, candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, email)")
      .eq("assessment_id", id),
    supabase.from("proctoring_settings").select("camera_enabled, storage_backend").eq("assessment_id", id).maybeSingle(),
  ]);

  // Removed competencies (0041) are hidden from new sections and questions.
  const compList = ((competencies || []) as { id: string; name: string; category: string; active?: boolean | null }[])
    .filter((c) => c.active !== false)
    .map((c) => ({ id: c.id, name: c.name, category: c.category }));
  // Shared cases (Batch 46). Empty before migration 0039.
  const { data: caseRows } = await supabase.from("case_files").select("id, title, body").eq("assessment_id", id);
  const caseById = new Map(((caseRows || []) as CaseFileRow[]).map((c) => [c.id, c]));
  const caseStage = new Map<string, number>();
  const caseSeen = new Map<string, number>();
  for (const s of sections || []) {
    for (const q of ((s.questions || []) as { id: string; sequence: number | null; case_file_id?: string | null }[]).slice().sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
      if (!q.case_file_id) continue;
      const n = (caseSeen.get(q.case_file_id) ?? 0) + 1;
      caseSeen.set(q.case_file_id, n);
      caseStage.set(q.id, n);
    }
  }
  // Batch 44: how many candidates have seen these items, against the limit.
  const { data: qualitySettings } = await supabase.from("app_settings").select("value").eq("key", "quality").maybeSingle();
  const retireAfter = retireAfterOf(qualitySettings?.value);
  const seenBy = exposureCount((invitees || []) as { status: string }[]);
  const exposure = exposureState(seenBy, retireAfter);

  // The brief card: where this draft came from and what context the engine
  // was given. Counts and labels only; the context text is never shown here.
  const brief = assessment as { target_level?: string | null; difficulty?: string | null; vacancy_title?: string | null; test_type?: string | null; engine?: string | null; content_language?: string | null; generated_at?: string | null; generated_by?: string | null };
  const { data: briefRun } = await supabase
    .from("generation_runs")
    .select("context_snapshot, engine, created_at")
    .eq("assessment_id", id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const briefLevel = isLevelKey(brief.target_level) ? brief.target_level : null;
  const snapshot = (briefRun?.context_snapshot ?? null) as
    | { contextSent?: boolean; items?: { label: string; chars: number }[]; trimmed?: string[]; redaction?: { emails: number; phones: number } }
    | null;

  const { data: lockedData } = await supabase.rpc("assessment_is_locked", { p_assessment_id: id });
  const locked = lockedData === true;

  const questionCount = (sections || []).reduce((n, s) => n + ((s.questions as unknown[]) || []).length, 0);
  const publishChecks: PublishCheck[] = publishChecksFor({
    sections: (sections || []).map((s) => ({
      target_score: s.target_score,
      title: s.title,
      competency_id: s.competency_id,
      questions: (s.questions || []) as unknown as CheckQuestion[],
    })),
    keyCheck: (await loadKeyCheck(supabase, id, (sections || []).flatMap((s) => (s.questions || []) as unknown as Parameters<typeof loadKeyCheck>[2]))) ?? undefined,
  });
  // A hand-added question starts in the draft's own answer format (Batch 38).
  const addFormat = newQuestionFormat({
    chosen: (briefRun?.context_snapshot as { answerFormat?: unknown } | null)?.answerFormat,
    level: briefLevel,
    existing: (sections || [])
      .flatMap((s) => (s.questions || []) as { question_type?: string; response_format?: unknown }[])
      .filter((q) => q.question_type === "mcq")
      .map((q) => q.response_format),
  });
  const flagged = flaggedCount((sections || []).flatMap((s) => (s.questions || []) as { quality?: unknown }[]));
  const disputed = disputedCount((sections || []).flatMap((s) => (s.questions || []) as { quality?: unknown }[]));
  const editedAfterFlag = editedCount((sections || []).flatMap((s) => (s.questions || []) as { quality?: unknown }[]));
  // Batch 40: the suggested time from the current questions. A draft whose
  // limit nobody set by hand already follows it; otherwise it is shown next
  // to the limit for the reviewer to take or leave.
  const suggestedMinutes = suggestedTimeMinutes(
    (sections || []).flatMap((s) => ((s.questions || []) as Parameters<typeof timedQuestionFromRow>[0][]).map(timedQuestionFromRow)),
    briefLevel
  );
  const timeLimitMinutes = Number(assessment.time_limit_minutes);
  const limitSetByHand = (assessment as { time_limit_manual?: unknown }).time_limit_manual !== false;
  const sourceLanguage = brief.content_language === "az" || brief.content_language === "ru" ? brief.content_language : "en";
  const translationTargets = (["az", "ru"] as const).filter((l) => l !== sourceLanguage);
  const addSectionWithId = addSection.bind(null, id);
  const updateProctoringWithId = updateProctoringSettings.bind(null, id);
  const updateMetaWithId = updateAssessmentMeta.bind(null, id);

  return (
    <div className="p-6 lg:p-10 max-w-6xl">
      <Link href="/staff/builder" className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground mb-5 font-medium">
        <Icon name="arrowLeft" className="w-4 h-4" />
        All assessments
      </Link>

      <PageHeader title={assessment.title} subtitle={assessment.description || undefined}>
        <StatusBadge status={assessment.status} />
        <Link
          href={`/staff/builder/${id}/preview`}
          className="inline-flex items-center gap-2 border border-line text-sm font-semibold px-4 py-2.5 rounded-xl text-foreground hover:border-accent hover:text-accent-dark transition-colors"
        >
          <Icon name="eye" className="w-4 h-4" />
          Preview as candidate
        </Link>
        {assessment.status === "draft" && !!assessment.generated_by && !canPublishAi && (
          <form action={requestPublishReview.bind(null, id)} className="flex items-center gap-3">
            <SubmitButton pendingLabel="Sending…">Send for approval</SubmitButton>
            <span className="text-xs text-muted max-w-56">AI drafts are published by an HR admin after they check every question.</span>
          </form>
        )}
        {assessment.status === "draft" && (!assessment.generated_by || canPublishAi) && (
          <PublishChecklist
            title={assessment.title}
            checks={publishChecks}
            aiDraft={!!assessment.generated_by}
            flagged={flagged}
            edited={editedAfterFlag}
            disputed={disputed}
            action={publishAssessment.bind(null, id)}
          />
        )}
        {assessment.status === "archived" && (
          <form action={setAssessmentArchived.bind(null, id, false)}>
            <SubmitButton pendingLabel="Restoring…">Restore this test</SubmitButton>
          </form>
        )}
        <Link
          href={`/staff/builder/${id}/key-check`}
          className="inline-flex items-center gap-2 border border-line text-sm font-semibold px-4 py-2.5 rounded-xl text-foreground hover:border-accent hover:text-accent-dark transition-colors"
        >
          <Icon name="check" className="w-4 h-4" />
          Expert key check
        </Link>
        {assessment.status !== "draft" && (
          <Link
            href={`/staff/builder/${id}/stats`}
            className="inline-flex items-center gap-2 border border-line text-sm font-semibold px-4 py-2.5 rounded-xl text-foreground hover:border-accent hover:text-accent-dark transition-colors"
          >
            <Icon name="chart" className="w-4 h-4" />
            Item statistics
          </Link>
        )}
        {assessment.status === "published" && (
          <Link href={`/staff/invite?test=${id}`} className={buttonClass({ size: "md" })}>
            Invite candidates to this test
          </Link>
        )}
        {isAdmin && (
          <form action={deleteAssessment.bind(null, id)}>
            <ConfirmSubmitButton
              confirmMessage={`Delete "${assessment.title}"? This removes all its sections, questions, invitations, and candidate results. This can't be undone.`}
              icon="trash"
              className="inline-flex items-center gap-2 border border-line text-critical text-sm font-semibold px-4 py-2.5 rounded-xl hover:border-critical hover:bg-critical-soft transition-colors"
            >
              Delete
            </ConfirmSubmitButton>
          </form>
        )}
      </PageHeader>

      <details className="group mb-6">
        <summary className="cursor-pointer text-sm text-muted hover:text-foreground font-semibold inline-flex items-center gap-1.5 list-none">
          <Icon name="grid" className="w-4 h-4" />
          Edit title, description &amp; time limit
          <span className="font-normal">
            · {timeLimitMinutes} min{questionCount > 0 && suggestedMinutes !== timeLimitMinutes ? ` (suggested ${suggestedMinutes})` : ""}
          </span>
        </summary>
        <Card className="p-5 mt-3">
          <form action={updateMetaWithId} className="space-y-3">
            <input
              name="title"
              required
              defaultValue={assessment.title}
              className="w-full bg-background border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <textarea
              name="description"
              defaultValue={assessment.description || ""}
              rows={2}
              className="w-full bg-background border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <div className="flex items-center gap-3">
              <label className="text-xs font-semibold text-muted shrink-0">Time limit (minutes)</label>
              <input
                name="time_limit_minutes"
                type="number"
                min={5}
                defaultValue={assessment.time_limit_minutes}
                className="w-32 bg-background border border-line-control rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              />
              <p className="text-xs text-muted">
                Suggested time: <span className="font-semibold text-foreground">{suggestedMinutes} min</span>
              </p>
              <button className={buttonClass({ size: "sm", className: "ml-auto" })}>
                Save changes
              </button>
            </div>
            <p className="text-xs text-muted">
              The suggestion is reading time (about 200 words a minute) plus thinking time for each answer format, rounded up to the next 5 minutes.{" "}
              {assessment.status !== "draft"
                ? "This test keeps its time limit unless you change it."
                : limitSetByHand
                  ? "The time limit was set by hand, so it stays as it is when questions change."
                  : "This draft follows it while questions change. Type another limit to set your own."}
            </p>
          </form>
          {questionCount > 0 && suggestedMinutes !== timeLimitMinutes && !locked && assessment.status !== "archived" && (
            <form action={applySuggestedTime.bind(null, id)} className="mt-3">
              <SubmitButton variant="secondary" pendingLabel="Saving…">{`Use the suggested ${suggestedMinutes} min`}</SubmitButton>
            </form>
          )}
        </Card>
      </details>

      <ToastFromParams specs={TOAST_SPECS} />

      {locked && (
        <p role="status" className="mb-6 text-sm text-warning bg-warning-soft rounded-xl px-4 py-3">
          Candidates have started this assessment, so its questions are locked. Make a copy to change them.
        </p>
      )}

      {exposure !== "fresh" && (
        <div className={`rounded-xl px-4 py-3 mb-6 text-sm ${exposure === "over" ? "bg-critical-soft" : "bg-warning-soft"}`}>
          <p className="font-semibold text-foreground">
            {seenBy} candidates have seen these questions (limit {retireAfter}).
          </p>
          <p className="text-foreground mt-0.5">
            {exposure === "over"
              ? "Questions leak once many people have seen them. Make a parallel version, run its expert key check, then archive this test."
              : "This test is close to its limit. Prepare a parallel version now so it is ready in time."}
          </p>
        </div>
      )}

      <Card className="p-5 mb-6 flex flex-wrap items-center gap-3">
        <p className="text-sm font-bold text-foreground mr-auto">Reuse</p>
        <form action={duplicateAssessment.bind(null, id)}>
          <SubmitButton variant="secondary" pendingLabel="Copying…">Make an exact copy</SubmitButton>
        </form>
        {translationTargets.map((lang) => (
          <form key={lang} action={createTranslatedVersion.bind(null, id)}>
            <input type="hidden" name="language" value={lang} />
            <SubmitButton variant="secondary" disabled={questionCount === 0} pendingLabel="Translating… about a minute">
              Create {lang === "az" ? "Azərbaycan" : "Русская"} version
            </SubmitButton>
          </form>
        ))}
        <form action={createParallelVersion.bind(null, id)}>
          <SubmitButton variant="secondary" disabled={questionCount === 0} pendingLabel="Rewriting… about a minute">
            Make a parallel version
          </SubmitButton>
        </form>
        <p className="basis-full text-xs text-muted">
          A parallel version keeps every competency, decision and answer key but changes the setting, names and figures, so it can replace a test many
          candidates have seen.
        </p>
        <p className="basis-full text-xs text-muted">
          A translation keeps the same questions, options and answer key (scores and failure types), so candidates for the same vacancy get comparable tests. It is a new draft and needs its own review.
        </p>
      </Card>

      <Card className="p-6 mb-6">
        <p className="text-sm font-bold text-foreground mb-3 flex items-center gap-2">
          <Icon name="layers" className="w-4 h-4 text-accent-dark" />
          Brief
        </p>
        <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <dt className="text-xs font-semibold text-muted">{brief.test_type === "general" ? "Type" : "Job title / vacancy"}</dt>
            <dd className="font-medium text-foreground">{brief.test_type === "general" ? "General competency test (no job title)" : brief.vacancy_title || "Not set"}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold text-muted">Level</dt>
            <dd className="font-medium text-foreground">
              {briefLevel
                ? `${LEVELS[briefLevel].label} · pass mark ${LEVELS[briefLevel].passMark}% · ${DIFFICULTY_INFO[resolveDifficulty(brief.difficulty, briefLevel)].label} difficulty`
                : "Not set"}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold text-muted">Purpose and language</dt>
            <dd className="font-medium text-foreground capitalize">
              {purpose} · {brief.content_language === "az" ? "Azərbaycan dili" : brief.content_language === "ru" ? "Русский" : "English"}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold text-muted">Generated with</dt>
            <dd className="font-medium text-foreground">
              {assessment.mode === "manual" || !assessment.generated_at
                ? "Written by hand or created empty"
                : `${brief.engine ?? "AI engine"}${brief.generated_at ? ` · ${new Date(brief.generated_at).toLocaleDateString()}` : ""}`}
            </dd>
          </div>
        </dl>
        <div className="mt-4 border-t border-line pt-4 text-xs text-muted space-y-1.5">
          {!snapshot ? (
            <p>No AI generation was recorded for this draft.</p>
          ) : snapshot.contextSent && snapshot.items && snapshot.items.length > 0 ? (
            <>
              <p className="font-semibold text-foreground">Role context sent to the engine</p>
              <p>{snapshot.items.map((i) => `${i.label} (${i.chars.toLocaleString()} characters)`).join(" · ")}</p>
            </>
          ) : (
            <p>Generated from the competencies and level only. No role context was sent.</p>
          )}
          {snapshot?.trimmed && snapshot.trimmed.length > 0 && <p>Trimmed to fit the limit: {snapshot.trimmed.join(", ")}.</p>}
          {snapshot?.redaction && snapshot.redaction.emails + snapshot.redaction.phones > 0 && (
            <p>
              Removed before sending: {snapshot.redaction.emails} e-mail address(es), {snapshot.redaction.phones} phone number(s).
            </p>
          )}
        </div>
      </Card>

      <div className="grid lg:grid-cols-[1.7fr_1fr] gap-6 items-start">
        {/* Sections & questions */}
        <div className="space-y-5">
          {(sections || []).map((section, si) => {
            const comp = section.competencies as unknown as { name: string; category: string } | null;
            const questions = ((section.questions || []) as unknown as {
              id: string;
              question_type: string;
              prompt: string;
              options: KeyOption[] | null;
              weight: number;
              sequence: number;
              // 0033; absent before the migration (then 'single').
              response_format?: string | null;
              // 0034: the critic result, staff only.
              quality?: unknown;
            }[]).sort((a, b) => a.sequence - b.sequence);
            return (
              <Card key={section.id} className="p-6">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <p className="font-bold text-foreground">
                    <span className="text-muted font-semibold mr-2">S{si + 1}</span>
                    {section.title}
                  </p>
                  <div className="flex items-center gap-2">
                    {comp && (
                      <span className="text-xs font-semibold text-accent-dark bg-accent-soft px-2.5 py-1 rounded-full">
                        {comp.name}
                      </span>
                    )}
                    {/* Design-execution-plan Phase 5 / T5.3: there was no way
                        to reorder sections or questions before this -- only
                        add and delete. Keyboard-operable up/down buttons
                        only; no drag path, since a drag-only reorder would
                        fail WCAG 2.5.7 exactly like the old slide control did
                        before Phase 4's T4.1 fix. */}
                    <div className="flex items-center gap-0.5">
                      <form action={moveSection.bind(null, section.id, id, "up")}>
                        <button
                          type="submit"
                          disabled={si === 0}
                          aria-label={`Move section "${section.title}" up`}
                          className="p-1.5 rounded-lg text-muted hover:text-foreground hover:bg-line-soft transition-colors disabled:opacity-30 disabled:pointer-events-none"
                        >
                          <Icon name="arrowUp" className="w-4 h-4" />
                        </button>
                      </form>
                      <form action={moveSection.bind(null, section.id, id, "down")}>
                        <button
                          type="submit"
                          disabled={si === (sections || []).length - 1}
                          aria-label={`Move section "${section.title}" down`}
                          className="p-1.5 rounded-lg text-muted hover:text-foreground hover:bg-line-soft transition-colors disabled:opacity-30 disabled:pointer-events-none"
                        >
                          <Icon name="arrowDown" className="w-4 h-4" />
                        </button>
                      </form>
                    </div>
                    <form action={updateSectionTarget.bind(null, section.id, id)} className="flex items-center gap-1.5">
                      <label className="text-xs font-semibold text-muted" htmlFor={`target-${section.id}`}>
                        Target
                      </label>
                      <input
                        id={`target-${section.id}`}
                        name="target_score"
                        type="number"
                        min={0}
                        max={100}
                        defaultValue={section.target_score ?? ""}
                        placeholder="—"
                        className="w-14 bg-surface border border-line-control rounded-lg px-2 py-1 text-xs text-center focus:outline-none focus:ring-2 focus:ring-accent"
                      />
                      <button className="text-xs font-semibold text-accent-dark hover:underline">Set</button>
                    </form>
                    <form action={updateSectionTimeLimit.bind(null, section.id, id)} className="flex items-center gap-1.5">
                      <label className="text-xs font-semibold text-muted" htmlFor={`minutes-${section.id}`}>
                        Section time
                      </label>
                      <input
                        id={`minutes-${section.id}`}
                        name="section_minutes"
                        type="number"
                        min={1}
                        max={240}
                        disabled={locked}
                        defaultValue={(section as { time_limit_minutes?: number | null }).time_limit_minutes ?? ""}
                        placeholder="—"
                        title="Minutes from when the candidate first opens this section. Blank: no section limit."
                        className="w-14 bg-surface border border-line-control rounded-lg px-2 py-1 text-xs text-center focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-50"
                      />
                      <span className="text-xs text-muted">min</span>
                      {!locked && <button className="text-xs font-semibold text-accent-dark hover:underline">Set</button>}
                    </form>
                    <form action={deleteSection.bind(null, section.id, id)}>
                      <ConfirmSubmitButton
                        confirmMessage={`Delete section "${section.title}" and all its questions?`}
                        icon="trash"
                        label={`Delete section "${section.title}"`}
                        className="p-1.5 rounded-lg text-muted hover:text-critical hover:bg-critical-soft transition-colors"
                        compact
                      />
                    </form>
                  </div>
                </div>
                <InlineFormError field={`target_score-${section.id}`} className="text-xs font-medium text-critical -mt-3 mb-4" />

                <div className="space-y-3 mb-4">
                  {questions.map((q, qi) => (
                    <div key={q.id} className="border border-line rounded-xl px-4 py-3">
                      {(() => {
                        const cf = (q as { case_file_id?: string | null }).case_file_id;
                        const c = cf ? caseById.get(cf) : undefined;
                        return c ? (
                          <CaseFileBlock
                            caseFile={c}
                            update={(q as { case_update?: string | null }).case_update}
                            stage={caseStage.get(q.id) ?? 1}
                            first={caseStage.get(q.id) === 1}
                            editAction={updateCaseFile.bind(null, c.id, id)}
                            locked={locked}
                          />
                        ) : null;
                      })()}
                      <div className="flex items-start justify-between gap-3">
                        <p className="text-sm text-foreground">
                          <span className="text-muted font-semibold mr-1.5">{qi + 1}.</span>
                          {q.prompt}
                        </p>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-muted bg-background ring-1 ring-inset ring-line px-2 py-1 rounded-full">
                            <Icon name={q.question_type === "mcq" ? "checkCircle" : "file"} className="w-3 h-3" />
                            {q.question_type === "mcq"
                              ? responseFormatOf(q.response_format) === "single"
                                ? "MCQ"
                                : `MCQ · ${RESPONSE_FORMAT_LABELS[responseFormatOf(q.response_format)]}`
                              : "Open"}{" "}
                            · w{q.weight}
                          </span>
                          <div className="flex items-center gap-0.5">
                            <form action={moveQuestion.bind(null, q.id, section.id, id, "up")}>
                              <button
                                type="submit"
                                disabled={qi === 0}
                                aria-label={`Move question ${qi + 1} up`}
                                className="p-1.5 rounded-lg text-muted hover:text-foreground hover:bg-line-soft transition-colors disabled:opacity-30 disabled:pointer-events-none"
                              >
                                <Icon name="arrowUp" className="w-3.5 h-3.5" />
                              </button>
                            </form>
                            <form action={moveQuestion.bind(null, q.id, section.id, id, "down")}>
                              <button
                                type="submit"
                                disabled={qi === questions.length - 1}
                                aria-label={`Move question ${qi + 1} down`}
                                className="p-1.5 rounded-lg text-muted hover:text-foreground hover:bg-line-soft transition-colors disabled:opacity-30 disabled:pointer-events-none"
                              >
                                <Icon name="arrowDown" className="w-3.5 h-3.5" />
                              </button>
                            </form>
                          </div>
                          <form action={deleteQuestion.bind(null, q.id, section.id, id)}>
                            <ConfirmSubmitButton
                              confirmMessage="Delete this question?"
                              icon="trash"
                              label={`Delete question ${qi + 1}`}
                              className="p-1.5 rounded-lg text-muted hover:text-critical hover:bg-critical-soft transition-colors"
                              compact
                            />
                          </form>
                        </div>
                      </div>
                      <CriticBadge result={criticResultOf(q.quality)} />
                      <JudgeBadge result={judgeResultOf(q.quality)} options={q.options ?? []} />
                      {q.options && q.options.length > 0 && (
                        <AnswerKeyList options={q.options} format={q.question_type === "mcq" ? responseFormatOf(q.response_format) : "single"} />
                      )}
                      {locked ? (
                        <p className="text-xs text-muted mt-2">Locked: candidates have started this assessment.</p>
                      ) : (
                        <details className="mt-3">
                          <summary className="cursor-pointer text-xs font-semibold text-accent-dark list-none">Edit or regenerate</summary>
                          <form action={updateQuestion.bind(null, q.id, id)} className="mt-3 space-y-3 bg-background rounded-xl p-4 border border-line">
                            <label className="block text-xs font-semibold text-muted" htmlFor={`prompt-${q.id}`}>
                              Question
                            </label>
                            <textarea
                              id={`prompt-${q.id}`}
                              name="prompt"
                              defaultValue={q.prompt}
                              rows={3}
                              className="w-full bg-surface border border-line-control rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
                            />
                            {q.question_type === "mcq" && (
                              <>
                                <ResponseFormatField idPrefix={`edit-${q.id}`} value={responseFormatOf(q.response_format)} />
                                <OptionRowsFields idPrefix={`edit-${q.id}`} options={q.options} />
                              </>
                            )}
                            <SubmitButton size="sm" pendingLabel="Saving…">
                              Save question
                            </SubmitButton>
                          </form>
                          <form action={regenerateOneQuestion.bind(null, q.id, id)} className="mt-3 flex flex-wrap items-end gap-2">
                            <label className="flex-1 min-w-[12rem] text-xs font-semibold text-muted">
                              Replace with a new question (optional note)
                              <input
                                name="note"
                                maxLength={300}
                                placeholder="e.g. make it harder, more telecom"
                                className="mt-1 w-full bg-surface border border-line-control rounded-xl px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-accent"
                              />
                            </label>
                            <SubmitButton variant="secondary" pendingLabel="Generating…">Regenerate</SubmitButton>
                          </form>
                        </details>
                      )}
                    </div>
                  ))}
                  {questions.length === 0 && <p className="text-xs text-muted">No questions yet — add the first one below.</p>}
                </div>

                {!locked && (
                <details className="group">
                  <summary className="cursor-pointer text-sm text-accent-dark font-semibold inline-flex items-center gap-1.5 list-none">
                    <Icon name="plus" className="w-4 h-4" />
                    Add question
                  </summary>
                  <form
                    action={async (formData: FormData) => {
                      "use server";
                      await addQuestion(section.id, id, formData);
                    }}
                    className="mt-4 space-y-3 bg-background rounded-xl p-4 border border-line"
                  >
                    <div className="grid sm:grid-cols-2 gap-3">
                      <select name="question_type" className="bg-surface border border-line-control rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent">
                        <option value="text">Open response (text)</option>
                        <option value="mcq">Multiple choice</option>
                      </select>
                      <CompetencySelect name="competency_id" competencies={compList} placeholder="(inherit section competency)" />
                    </div>
                    <textarea
                      name="prompt"
                      required
                      placeholder="Question prompt — e.g. 'Describe a time you had to deliver a result under a tight deadline…'"
                      rows={2}
                      className="w-full bg-surface border border-line-control rounded-xl px-3 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
                    />
                    <details>
                      <summary className="cursor-pointer text-xs font-semibold text-accent-dark list-none">Multiple choice: options and answer key</summary>
                      <div className="mt-2 space-y-3">
                        <ResponseFormatField idPrefix={`add-${section.id}`} value={addFormat} />
                        <OptionRowsFields idPrefix={`add-${section.id}`} />
                      </div>
                    </details>
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted">
                      <label className="flex items-center gap-2">
                        Weight:
                        <input name="weight" type="number" min={1} defaultValue={1} className="w-16 bg-surface border border-line-control rounded-lg px-2 py-1.5" />
                      </label>
                    </div>
                    <button className={buttonClass({ size: "sm" })}>
                      Add question
                    </button>
                  </form>
                </details>
                )}

              </Card>
            );
          })}

          {/* Add section */}
          <Card className="p-6">
            <form action={addSectionWithId} className="space-y-3">
              <p className="font-bold text-foreground text-sm flex items-center gap-2">
                <Icon name="layers" className="w-4 h-4 text-accent-dark" />
                Add section
              </p>
              <input
                name="title"
                required
                placeholder="Section title — e.g. 'Communication scenarios'"
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
              />
              <CompetencySelect name="competency_id" competencies={compList} required placeholder="Map to a competency…" />
              <button className={buttonClass({ size: "md", block: true })}>
                Add section
              </button>
            </form>
          </Card>
        </div>

        {/* Assigned candidates (read-only) -- inviting/assigning candidates now
            happens in People & Access, where the assessment package is chosen
            as part of the invite itself, so the Builder stays focused on
            composing the assessment. */}
        <Card className="p-6 sticky top-6">
          <p className="font-bold text-foreground text-sm flex items-center gap-2 mb-1">
            <Icon name="users" className="w-4 h-4 text-accent-dark" />
            Assigned candidates
          </p>
          <p className="text-xs text-muted mb-4">
            To invite or assign someone to this assessment, go to{" "}
            <Link href={`/staff/invite?test=${id}`} className="font-semibold text-accent-dark hover:underline">
              Invite a candidate
            </Link>{" "}
            and pick this assessment.
          </p>
          <div className="space-y-2.5 max-h-96 overflow-y-auto">
            {(invitees || []).map((iv) => {
              const cand = iv.candidate as unknown as { full_name: string; email: string } | null;
              return (
                <div key={iv.id} className="flex items-center justify-between gap-3 text-xs border border-line rounded-xl px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground truncate">{cand?.full_name}</p>
                    <p className="text-xs text-muted truncate">{cand?.email}</p>
                  </div>
                  <StatusBadge status={iv.status} />
                </div>
              );
            })}
            {(!invitees || invitees.length === 0) && <p className="text-xs text-muted">No one assigned yet.</p>}
          </div>
        </Card>
      </div>

      <Card className="p-6 mb-6">
        <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
          <Icon name="camera" className="w-4 h-4 text-accent-dark" />
          Proctoring
        </p>
        <p className="text-xs text-muted mb-4">
          When enabled, candidates are asked for camera consent and a video of the session is recorded. This is a
          consent-gated recording only — it is not analyzed automatically for gestures, emotions, or behavior.
          {proctoring == null && (
            <>
              {" "}
              No setting has been saved yet, so candidates take this test without the camera.
              {purpose === "hiring" ? " Hiring tests usually record — tick the box and save to turn it on." : ""}
            </>
          )}
        </p>
        <form action={updateProctoringWithId} className="flex flex-wrap items-center gap-4">
          <label className="inline-flex items-center gap-2.5 text-sm font-medium cursor-pointer">
            <input
              type="checkbox"
              name="camera_enabled"
              defaultChecked={proctoring?.camera_enabled ?? false}
              className="w-4 h-4 accent-[color:var(--brand)]"
            />
            Require camera recording for this assessment
          </label>
          <label className="inline-flex items-center gap-2 text-sm">
            <span className="text-muted">Store recordings in:</span>
            <select
              name="storage_backend"
              defaultValue={proctoring?.storage_backend || "supabase"}
              className="bg-surface border border-line-control rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <option value="supabase">Project database (Supabase secure storage)</option>
              <option value="local">Candidate&apos;s device only (not uploaded)</option>
            </select>
          </label>
          <button className={buttonClass({ size: "md" })}>
            Save
          </button>
        </form>
      </Card>

      <Card className="p-6 mb-6">
        <p className="text-sm font-bold text-foreground mb-1">Follow-up questions</p>
        <p className="text-xs text-muted mb-4">
          When on, an open answer of 30 words or more gets one follow-up question built on what the candidate wrote (a trade-off they skipped, a
          risk, what they would do if an assumption failed). The first answer is then locked, and both answers are scored together. On by
          default at Ultimate difficulty.
        </p>
        <form action={updateFollowUps.bind(null, id)} className="flex flex-wrap items-center gap-4">
          <label className="inline-flex items-center gap-2.5 text-sm font-medium cursor-pointer">
            <input
              type="checkbox"
              name="follow_ups"
              defaultChecked={(assessment as { follow_ups?: boolean }).follow_ups === true}
              disabled={locked}
              className="w-4 h-4 accent-[color:var(--brand)]"
            />
            Ask follow-up questions on open answers
          </label>
          {!locked && <button className={buttonClass({ size: "md", variant: "secondary" })}>Save</button>}
        </form>
      </Card>
    </div>
  );
}
