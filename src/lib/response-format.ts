// Answer formats for multiple-choice items (Batch 38).
//
// A multiple-choice question (question_type 'mcq') has one of three formats,
// stored in questions.response_format (migration 0033; null or missing means
// 'single', so every older test behaves exactly as before):
//
//   single      pick the one most effective option (unchanged).
//   rate_all    rate how effective EVERY option is, 1 (very ineffective) to
//               5 (very effective).
//   best_worst  pick the most effective AND the least effective option.
//
// All three use the same graded answer key (src/lib/answer-key.ts): a score
// 0-100 on every option, exactly one worth 100. The extra keys are derived
// from it, so there is one key to write and review:
//   * rate_all: each option's key rating is keyRating(score), the 0-100 score
//     placed on the 1-5 scale.
//   * best_worst: the best is the option worth 100; the worst is the option
//     with the lowest score, which must be unique.
//
// The candidate's answer travels as one string (draft, submit and
// candidate_responses.selected_option keep their shape):
//   single      "B"
//   rate_all    "A=4,B=2,C=5,D=1"
//   best_worst  "best=B,worst=D"
//
// Pure logic only. publish_assessment() in 0033 mirrors formatKeyProblem.
// Nothing here is sent to a candidate except the format name itself.

import { gradeMcq, optionScore, isValidOptionScore, FULL_CREDIT } from "@/lib/answer-key";

export const RESPONSE_FORMATS = ["single", "rate_all", "best_worst"] as const;
export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];

export function isResponseFormat(v: unknown): v is ResponseFormat {
  return typeof v === "string" && (RESPONSE_FORMATS as readonly string[]).includes(v);
}

/** The stored format of a question: anything missing or unknown is 'single'. */
export function responseFormatOf(v: unknown): ResponseFormat {
  return isResponseFormat(v) ? v : "single";
}

// Staff-facing names (builder, preview, reports).
export const RESPONSE_FORMAT_LABELS: Record<ResponseFormat, string> = {
  single: "Pick the best",
  rate_all: "Rate every option",
  best_worst: "Best and worst",
};

export const RESPONSE_FORMAT_HELP: Record<ResponseFormat, string> = {
  single: "The candidate picks the one most effective option.",
  rate_all: "The candidate rates every option from 1 (very ineffective) to 5 (very effective). Each rating is compared with the option's score on the same scale.",
  best_worst: "The candidate picks the most effective and the least effective option. The least effective is the option with the lowest score, so that score must be unique.",
};

// The rating scale for rate_all.
export const RATING_MIN = 1;
export const RATING_MAX = 5;
export const RATING_VALUES = [1, 2, 3, 4, 5] as const;

// Options needed before a rate_all or best_worst item makes sense.
export const MIN_OPTIONS_MULTI = 3;

/** An option's 0-100 score placed on the 1-5 rating scale (100 = 5, 0 = 1). */
export function keyRating(score: number): number {
  const s = Math.max(0, Math.min(FULL_CREDIT, score));
  return RATING_MIN + Math.round(s / 25);
}

// Credit for one rating by its distance from the key rating: exact 100,
// one step off 60, two steps 20, further 0. A flat "3 for everything" answer
// earns about 40, a careful answer one step off everywhere 60.
export const RATING_CREDIT_BY_DISTANCE = [100, 60, 20] as const;

export function ratingCredit(rating: number, key: number): number {
  const d = Math.abs(rating - key);
  return RATING_CREDIT_BY_DISTANCE[d] ?? 0;
}

const KEY_RE = /^[A-Z]$/;

function isRating(n: number): boolean {
  return Number.isInteger(n) && n >= RATING_MIN && n <= RATING_MAX;
}

export type Ratings = Record<string, number>;

/** Reads "A=4,B=2". Anything malformed is skipped, never guessed. */
export function parseRatings(raw: string | null | undefined): Ratings {
  const out: Ratings = {};
  for (const part of String(raw ?? "").split(",")) {
    const [k, v] = part.split("=").map((x) => (x ?? "").trim());
    const key = (k ?? "").toUpperCase();
    const n = Number(v);
    if (KEY_RE.test(key) && v !== "" && isRating(n)) out[key] = n;
  }
  return out;
}

/** "A=4,B=2" in letter order; "" when nothing is rated. */
export function encodeRatings(r: Ratings): string {
  return Object.keys(r)
    .filter((k) => KEY_RE.test(k) && isRating(r[k]))
    .sort()
    .map((k) => `${k}=${r[k]}`)
    .join(",");
}

