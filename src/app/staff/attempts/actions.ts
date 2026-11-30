"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getSessionProfile, logAudit, STAFF_ROLES } from "@/lib/authz";
import { assignAssessment } from "@/lib/invite";
import { describeAssignResult, isFinishedStatus, type AssignTone } from "@/lib/attempts";
import { deadlineFromDate } from "@/lib/deadline";

// "Start a new attempt" (Batch 34, UAT U7): one server path, used by the
// Invite wizard, People and the candidate report. The database function
// start_new_attempt checks again that the caller is staff and that nothing is
// open, and writes the audit log in the same transaction.

export type NewAttemptResult =
  | { ok: true; tone: AssignTone; message: string; attemptId: string | null }
  | { ok: false; error: string };

export async function startNewAttempt(previousAttemptId: string, dueDate?: string): Promise<NewAttemptResult> {
  const me = await getSessionProfile();
  if (!me || me.status !== "active" || !(STAFF_ROLES as readonly string[]).includes(me.role)) {
    return { ok: false, error: "You don't have access to send tests." };
  }
  const deadline = deadlineFromDate(String(dueDate || ""));
  if (!deadline.ok) return { ok: false, error: deadline.error };

  const supabase = await createClient();
  const { data: prev } = await supabase
    .from("candidate_assessments")
    .select("id, status, assessment_id, candidate_id, candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, email), assessments(title, status)")
    .eq("id", previousAttemptId)
    .maybeSingle();
  if (!prev) return { ok: false, error: "That attempt was not found." };
  // Staff cannot retake their own test (start_new_attempt refuses it too).
  if (prev.candidate_id === me.id) return { ok: false, error: "You cannot open a new attempt for yourself." };
  if (!isFinishedStatus(prev.status as string)) {
    return { ok: false, error: "This attempt is not finished yet. Send it again instead of opening a new one." };
  }
  const test = prev.assessments as unknown as { title: string; status: string } | null;
  if (!test || test.status !== "published") return { ok: false, error: "Only a published test can be sent." };
  const person = prev.candidate as unknown as { full_name: string | null; email: string | null } | null;
  const who = person?.full_name || "This person";

  const result = await assignAssessment(supabase, {
    candidateId: prev.candidate_id as string,
    assessmentId: prev.assessment_id as string,
    dueAt: deadline.iso,
    title: test.title,
    newAttempt: true,
    setPasswordIfNeverSignedIn: true,
  });

  // The database already audits the new attempt; this adds what was delivered.
  await logAudit({
    module: "assessments",
    action: "new_attempt_sent",
    targetType: "candidate_assessment",
    targetId: result.attemptId ?? previousAttemptId,
    targetUserId: prev.candidate_id as string,
    result: result.outcome === "new_attempt" ? "success" : "error",
    details: {
      previous_attempt_id: previousAttemptId,
      outcome: result.outcome,
      attempt_no: result.attemptNo,
      notice: result.notice,
      email: result.email,
      email_error: result.emailError,
      set_password: result.setPassword,
      error: result.error,
    },
  });

  revalidatePath("/staff/reports/candidates");
  revalidatePath(`/staff/reports/candidates/${previousAttemptId}`);
  revalidatePath("/staff/people");

  const said = describeAssignResult(result, who);
  if (result.outcome === "failed") return { ok: false, error: said.message };
  return { ok: true, tone: said.tone, message: said.message, attemptId: result.attemptId };
}

/** Form version for server-rendered pages; goes back with the result in the URL. */
export async function startNewAttemptForm(formData: FormData) {
  const previousId = String(formData.get("attempt_id") || "");
  const dueDate = String(formData.get("due_date") || "");
  const returnTo = String(formData.get("return_to") || "");
  const res = await startNewAttempt(previousId, dueDate);

  // Only known pages; never an open redirect.
  const base = returnTo === "people" ? "/staff/people" : `/staff/reports/candidates/${encodeURIComponent(previousId)}`;
  if (!res.ok) redirect(`${base}?error=${encodeURIComponent(res.error)}`);
  if (returnTo === "people") {
    const kind = res.tone === "good" ? "added" : res.tone === "warning" ? "warning" : "error";
    redirect(`${base}?${kind}=${encodeURIComponent(res.message)}`);
  }
  // On the report: open the new attempt.
  const target = res.attemptId ? `/staff/reports/candidates/${encodeURIComponent(res.attemptId)}` : base;
  const kind = res.tone === "good" ? "added" : res.tone === "warning" ? "warning" : "error";
  redirect(`${target}?${kind}=${encodeURIComponent(res.message)}`);
}
