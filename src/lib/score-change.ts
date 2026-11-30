// Who may change the score of one answer, and how (Batch 32, UAT U4).
//
// Owner decision (30 Nov 2026): an auto-scored answer (multiple choice,
// marked against the answer key) cannot be changed by a recruiter or a hiring
// manager. HR admins, org admins and Super Admins may change it, always with
// a written reason. Open answers stay editable by any staff member, also with
// a reason. Every change is written to the audit log by the server action.
//
// Pure logic only, so the server action and the page share one rule and the
// tests can check it without a database.

export const SCORE_ADMIN_ROLES = ["hr_admin", "org_admin", "system_admin"] as const;
export const STAFF_REVIEW_ROLES = ["recruiter", "hiring_manager", ...SCORE_ADMIN_ROLES] as const;

/** Question types marked by the answer key, not by a person or the AI. */
export const AUTO_SCORED_TYPES = ["mcq"] as const;

/** Shortest reason accepted for a score change. */
export const MIN_REASON_LENGTH = 10;
export const MAX_REASON_LENGTH = 500;

export function isScoreAdmin(role: string | null | undefined): boolean {
  return !!role && (SCORE_ADMIN_ROLES as readonly string[]).includes(role);
}

export function isAutoScored(questionType: string | null | undefined): boolean {
  return !!questionType && (AUTO_SCORED_TYPES as readonly string[]).includes(questionType);
}

/** May this role change the score of an answer of this question type? */
export function canChangeScore(role: string | null | undefined, questionType: string | null | undefined): boolean {
  if (!role || !(STAFF_REVIEW_ROLES as readonly string[]).includes(role)) return false;
  if (isAutoScored(questionType)) return isScoreAdmin(role);
  return true;
}

export type ScoreChangeCheck = { ok: true; score: number; note: string } | { ok: false; error: string };

/** Checks one requested change: role, type, score range and the reason. */
export function checkScoreChange(input: {
  role: string | null | undefined;
  questionType: string | null | undefined;
  score: unknown;
  note: unknown;
}): ScoreChangeCheck {
  if (!canChangeScore(input.role, input.questionType)) {
    return {
      ok: false,
      error: isAutoScored(input.questionType)
        ? "Multiple-choice scores are set by the answer key. Only an HR admin can change one."
        : "You can't change this score.",
    };
  }
  const raw = typeof input.score === "string" ? input.score.trim() : input.score;
  const n = raw === "" || raw === null || raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, error: "The score must be a number from 0 to 100." };
  const note = String(input.note ?? "").trim();
  if (note.length < MIN_REASON_LENGTH) {
    return { ok: false, error: `Write the reason for the change (at least ${MIN_REASON_LENGTH} characters).` };
  }
  if (note.length > MAX_REASON_LENGTH) return { ok: false, error: `Keep the reason under ${MAX_REASON_LENGTH} characters.` };
  return { ok: true, score: Math.round(n), note };
}

/**
 * The stored rationale for a multiple-choice answer. Neutral on purpose: it
 * never names the correct option, because the candidate's own rows must not
 * reveal the answer key (retakes, item bank, parallel versions).
 */
export function mcqRationale(selected: string | null, scoreOrCorrect: number | boolean): string {
  if (selected === null || selected === "") return "No option selected; scored against the answer key.";
  // Graded keys (Batch 36): partial credit is named as such, but never which
  // option is the best one or what any other option is worth.
  const score = typeof scoreOrCorrect === "boolean" ? (scoreOrCorrect ? 100 : 0) : scoreOrCorrect;
  if (score >= 100) return `Selected option ${selected}; matches the answer key.`;
  if (score > 0) return `Selected option ${selected}; partial credit from the answer key.`;
  return `Selected option ${selected}; scored against the answer key.`;
}
