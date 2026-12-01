import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendSetPasswordEmail } from "@/lib/supabase/mailer";
import { assignmentEmail, assignmentNotice, emailConfigured, pickLang, sendEmail } from "@/lib/email";
import { emptyAssignResult, planAssignment, type AssignResult, type AttemptRow } from "@/lib/attempts";

/**
 * One way to invite or assign, used by People, the builder, the approvals
 * screen and the API, so the same rules (and the same messages) apply
 * everywhere:
 *  - a new person gets an account and an email with a link to set a password;
 *  - a person who already has an account is named, never silently skipped;
 *  - sending a test reports what really happened (see assignAssessment).
 */

export type ProvisionResult =
  | { ok: true; id: string; created: boolean }
  | { ok: false; error: string };

export async function provisionAccount(
  supabase: SupabaseClient,
  input: { email: string; fullName: string; role: string; department?: string | null }
): Promise<ProvisionResult> {
  const { data, error } = await supabase.rpc("admin_provision_user", {
    p_email: input.email,
    p_full_name: input.fullName,
    p_role: input.role,
    p_department: input.department ?? null,
  });
  if (error) return { ok: false, error: error.message };
  const row = (data as { profile_id: string; created: boolean }[] | null)?.[0];
  if (!row?.profile_id) return { ok: false, error: "The account could not be created." };
  return { ok: true, id: row.profile_id, created: row.created };
}

export type { AssignOutcome, AssignResult } from "@/lib/attempts";

type AssignInput = {
  candidateId: string;
  assessmentId: string;
  dueAt?: string | null;
  title?: string;
  /** Open a new attempt when the latest one is finished (an explicit staff choice). */
  newAttempt?: boolean;
  /** Also email a set-password link when the person has never signed in. */
  setPasswordIfNeverSignedIn?: boolean;
};

/**
 * Sends a test to a person and reports exactly what happened (Batch 34, U7):
 *  - assigned:         first attempt created;
 *  - resent:           an open attempt existed; it was sent again (and its
 *                      deadline moved when a new one was given);
 *  - already_finished: a finished attempt exists; nothing was changed;
 *  - new_attempt:      a new attempt was opened (only when asked for);
 *  - failed:           nothing was sent.
 * For the first three that send, the in-app notice, the assignment email and
 * (optionally) the set-password link are each checked and reported.
 */
export async function assignAssessment(supabase: SupabaseClient, input: AssignInput): Promise<AssignResult> {
  let result: AssignResult | null = null;

  // Two passes at most: if a second send races this one, the insert hits the
  // unique rule and the second pass sees the row the other one created.
  for (let pass = 0; pass < 2 && !result; pass++) {
    const { data: rows, error: readError } = await supabase
      .from("candidate_assessments")
      .select("id, status, invited_at")
      .eq("assessment_id", input.assessmentId)
      .eq("candidate_id", input.candidateId)
      .order("invited_at", { ascending: false });
    if (readError) return emptyAssignResult("failed", { error: readError.message });

    const plan = planAssignment((rows || []) as AttemptRow[], !!input.newAttempt);

    if (plan.action === "finished") {
      return emptyAssignResult("already_finished", { attemptId: plan.attemptId, status: plan.status });
    }

    if (plan.action === "resend") {
      let dueUpdated = false;
      if (input.dueAt) {
        const { error } = await supabase
          .from("candidate_assessments")
          .update({ due_at: input.dueAt, reminder_sent_at: null })
          .eq("id", plan.attemptId)
          .in("status", ["invited", "in_progress"]);
        if (error) return emptyAssignResult("failed", { attemptId: plan.attemptId, status: plan.status, error: `The new deadline couldn't be saved: ${error.message}` });
        dueUpdated = true;
      }
      result = emptyAssignResult("resent", { attemptId: plan.attemptId, status: plan.status, dueUpdated });
      break;
    }

    if (plan.action === "new_attempt") {
      const { data, error } = await supabase.rpc("start_new_attempt", {
        p_assessment_id: input.assessmentId,
        p_candidate_id: input.candidateId,
        p_due_at: input.dueAt ?? null,
      });
      if (error) return emptyAssignResult("failed", { error: error.message });
      const row = (data as { new_id: string; new_attempt_no: number }[] | null)?.[0];
      if (!row?.new_id) return emptyAssignResult("failed", { error: "The new attempt could not be opened." });
      result = emptyAssignResult("new_attempt", { attemptId: row.new_id, attemptNo: row.new_attempt_no, status: "invited", dueUpdated: !!input.dueAt });
      break;
    }

    const { data: inserted, error } = await supabase
      .from("candidate_assessments")
      .insert({ assessment_id: input.assessmentId, candidate_id: input.candidateId, status: "invited", due_at: input.dueAt ?? null })
      .select("id")
      .maybeSingle();
    if (error) {
      // Only a real unique-rule clash means someone else just sent it: look again.
      if (error.code === "23505" && pass === 0) continue;
      return emptyAssignResult("failed", { error: error.message });
    }
    result = emptyAssignResult("assigned", { attemptId: (inserted?.id as string | undefined) ?? null, attemptNo: 1, status: "invited", dueUpdated: !!input.dueAt });
  }
  if (!result) return emptyAssignResult("failed", { error: "The test could not be sent. Try again." });

  await deliver(supabase, input, result);
  return result;
}

