// Attempts and "sending the same test again" (Batch 34, UAT U7).
//
// A person can have several attempts at one test (candidate_assessments rows
// numbered by attempt_no). At most one of them is open (invited or
// in_progress). Owner decision, 30 Nov 2026:
//  - open attempt: send it again (new notice and email, new deadline if given);
//  - finished attempt: nothing changes, staff may open a NEW attempt; the old
//    result stays in history.
//
// Pure logic only (no server imports), so it can be unit-tested.

export const OPEN_STATUSES = ["invited", "in_progress"] as const;
export const FINISHED_STATUSES = ["submitted", "scored", "reviewed"] as const;

export function isOpenStatus(status: string | null | undefined): boolean {
  return !!status && (OPEN_STATUSES as readonly string[]).includes(status);
}

export function isFinishedStatus(status: string | null | undefined): boolean {
  return !!status && (FINISHED_STATUSES as readonly string[]).includes(status);
}

export type AttemptRow = { id: string; status: string; attempt_no?: number | null; invited_at?: string | null };

/** The attempt number, with rows from before migration 0029 counting as 1. */
export function attemptNumber(row: { attempt_no?: number | null } | null | undefined): number {
  const n = Number(row?.attempt_no);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** The number the next attempt gets: one more than the highest so far. */
export function nextAttemptNo(rows: { attempt_no?: number | null }[]): number {
  return rows.reduce((max, r) => Math.max(max, attemptNumber(r)), 0) + 1;
}

/** Newest attempt first (by number, then by invitation date). */
export function sortAttempts<T extends AttemptRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const d = attemptNumber(b) - attemptNumber(a);
    if (d !== 0) return d;
    return new Date(b.invited_at || 0).getTime() - new Date(a.invited_at || 0).getTime();
  });
}

/** The open attempt of a (test, person) pair, if there is one. */
export function openAttempt<T extends AttemptRow>(rows: T[]): T | null {
  return sortAttempts(rows).find((r) => isOpenStatus(r.status)) ?? null;
}

export type AssignPlan =
  | { action: "insert" }
  | { action: "resend"; attemptId: string; status: string }
  | { action: "finished"; attemptId: string; status: string }
  | { action: "new_attempt"; previousId: string; previousStatus: string };

/**
 * What sending a test to someone should do, given their existing attempts at
 * it. A new attempt is only ever opened when the caller asks for one
 * explicitly and nothing is open.
 */
export function planAssignment(rows: AttemptRow[], wantNewAttempt: boolean): AssignPlan {
  if (rows.length === 0) return { action: "insert" };
  const open = openAttempt(rows);
  if (open) return { action: "resend", attemptId: open.id, status: open.status };
  const latest = sortAttempts(rows)[0];
  if (wantNewAttempt) return { action: "new_attempt", previousId: latest.id, previousStatus: latest.status };
  return { action: "finished", attemptId: latest.id, status: latest.status };
}

// ---------------------------------------------------------------------------
// What happened, in words staff can trust
// ---------------------------------------------------------------------------

export type AssignOutcome = "assigned" | "resent" | "already_finished" | "new_attempt" | "failed";
/** The assignment email (company mail server). */
export type MailStatus = "sent" | "not_configured" | "no_address" | "failed" | "skipped";
/** The in-app notice, and the set-password link for someone who never signed in. */
export type SendStatus = "sent" | "failed" | "skipped";

export type AssignResult = {
  outcome: AssignOutcome;
  /** The attempt that was created, sent again, or found finished. */
  attemptId: string | null;
  attemptNo: number | null;
  /** Status of that attempt (for already_finished: submitted / scored / reviewed). */
  status: string | null;
  dueUpdated: boolean;
  notice: SendStatus;
  email: MailStatus;
  setPassword: SendStatus;
  /** Why it failed (outcome 'failed'). */
  error: string | null;
  emailError: string | null;
  noticeError: string | null;
  setPasswordError: string | null;
};

export function emptyAssignResult(outcome: AssignOutcome, patch: Partial<AssignResult> = {}): AssignResult {
  return {
    outcome,
    attemptId: null,
    attemptNo: null,
    status: null,
    dueUpdated: false,
    notice: "skipped",
    email: "skipped",
    setPassword: "skipped",
    error: null,
    emailError: null,
    noticeError: null,
    setPasswordError: null,
    ...patch,
  };
}

export type AssignTone = "good" | "warning" | "critical";

