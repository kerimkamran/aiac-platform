"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { scoreAttempt } from "@/lib/score-attempt";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { examDeadlineMs } from "@/lib/exam-time";
import { CAMERA_PROBLEM_KINDS, isIntegrityKind, type IntegrityEvent, type IntegrityKind } from "@/lib/integrity";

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