export type BestWorst = { best: string | null; worst: string | null };

/** Reads "best=B,worst=D". */
export function parseBestWorst(raw: string | null | undefined): BestWorst {
  const out: BestWorst = { best: null, worst: null };
  for (const part of String(raw ?? "").split(",")) {
    const [k, v] = part.split("=").map((x) => (x ?? "").trim());
    const key = (v ?? "").toUpperCase();
    if (!KEY_RE.test(key)) continue;
    if (k === "best") out.best = key;
    if (k === "worst") out.worst = key;
  }
  return out;
}

/** "best=B,worst=D"; a missing half is left out; "" when both are missing. */
export function encodeBestWorst(bw: BestWorst): string {
  const parts: string[] = [];
  if (bw.best && KEY_RE.test(bw.best)) parts.push(`best=${bw.best}`);
  if (bw.worst && KEY_RE.test(bw.worst)) parts.push(`worst=${bw.worst}`);
  return parts.join(",");
}

/**
 * Picking an option as best in best_worst clears it as worst and the other
 * way round, so the two picks are always different options.
 */
export function pickBestWorst(raw: string | null | undefined, role: "best" | "worst", key: string): string {
  const bw = parseBestWorst(raw);
  const other = role === "best" ? "worst" : "best";
  const next: BestWorst = { ...bw, [role]: key };
  if (next[other] === key) next[other] = null;
  return encodeBestWorst(next);
}

/** Sets one rating in a rate_all answer. */
export function setRating(raw: string | null | undefined, key: string, rating: number): string {
  return encodeRatings({ ...parseRatings(raw), [key]: rating });
}

/**
 * True when a multiple-choice answer is complete for its format: an option
 * picked (single), every option rated (rate_all), or a best and a different
 * worst picked (best_worst). Only options the question has count.
 */
export function isMcqAnswerComplete(format: ResponseFormat, optionKeys: string[], raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (format === "single") return value.length > 0;
  if (format === "rate_all") {
    const r = parseRatings(value);
    return optionKeys.length > 0 && optionKeys.every((k) => r[k] !== undefined);
  }
  const bw = parseBestWorst(value);
  return !!bw.best && !!bw.worst && bw.best !== bw.worst && optionKeys.includes(bw.best) && optionKeys.includes(bw.worst);
}

type ScoredOption = { key: string; text?: string | null; correct?: unknown; score?: unknown };

/** The least effective option: the one with the lowest score, when that score is unique. */
export function worstOption<T extends ScoredOption>(options: T[] | null | undefined): T | null {
  const list = (options || []).filter((o) => typeof o.text !== "string" || o.text.trim());
  if (list.length < 2) return null;
  const scores = list.map((o) => optionScore(o));
  const min = Math.min(...scores);
  const at = scores.filter((s) => s === min).length;
  return at === 1 ? list[scores.indexOf(min)] : null;
}

/**
 * The extra publish rule for a format, on top of answerKeyProblem: a
 * rate_all or best_worst item needs at least three options, each with its own
 * score (a legacy key without scores has nothing to rate against), and a
 * best_worst item needs one option scored lower than every other. Null when
 * sound. Mirrors publish_assessment() in 0033.
 */
export function formatKeyProblem(format: ResponseFormat, options: { text?: string | null; correct?: unknown; score?: unknown }[] | null | undefined): string | null {
  if (format === "single") return null;
  const opts = (options || []).filter((o) => typeof o.text === "string" && o.text.trim());
  if (opts.length < MIN_OPTIONS_MULTI) return `needs at least ${MIN_OPTIONS_MULTI} options`;
  if (opts.some((o) => !isValidOptionScore(o.score))) return "every option needs its own score from 0 to 100";
  if (format === "best_worst") {
    const scores = opts.map((o) => o.score as number);
    const min = Math.min(...scores);
    if (scores.filter((s) => s === min).length !== 1) return "needs one option scored lower than all the others (the least effective)";
  }
  return null;
}

/**
 * Grades one multiple-choice answer for its format, 0-100 (whole number).
 *   single      the chosen option's score (unchanged from Batch 36).
 *   rate_all    the mean credit over every option; an unrated option earns 0.
 *   best_worst  half from the best pick (that option's score) and half from
 *               the worst pick (100 for the true worst, scaled down to 0 for
 *               the best option). A missing pick earns 0 for its half.
 */
