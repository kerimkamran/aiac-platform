// Releasing a result to the candidate (Batch 33, UAT U6).
//
// One gate for the candidate's full report: the result page shows the
// "Download PDF" button exactly when /report/[id]/pdf will serve the
// candidate copy, so the button can never lead to an error.
//
// Pure logic only (no server imports), so it can be unit-tested.

export type ResultGateRow = { status: string | null; feedback_released_at: string | null };

/** The candidate's full report is ready: a decision is recorded AND HR has released it. */
export function candidateReportReady(row: ResultGateRow | null | undefined): boolean {
  return !!row && row.status === "reviewed" && !!row.feedback_released_at;
}

/** Who may release a result. Mirrors public.is_admin_role() in the database. */
export const RELEASE_ROLES = ["hr_admin", "org_admin", "system_admin"] as const;

export function canReleaseResult(role: string | null | undefined): boolean {
  return !!role && (RELEASE_ROLES as readonly string[]).includes(role);
}

/**
 * What really happened to the "Your result is ready" email.
 * - sent: the mail server accepted it
 * - in_app_only: SMTP is not set up, so only the in-app notice went out
 * - email_failed: SMTP is set up but sending failed (or there was no address)
 */
export type ReleaseOutcome = "sent" | "in_app_only" | "email_failed";

export function releaseOutcome(p: { emailConfigured: boolean; emailError: string | null }): ReleaseOutcome {
  if (!p.emailConfigured) return "in_app_only";
  return p.emailError ? "email_failed" : "sent";
}

export function isReleaseOutcome(v: string | null | undefined): v is ReleaseOutcome {
  return v === "sent" || v === "in_app_only" || v === "email_failed";
}

export type ReleaseWords = {
  releasedSent: string;
  releasedInAppOnly: string;
  releasedEmailFailed: string; // contains {error}
  releasedNoticeFailed: string; // contains {error}
};

/** The message shown to the admin. Never says "sent" unless it was. */
export function releaseOutcomeMessage(
  outcome: ReleaseOutcome,
  words: ReleaseWords,
  emailError?: string | null,
  noticeError?: string | null
): string {
  const main =
    outcome === "sent"
      ? words.releasedSent
      : outcome === "in_app_only"
        ? words.releasedInAppOnly
        : words.releasedEmailFailed.replace("{error}", emailError || "unknown error");
  return noticeError ? `${main} ${words.releasedNoticeFailed.replace("{error}", noticeError)}` : main;
}

/**
 * A short, address-free reason for a failed email, safe to put in a URL
 * (Batch 34). The full text goes to the server log and the audit log.
 */
export type MailErrorCode = "no_address" | "connection" | "auth" | "rejected" | "other";

export function mailErrorCode(raw: string | null | undefined): MailErrorCode {
  const s = String(raw || "");
  if (/no email address/i.test(s)) return "no_address";
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|timed? ?out|connect/i.test(s)) return "connection";
  if (/\b535\b|\b534\b|auth|credentials|login/i.test(s)) return "auth";
  if (/\b55[0-4]\b|reject|recipient|mailbox|relay/i.test(s)) return "rejected";
  return "other";
}

export function isMailErrorCode(v: string | null | undefined): v is MailErrorCode {
  return v === "no_address" || v === "connection" || v === "auth" || v === "rejected" || v === "other";
}