/** In-app notice, assignment email and set-password link, each checked. */
async function deliver(supabase: SupabaseClient, input: AssignInput, result: AssignResult): Promise<void> {
  const again = result.outcome === "resent";
  const { data: test } = await supabase.from("assessments").select("title, content_language").eq("id", input.assessmentId).maybeSingle();
  const lang = pickLang((test as { content_language?: string | null } | null)?.content_language);
  const title = input.title || (test?.title as string | undefined) || "an assessment";

  const notice = assignmentNotice({ lang, title, again });
  const { error: noticeError } = await supabase.rpc("notify_user", {
    p_user_id: input.candidateId,
    p_title: notice.title,
    p_body: notice.body,
    p_link: "/candidate/assessments",
  });
  result.notice = noticeError ? "failed" : "sent";
  result.noticeError = noticeError?.message ?? null;

  const wantEmail = emailConfigured();
  const wantSetPassword = !!input.setPasswordIfNeverSignedIn;
  if (!wantEmail) result.email = "not_configured";
  if (!wantEmail && !wantSetPassword) return;

  const { data: person } = await supabase
    .from("profiles")
    .select("email, full_name, role, last_login_at")
    .eq("id", input.candidateId)
    .maybeSingle();
  const email = (person?.email as string | undefined) || "";

  if (wantEmail) {
    if (!email) {
      result.email = "no_address";
    } else {
      // A re-send repeats the current deadline, new or not.
      let dueIso = input.dueAt ?? null;
      if (!dueIso && result.attemptId) {
        const { data: row } = await supabase.from("candidate_assessments").select("due_at").eq("id", result.attemptId).maybeSingle();
        dueIso = (row?.due_at as string | null | undefined) ?? null;
      }
      const mail = assignmentEmail({
        lang,
        name: (person?.full_name as string) || email,
        title,
        due: dueIso ? new Date(dueIso).toLocaleDateString("en-GB") : null,
      });
      const mailError = await sendEmail({ to: email, ...mail });
      if (mailError) {
        console.error(`Assignment email for attempt ${result.attemptId ?? "?"} failed: ${mailError}`);
        result.email = "failed";
        result.emailError = mailError;
      } else {
        result.email = "sent";
      }
    }
  }

  // Someone who has never signed in cannot open the test without a password.
  if (wantSetPassword && email && person?.role === "candidate" && !person?.last_login_at) {
    const inviteError = await sendInvite(email);
    result.setPassword = inviteError ? "failed" : "sent";
    result.setPasswordError = inviteError;
  }
}

/** Sends the set-password email. Returns null on success or a plain message. */
export async function sendInvite(email: string): Promise<string | null> {
  const raw = await sendSetPasswordEmail(email);
  return raw ? friendlyInviteError(raw) : null;
}

export function friendlyInviteError(raw: string): string {
  const cooldown = raw.match(/after (\d+) seconds?/i);
  if (cooldown) return `A link was sent a moment ago. Wait ${cooldown[1]} seconds to send another, or use "Copy invite link".`;
  if (/rate limit/i.test(raw)) return `The email limit was reached. Use "Copy invite link" instead of waiting.`;
  return raw;
}