export function gradeResponse(
  format: ResponseFormat,
  options: { key: string; correct?: unknown; score?: unknown }[] | null | undefined,
  raw: string | null | undefined
): number {
  const list = options || [];
  if (format === "single") return gradeMcq(list, raw ? String(raw) : null);
  if (list.length === 0) return 0;

  if (format === "rate_all") {
    const ratings = parseRatings(raw);
    const total = list.reduce((n, o) => {
      const r = ratings[o.key];
      return n + (r === undefined ? 0 : ratingCredit(r, keyRating(optionScore(o))));
    }, 0);
    return Math.round(total / list.length);
  }

  const bw = parseBestWorst(raw);
  const byKey = new Map(list.map((o) => [o.key, o]));
  const best = bw.best ? byKey.get(bw.best) : undefined;
  const worst = bw.worst && bw.worst !== bw.best ? byKey.get(bw.worst) : undefined;
  const bestCredit = best ? optionScore(best) : 0;
  let worstCredit = 0;
  if (worst) {
    const min = Math.min(...list.map((o) => optionScore(o)));
    const span = FULL_CREDIT - min;
    worstCredit = span > 0 ? Math.max(0, Math.min(100, ((FULL_CREDIT - optionScore(worst)) / span) * 100)) : 0;
  }
  return Math.round((bestCredit + worstCredit) / 2);
}

/**
 * The stored rationale for a rate_all or best_worst answer. Like
 * mcqRationale, it never names the key or what any option is worth.
 */
export function formatRationale(format: ResponseFormat, optionKeys: string[], raw: string | null | undefined, score: number): string {
  if (format === "rate_all") {
    const rated = optionKeys.filter((k) => parseRatings(raw)[k] !== undefined).length;
    if (rated === 0) return "No options rated; scored against the answer key.";
    return `Rated ${rated} of ${optionKeys.length} options; ${score >= 100 ? "every rating matches the answer key" : "scored against the answer key"}.`;
  }
  if (format === "best_worst") {
    const bw = parseBestWorst(raw);
    if (!bw.best && !bw.worst) return "No options picked; scored against the answer key.";
    return `Picked ${bw.best ?? "none"} as most effective and ${bw.worst ?? "none"} as least effective; scored against the answer key.`;
  }
  return "";
}

export type ResponseLine = { key: string; text: string; picked: string; keyed: string; match: boolean };

/**
 * Staff view of a rate_all or best_worst answer, one line per option: what
 * the candidate gave and what the key says. Staff pages and the staff PDF
 * only; never the candidate's copy.
 */
export function describeResponse(
  format: ResponseFormat,
  options: { key: string; text?: string | null; correct?: unknown; score?: unknown }[] | null | undefined,
  raw: string | null | undefined
): ResponseLine[] {
  const list = options || [];
  if (format === "rate_all") {
    const ratings = parseRatings(raw);
    return list.map((o) => {
      const key = keyRating(optionScore(o));
      const r = ratings[o.key];
      return { key: o.key, text: String(o.text ?? ""), picked: r === undefined ? "–" : String(r), keyed: String(key), match: r === key };
    });
  }
  if (format === "best_worst") {
    const bw = parseBestWorst(raw);
    const bestKey = list.find((o) => optionScore(o) === FULL_CREDIT)?.key ?? null;
    const worstKey = worstOption(list)?.key ?? null;
    return list.map((o) => {
      const picked = bw.best === o.key ? "best" : bw.worst === o.key ? "worst" : "";
      const keyed = o.key === bestKey ? "best" : o.key === worstKey ? "worst" : "";
      return { key: o.key, text: String(o.text ?? ""), picked, keyed, match: keyed !== "" && picked === keyed };
    });
  }
  return [];
}

/**
 * Prepares question rows for one bulk insert. When every row is 'single' the
 * response_format key is left out, so copying or generating an ordinary test
 * works the same before and after migration 0033. Otherwise every row carries
 * an explicit format (a bulk insert fills a missing key with null).
 */
export function withFormatColumn<T extends { response_format?: unknown }>(rows: T[]): (Omit<T, "response_format"> & { response_format?: ResponseFormat })[] {
  const anyMulti = rows.some((r) => responseFormatOf(r.response_format) !== "single");
  return rows.map((r) => {
    const rest = { ...r } as Omit<T, "response_format"> & { response_format?: unknown };
    delete rest.response_format;
    return anyMulti ? { ...rest, response_format: responseFormatOf(r.response_format) } : (rest as Omit<T, "response_format">);
  });
}
