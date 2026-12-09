// Time limit from the content (Batch 40).
//
// The old rule gave every multiple-choice item 4 minutes (5 for rate every
// option) and every open item 8, which left candidates about 30 minutes
// spare. The suggestion now follows what the candidate actually has to do:
//
//   reading   the scenario and every option at about 200 words a minute;
//   thinking  per answer format: pick the best 45 s, best and worst 75 s,
//             rate every option 105 s; an open written answer 5 minutes,
//             7 minutes at manager level and above.
//
// The total is rounded UP to the next 5 minutes. It is a suggestion: the
// reviewer sees it as "Suggested time" next to the time limit and can change
// the limit. A limit a person set by hand is never overwritten
// (assessments.time_limit_manual, migration 0035). Pure logic only.

import { responseFormatOf, type ResponseFormat } from "@/lib/response-format";
import type { LevelKey } from "@/lib/levels";

export const READING_WORDS_PER_MINUTE = 200;

export const THINKING_SECONDS: Record<ResponseFormat, number> = {
  single: 45,
  best_worst: 75,
  rate_all: 105,
};

export const OPEN_ANSWER_SECONDS = 5 * 60;
export const OPEN_ANSWER_SECONDS_SENIOR = 7 * 60;
// Open answers take longer from manager level up.
export const SENIOR_OPEN_LEVELS: readonly LevelKey[] = ["manager", "director", "c_level"];

export const ROUND_TO_MINUTES = 5;
export const MIN_SUGGESTED_MINUTES = 5;
// The builder accepts 1-480 minutes.
export const MAX_SUGGESTED_MINUTES = 480;

export type TimedQuestion = {
  type: string;
  prompt?: string | null;
  options?: { text?: string | null }[] | null;
  format?: unknown;
};

export function wordCount(text: string | null | undefined): number {
  const t = String(text ?? "").trim();
  return t ? t.split(/\s+/).length : 0;
}

function readingSeconds(q: TimedQuestion): number {
  const words = wordCount(q.prompt) + (q.type === "mcq" ? (q.options || []).reduce((n, o) => n + wordCount(o?.text), 0) : 0);
  return (words * 60) / READING_WORDS_PER_MINUTE;
}

/** Seconds one question needs: reading plus thinking for its format. */
export function itemSeconds(q: TimedQuestion, level: LevelKey | null | undefined): number {
  const thinking =
    q.type === "mcq"
      ? THINKING_SECONDS[responseFormatOf(q.format)]
      : level && SENIOR_OPEN_LEVELS.includes(level)
        ? OPEN_ANSWER_SECONDS_SENIOR
        : OPEN_ANSWER_SECONDS;
  return readingSeconds(q) + thinking;
}

/** The suggested time limit in whole minutes, rounded up to the next 5 (5-480). */
export function suggestedTimeMinutes(questions: TimedQuestion[], level: LevelKey | null | undefined): number {
  const seconds = questions.reduce((n, q) => n + itemSeconds(q, level), 0);
  const minutes = Math.ceil(seconds / 60 / ROUND_TO_MINUTES - 1e-9) * ROUND_TO_MINUTES;
  return Math.min(MAX_SUGGESTED_MINUTES, Math.max(MIN_SUGGESTED_MINUTES, minutes));
}

/** A stored question row (questions table) as a TimedQuestion. */
export function timedQuestionFromRow(row: {
  question_type?: string | null;
  prompt?: string | null;
  options?: unknown;
  response_format?: unknown;
}): TimedQuestion {
  return {
    type: row.question_type === "mcq" ? "mcq" : "text",
    prompt: row.prompt ?? "",
    options: Array.isArray(row.options) ? (row.options as { text?: string | null }[]) : null,
    format: row.response_format,
  };
}

/**
 * Whether the stored limit should follow the content. Only a draft whose
 * limit was not set by hand follows it; a missing flag (database before
 * 0035) counts as set by hand, so nothing is overwritten.
 */
export function followsSuggestion(a: { status?: string | null; time_limit_manual?: unknown }): boolean {
  return a.status === "draft" && a.time_limit_manual === false;
}

/**
 * The manual flag after a reviewer saves a time limit: unchanged when the
 * limit did not change; otherwise set by hand unless they typed the
 * suggestion itself (then it keeps following the content).
 */
export function manualAfterSave(previousLimit: number, newLimit: number, suggestion: number, previousManual: boolean): boolean {
  if (previousLimit === newLimit) return previousManual;
  return newLimit !== suggestion;
}

// Follow-up questions (Batch 47): each open answer may get one follow-up,
// which takes about three more minutes to read and answer.
export const FOLLOW_UP_SECONDS = 3 * 60;

export function withFollowUpTime(minutes: number, openQuestions: number): number {
  if (openQuestions <= 0) return minutes;
  const added = Math.ceil((openQuestions * FOLLOW_UP_SECONDS) / 60 / ROUND_TO_MINUTES) * ROUND_TO_MINUTES;
  return Math.min(MAX_SUGGESTED_MINUTES, minutes + added);
}
