import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { logIntegrityEvent, requestFollowUp, saveDraft, startAssessment, startSection, submitAssessment } from "./actions";
import { AssessmentRunner, type RunnerSection } from "./runner";
import { timersFromRows } from "@/lib/section-timer";
import { responseFormatOf } from "@/lib/response-format";
import { ProctoredAssessmentRunner } from "./proctoring-gate";
import { Icon } from "@/components/ui/Icon";
import { Card } from "@/components/ui/Surfaces";
import { ButtonLink } from "@/components/ui/Button";
import { StartTimedForm } from "./StartTimedForm";
import { nowMs } from "@/lib/time";
import { examDeadlineMs } from "@/lib/exam-time";
import { fillText, formatDateIn } from "@/lib/dates";
import { getT } from "@/i18n/server";

export default async function TakeAssessmentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { lang, t } = await getT();
  const w = t.candidate.start;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // This route sits outside the candidate workspace layout (no navigation,
  // so the exam can have focus), so it repeats the account-status check the
  // layout used to make.
  const { data: me } = await supabase.from("profiles").select("status").eq("id", user.id).single();
  if (me?.status !== "active") {
    await supabase.auth.signOut();
    redirect("/login?error=inactive");
  }

  const { data: ca } = await supabase
    .from("candidate_assessments")
    .select("id, status, started_at, due_at, candidate_id, assessment_id, assessments(title, description, time_limit_minutes, content_language)")
    .eq("id", id)
    .single();

  if (!ca || ca.candidate_id !== user.id) redirect("/candidate");
  if (["submitted", "scored", "reviewed"].includes(ca.status)) {
    // Batch 34 (U7): an old link to a finished attempt opens the new, open
    // attempt at the same test, if there is one.
    const { data: open } = await supabase
      .from("candidate_assessments")
      .select("id")
      .eq("assessment_id", ca.assessment_id)
      .eq("candidate_id", user.id)
      .in("status", ["invited", "in_progress"])
      .order("invited_at", { ascending: false })
      .limit(1);
    const openId = (open || [])[0]?.id as string | undefined;
    redirect(openId ? `/candidate/assessments/${openId}` : "/candidate/assessments");
  }

  const metaEarly = ca.assessments as unknown as { title: string; description: string; time_limit_minutes: number };

  // Extra time granted by HR (migration 0018). Read on its own and tolerant of
  // the column not existing yet, so the exam keeps working until the migration
  // has been run: a failed read simply means no extra time.
  const { data: extraRow } = await supabase.from("candidate_assessments").select("extra_minutes").eq("id", id).maybeSingle();
  const extraMinutes = (extraRow as { extra_minutes?: number } | null)?.extra_minutes ?? 0;
  const totalMinutes = (metaEarly?.time_limit_minutes || 60) + extraMinutes;

  // Deadline gate (E-06): once due_at has passed, the assessment can no longer
  // be STARTED. Someone already in progress keeps their full time.
  if (ca.status === "invited" && ca.due_at && new Date(ca.due_at).getTime() < nowMs()) {
    return (
      <div className="container-page max-w-2xl py-12">
        <h1 className="text-display text-foreground">{w.deadlineTitle}</h1>
        <p className="mt-3 text-body-large text-muted">
          {fillText(w.deadlineBody, { title: metaEarly?.title ?? "", date: formatDateIn(lang, ca.due_at) })}
        </p>
        <p className="mt-2 text-base text-muted">
          {w.deadlineHelp}
        </p>
        <div className="mt-7">
          <ButtonLink href="/candidate/assessments" variant="secondary" size="lg">
            {w.backToTests}
          </ButtonLink>
        </div>
      </div>
    );
  }

  // Pre-start screen: the timer must never start just because the page was
  // opened. The candidate sees the format, can try an unscored practice
  // question, and starts the clock deliberately.
  if (ca.status === "invited") {
    const startWithId = startAssessment.bind(null, id);
    const { data: cam } = await supabase
      .from("proctoring_settings")
      .select("camera_enabled")
      .eq("assessment_id", ca.assessment_id)
      .maybeSingle();
    const cameraRequired = cam?.camera_enabled;
    return (
      <div className="container-page max-w-2xl py-10 lg:py-14">
        <p className="text-mono-label text-muted">{w.readyLabel}</p>
        <h1 className="mt-2 text-display text-foreground">{metaEarly?.title}</h1>
        {metaEarly?.description && <p className="mt-3 text-body-large text-muted measure">{metaEarly.description}</p>}
        <ul className="mt-6 space-y-2 text-base text-foreground">
          <li className="flex items-center gap-2">
            <Icon name="timer" className="w-4 h-4 text-muted" />
            {fillText(w.minutesOnceStart, { n: totalMinutes })}
            {extraMinutes > 0 && <span className="text-muted">{fillText(w.includesExtra, { n: extraMinutes })}</span>}
          </li>
          {ca.due_at && (
            <li className="flex items-center gap-2">
              <Icon name="clock" className="w-4 h-4 text-muted" />
              {fillText(w.completeBy, { date: formatDateIn(lang, ca.due_at) })}
            </li>
          )}
          <li className="flex items-start gap-2 text-muted">
            <Icon name="check" className="w-4 h-4 mt-1 shrink-0" />
            {w.savedOnServer}
          </li>
          <li className="flex items-start gap-2 text-muted">
            <Icon name="timer" className="w-4 h-4 mt-1 shrink-0" />
            {w.timerKeepsRunning}
          </li>
        </ul>

        <Card className="mt-8 p-6">
          <h2 className="text-title text-foreground">{w.practiceTitle}</h2>
          <p className="mt-1 text-base text-muted">
            {w.practiceBody}
          </p>
          <div className="mt-4">
            <ButtonLink href={`/candidate/assessments/${id}/practice`} variant="secondary">
              {w.practiceButton}
            </ButtonLink>
          </div>
        </Card>

        <StartTimedForm caId={id} minutes={totalMinutes} cameraRequired={!!cameraRequired} startAction={startWithId} text={w} />
        <p className="mt-5 text-center">
          <Link href="/candidate/assessments" className="inline-flex min-h-11 items-center text-sm font-semibold text-accent hover:underline">
            {w.backToTests}
          </Link>
        </p>
      </div>
    );
  }

  const startedAt = ca.started_at || new Date().toISOString();

  // Fetched through get_runner_questions() (SECURITY DEFINER) rather than a
  // direct assessment_sections/questions select -- the base `questions`
  // table is staff-only now (options.correct is not safe for a direct,
  // client-reachable table read), and this RPC's options are already
  // stripped of `correct` regardless of caller. See
  // supabase/migrations/0012_secure_mcq_scoring.sql.
  const [{ data: runnerRows }, { data: proctoring }, { data: caseRows }] = await Promise.all([
    supabase.rpc("get_runner_questions", { p_candidate_assessment_id: id }),
    // Shared cases (Batch 46, 0039). A missing function means no cases.
    supabase.rpc("get_runner_cases", { p_candidate_assessment_id: id }),
    supabase.from("proctoring_settings").select("camera_enabled, storage_backend").eq("assessment_id", ca.assessment_id).maybeSingle(),
  ]);

  type RunnerRow = {
    section_id: string;
    section_title: string;
    question_id: string;
    question_type: string;
    prompt: string;
    options: { key: string; text: string }[] | null;
    // 0033: the answer format (never the key). Absent before the migration.
    response_format?: string | null;
  };

  const rows = (runnerRows || []) as unknown as RunnerRow[];
  const caseByQuestion = new Map(
    ((caseRows || []) as { question_id: string; case_file_id: string; case_title: string | null; case_body: string; case_update: string | null }[]).map((c) => [
      c.question_id,
      { caseFile: { id: c.case_file_id, title: c.case_title ?? "", body: c.case_body }, caseUpdate: c.case_update },
    ])
  );
  const sectionOrder: string[] = [];
  const sectionMap = new Map<string, RunnerSection>();
  for (const r of rows) {
    if (!sectionMap.has(r.section_id)) {
      sectionMap.set(r.section_id, { id: r.section_id, title: r.section_title, questions: [] });
      sectionOrder.push(r.section_id);
    }
    sectionMap.get(r.section_id)!.questions.push({
      id: r.question_id,
      type: r.question_type,
      prompt: r.prompt,
      options: r.options || [],
      format: responseFormatOf(r.response_format),
      ...(caseByQuestion.get(r.question_id) ?? {}),
    });
  }
  const runnerSections: RunnerSection[] = sectionOrder.map((sid) => sectionMap.get(sid)!);

  const meta = ca.assessments as unknown as {
    title: string;
    description: string;
    time_limit_minutes: number;
    content_language: string | null;
  };
  const submitWithId = submitAssessment.bind(null, id);
  const saveDraftWithId = saveDraft.bind(null, id);
  const logIntegrityWithId = logIntegrityEvent.bind(null, id);

  // Answers saved on the server (migration 0021). Read on its own and tolerant
  // of the column not existing yet: a failed read means no saved answers.
  const { data: draftRow } = await supabase.from("candidate_assessments").select("draft_answers").eq("id", id).maybeSingle();
  const serverDraft = ((draftRow as { draft_answers?: Record<string, string> | null } | null)?.draft_answers ?? null) as Record<string, string> | null;
  const serverNow = nowMs();

  // Section timers (Batch 45, 0038). Tolerant of the function not existing yet.
  const { data: timerRows } = await supabase.rpc("get_runner_section_timers", { p_candidate_assessment_id: id });
  const sectionTimers = timersFromRows((timerRows || []) as { section_id: string; time_limit_minutes: number | null; started_at: string | null }[]);
  const startSectionWithId = startSection.bind(null, id);

  // Follow-up questions (Batch 47, 0040). Off when the column or table is missing.
  const [{ data: testRow }, { data: fuRows }] = await Promise.all([
    supabase.from("assessments").select("*").eq("id", ca.assessment_id).maybeSingle(),
    supabase.from("follow_ups").select("question_id, prompt").eq("candidate_assessment_id", id),
  ]);
  const followUpsEnabled = (testRow as { follow_ups?: unknown } | null)?.follow_ups === true;
  const followUps = Object.fromEntries(((fuRows || []) as { question_id: string; prompt: string }[]).map((r) => [r.question_id, r.prompt]));
  const requestFollowUpWithId = requestFollowUp.bind(null, id);

  const deadlineMs = examDeadlineMs(startedAt, meta?.time_limit_minutes, extraMinutes);

  const totalQuestions = runnerSections.reduce((n, s) => n + s.questions.length, 0);

  if (proctoring?.camera_enabled) {
    return (
      <ProctoredAssessmentRunner
        caId={id}
        title={meta?.title || w.assessmentFallback}
        description={meta?.description || ""}
        deadlineMs={deadlineMs}
        totalQuestions={totalQuestions}
        sections={runnerSections}
        submitAction={submitWithId}
        saveDraftAction={saveDraftWithId}
        logIntegrityAction={logIntegrityWithId}
        sectionTimers={sectionTimers}
        startSectionAction={startSectionWithId}
        followUpsEnabled={followUpsEnabled}
        followUps={followUps}
        requestFollowUpAction={requestFollowUpWithId}
        serverNowMs={serverNow}
        serverDraft={serverDraft}
        watermarkLabel={user.email || "confidential"}
        storageBackend={(proctoring.storage_backend as "supabase" | "local") || "supabase"}
        contentLanguage={meta?.content_language}
        lang={lang}
        text={t.candidate}
      />
    );
  }

  return (
    <AssessmentRunner
      caId={id}
      title={meta?.title || w.assessmentFallback}
      description={meta?.description || ""}
      deadlineMs={deadlineMs}
      totalQuestions={totalQuestions}
      sections={runnerSections}
      submitAction={submitWithId}
      saveDraftAction={saveDraftWithId}
        logIntegrityAction={logIntegrityWithId}
        sectionTimers={sectionTimers}
        startSectionAction={startSectionWithId}
        followUpsEnabled={followUpsEnabled}
        followUps={followUps}
        requestFollowUpAction={requestFollowUpWithId}
      serverNowMs={serverNow}
      serverDraft={serverDraft}
      watermarkLabel={user.email || "confidential"}
      contentLanguage={meta?.content_language}
      lang={lang}
      text={t.candidate.exam}
    />
  );
}
