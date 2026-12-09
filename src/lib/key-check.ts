// Expert key check (Batch 42, quality standard section 9). Pure logic.
//
// Experts answer each multiple-choice item blind (the screen hides the key
// until they submit), picking the most and least effective option. The key
// is accepted when enough experts answered the CURRENT wording and their
// picks back it:
//   pending   fewer than MIN_KEY_REVIEWERS reviews of the current wording;
//   accepted  the keyed best option has the most "best" votes, and at least
//             TOP_TWO_SHARE of experts picked either the keyed best or the
//             runner-up (the plan's "top two" rule);
//   rejected  enough reviews, but the rule is not met: rewrite the item.

import { FULL_CREDIT, optionScore } from "@/lib/answer-key";

export const MIN_KEY_REVIEWERS = 3;
export const TOP_TWO_SHARE = 0.8;

export type KeyReview = {
  reviewer_id: string;
  best_index: number;
  worst_index: number | null;
  comment?: string | null;
  question_hash: string;
};

export type KeyCheckStatus = "pending" | "accepted" | "rejected";

export type KeyCheckVerdict = {
  status: KeyCheckStatus;
  // Reviews of the current wording.
  reviewers: number;
  // Reviews of an older wording, no longer counted.
  outdated: number;
  keyBest: number | null;
  runnerUp: number | null;
  // How many experts picked each option as best (index = option).
  bestVotes: number[];
  topTwoShare: number | null;
};

/** A short, stable hash (FNV-1a, 32-bit, hex) of the question's wording. */
export function questionHash(prompt: string, optionTexts: string[]): string {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const text = [norm(prompt), ...optionTexts.map(norm)].join("␞");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Index of the keyed best option and of the runner-up (highest below 100). */
export function keyPositions(options: { correct?: unknown; score?: unknown }[]): { keyBest: number | null; runnerUp: number | null } {
  const scores = options.map((o) => optionScore(o));
  const keyBest = scores.findIndex((s) => s === FULL_CREDIT);
  let runnerUp: number | null = null;
  scores.forEach((s, i) => {
    if (s === FULL_CREDIT) return;
    if (runnerUp === null || s > scores[runnerUp]) runnerUp = i;
  });
  return { keyBest: keyBest >= 0 ? keyBest : null, runnerUp };
}

export function keyCheckVerdict(
  options: { correct?: unknown; score?: unknown }[],
  reviews: KeyReview[],
  currentHash: string
): KeyCheckVerdict {
  const { keyBest, runnerUp } = keyPositions(options);
  const current = reviews.filter((r) => r.question_hash === currentHash && r.best_index >= 0 && r.best_index < options.length);
  const bestVotes = options.map((_, i) => current.filter((r) => r.best_index === i).length);
  const outdated = reviews.length - current.length;
  if (current.length < MIN_KEY_REVIEWERS || keyBest === null) {
    return { status: "pending", reviewers: current.length, outdated, keyBest, runnerUp, bestVotes, topTwoShare: null };
  }
  const topTwo = current.filter((r) => r.best_index === keyBest || r.best_index === runnerUp).length;
  const topTwoShare = topTwo / current.length;
  const keyVotes = bestVotes[keyBest];
  const keyLeads = bestVotes.every((v, i) => i === keyBest || v < keyVotes);
  return {
    status: keyLeads && topTwoShare >= TOP_TWO_SHARE ? "accepted" : "rejected",
    reviewers: current.length,
    outdated,
    keyBest,
    runnerUp,
    bestVotes,
    topTwoShare,
  };
}

export type KeyCheckSummary = { total: number; accepted: number; rejected: number; pending: number };

export function summarizeKeyChecks(verdicts: KeyCheckVerdict[]): KeyCheckSummary {
  return {
    total: verdicts.length,
    accepted: verdicts.filter((v) => v.status === "accepted").length,
    rejected: verdicts.filter((v) => v.status === "rejected").length,
    pending: verdicts.filter((v) => v.status === "pending").length,
  };
}

/**
 * The key check of every multiple-choice item in a test, from the stored
 * questions and all key_reviews rows of the test.
 */
export function keyCheckSummaryFor(
  questions: { id?: string; question_type: string; prompt?: string | null; options: { text: string; correct?: unknown; score?: unknown }[] | null }[],
  reviews: (KeyReview & { question_id: string })[]
): KeyCheckSummary {
  const verdicts = questions
    .filter((q) => q.question_type === "mcq" && (q.options?.length ?? 0) >= 2 && q.id)
    .map((q) => {
      const options = q.options || [];
      return keyCheckVerdict(
        options,
        reviews.filter((r) => r.question_id === q.id),
        questionHash(q.prompt || "", options.map((o) => o.text))
      );
    });
  return summarizeKeyChecks(verdicts);
}

// The Super Admin setting (app_settings key "quality"): when on, a test can
// only be published once every multiple-choice key is accepted.
export function requiresKeyCheck(settings: unknown): boolean {
  return !!settings && typeof settings === "object" && (settings as { require_key_check?: unknown }).require_key_check === true;
}