/** Mail-server errors can quote the address; result messages may end up in a URL. */
export function redactEmails(text: string | null | undefined): string {
  return String(text || "").replace(/<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?/g, "[address]");
}

const STAFF_STATUS: Record<string, string> = {
  invited: "Invited",
  in_progress: "In progress",
  submitted: "Submitted",
  scored: "To review",
  reviewed: "Reviewed",
};

export function staffStatusLabel(status: string | null | undefined): string {
  return (status && STAFF_STATUS[status]) || "Finished";
}

/**
 * One line per person for the result screens. Green only when an email really
 * went out; amber when nothing was sent (already finished, or email is not set
 * up and only the in-app notice was left); red when something failed.
 */
export function describeAssignResult(
  r: AssignResult,
  who: string,
  opts: { created?: boolean } = {}
): { tone: AssignTone; label: string; message: string; canStartNewAttempt: boolean } {
  if (r.outcome === "failed") {
    return {
      tone: "critical",
      label: "Not sent",
      message: opts.created
        ? `The account for ${who} was created, but the test couldn't be added: ${redactEmails(r.error) || "unknown error"}`
        : `The test couldn't be sent to ${who}: ${redactEmails(r.error) || "unknown error"}`,
      canStartNewAttempt: false,
    };
  }
  if (r.outcome === "already_finished") {
    return {
      tone: "warning",
      label: "Already finished",
      message: `${who} already finished this test (${staffStatusLabel(r.status)}). Nothing was sent. Open the result, or start a new attempt.`,
      canStartNewAttempt: true,
    };
  }

  const what =
    r.outcome === "resent"
      ? `${who} already had this test open, so it was sent again${r.dueUpdated ? " with the new deadline" : ""}.`
      : r.outcome === "new_attempt"
        ? `Attempt ${r.attemptNo ?? 2} opened for ${who}. The earlier result stays in their history.`
        : opts.created
          ? `Account created for ${who} and the test added.`
          : `The test was added to ${who}'s account.`;

  const sent: string[] = [];
  const problems: string[] = [];
  if (r.setPassword === "sent") sent.push(opts.created ? "Invitation email with a link to set a password sent." : "They have never signed in, so a new set-password link was emailed.");
  if (r.setPassword === "failed") problems.push(`The set-password email did not go out: ${redactEmails(r.setPasswordError) || "unknown error"}`);
  if (r.email === "sent") sent.push("Assignment email sent.");
  if (r.email === "failed") problems.push(`The assignment email failed: ${redactEmails(r.emailError) || "unknown error"}`);
  if (r.email === "no_address") problems.push("No email address on file, so no email was sent.");
  if (r.notice === "failed") problems.push(`The in-app notice failed: ${r.noticeError || "unknown error"}`);

  if (problems.length > 0) {
    return {
      tone: "critical",
      label: sent.length > 0 ? "Partly sent" : "Email not sent",
      message: [what, ...sent, ...problems].join(" "),
      canStartNewAttempt: false,
    };
  }
  if (sent.length > 0) {
    return {
      tone: "good",
      label: r.outcome === "resent" ? "Sent again" : "Sent",
      message: [what, ...sent].join(" "),
      canStartNewAttempt: false,
    };
  }
  // Nothing went by email: only the in-app notice.
  const why = r.email === "not_configured" ? "Email is not set up (SMTP), so" : "No email was sent, so";
  return {
    tone: "warning",
    label: "In-app notice only",
    message: `${what} ${why} they only get an in-app notice the next time they sign in.`,
    canStartNewAttempt: false,
  };
}

/**
 * How one person counts in a bulk assign. Only a real failure (the test was
 * not added) is "failed". When the test was added but an email or the in-app
 * notice did not go out, it is "delivery_problem": the assignment stands, so
 * it is reported apart from failures.
 */
export type BulkAssignKind = "failed" | "finished" | "delivery_problem" | "in_app_only" | "resent" | "sent";

export function classifyBulkAssign(r: AssignResult, who: string): { kind: BulkAssignKind; message: string } {
  const said = describeAssignResult(r, who);
  if (r.outcome === "failed") return { kind: "failed", message: said.message };
  if (r.outcome === "already_finished") return { kind: "finished", message: said.message };
  if (said.tone === "critical") return { kind: "delivery_problem", message: said.message };
  if (said.tone === "warning") return { kind: "in_app_only", message: said.message };
  return { kind: r.outcome === "resent" ? "resent" : "sent", message: said.message };
}
