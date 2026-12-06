// Answer formats for multiple-choice items (Batch 38).
//
// A multiple-choice question (question_type 'mcq') has one of three formats,
// stored in questions.response_format (migration 0033; null or missing means
// 'single', so every older test behaves exactly as before):
//
//   single      pick the one most effective option (unchanged).
//   rate_all    rate how effective EVERY option is on the 4-point labelled
//               scale: 1 counterproductive, 2 ineffective, 3 partly
//               effective, 4 effective (quality standard section 6).
//   best_worst  pick the most effective AND the least effective option.
//
// All three use the same graded answer key (src/lib/answer-key.ts): a score
// 0-100 on every option, exactly one worth 100. The extra keys are derived
// from it, so there is one key to write and review:
//   * rate_all: each option's key rating is keyRating(score): 0-24 → 1,
//     25-49 → 2, 50-74 → 3, 75-100 → 4. The key must be stretched (one
//     option keyed 4 and one keyed 1).
//   * best_worst: the best is the option worth 100; the worst is the option
//     with the lowest score, which must be unique.
//
// The candidate's answer travels as one string (draft, submit and
// candidate_responses.selected_option keep their shape):
//   single      "B"
//   rate_all    "A=4,B=2,C=3,D=1"
//   best_worst  "best=B,worst=D"
//
// Pure logic only. publish_assessment() in 0033 mirrors formatKeyProblem.
// Nothing here is sent to a candidate except the format name itself.

import { gradeMcq, optionScore, isValidOptionScore, FULL_CREDIT } from "@/lib/answer-key";
import type { LevelKey } from "@/lib/levels";

export const RESPONSE_FORMATS = ["single", "rate_all", "best_worst"] as const;
export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];

export function isResponseFormat(v: unknown): v is ResponseFormat {
  return typeof v === "string" && (RESPONSE_FORMATS as readonly string[]).includes(v);
}

/** The stored format of a question: anything missing or unknown is 'single'. */
export function responseFormatOf(v: unknown): ResponseFormat {
  return isResponseFormat(v) ? v : "single";
}

// Owner decision: best and worst at junior level (entry), rate every option
// at senior levels. New drafts take the level's format unless the reviewer
// overrides it; 'single' stays for older questions and as an explicit choice.
export function defaultFormatFor(level: LevelKey): ResponseFormat {
  return level === "entry" ? "best_worst" : "rate_all";
}

/** The format a draft is generated with: the chosen one, or the level's default. */
export function resolveFormat(chosen: unknown, level: LevelKey): ResponseFormat {
  return isResponseFormat(chosen) ? chosen : defaultFormatFor(level);
}

/**
 * The format a hand-added multiple-choice question starts with in the
 * builder: the format the draft was generated with (stored in its generation
 * run), else the most common format among the draft's multiple-choice
 * questions (a tie goes to the level's default, then the first seen), else the
 * level's default, else "single" when nothing is known.
 */
export function newQuestionFormat(input: { chosen?: unknown; level?: LevelKey | null; existing?: unknown[] }): ResponseFormat {
  if (isResponseFormat(input.chosen)) return input.chosen;
  const counts = new Map<ResponseFormat, number>();
  for (const f of input.existing ?? []) {
    const format = responseFormatOf(f);
    counts.set(format, (counts.get(format) ?? 0) + 1);
  }
  if (counts.size > 0) {
    const top = Math.max(...counts.values());
    const tied = [...counts.keys()].filter((f) => counts.get(f) === top);
    const levelDefault = input.level ? defaultFormatFor(input.level) : null;
    return levelDefault && tied.includes(levelDefault) ? levelDefault : tied[0];
  }
  return input.level ? defaultFormatFor(input.level) : "single";
}

// Staff-facing names (builder, preview, reports).
export const RESPONSE_FORMAT_LABELS: Record<ResponseFormat, string> = {
  single: "Pick the best",
  rate_all: "Rate every option",
  best_worst: "Best and worst",
};

export const RESPONSE_FORMAT_HELP: Record<ResponseFormat, string> = {
  single: "The candidate picks the one most effective option.",
  rate_all:
    "The candidate rates every option: 1 counterproductive, 2 ineffective, 3 partly effective, 4 effective. The key rating comes from each score (0-24 is 1, 25-49 is 2, 50-74 is 3, 75-100 is 4); at least one option must be keyed 4 and one keyed 1. Needs 4 scored options.",
  best_worst:
    "The candidate picks the most effective and the least effective option. The least effective is the option with the lowest score, so that score must be unique. Needs 4 scored options.",
};

// The 4-point rating scale for rate_all (quality standard section 6).
export const RATING_MIN = 1;
export const RATING_MAX = 4;
export const RATING_VALUES = [1, 2, 3, 4] as const;
// Staff-facing scale names; the candidate sees them in their own language.
export const RATING_LABELS: Record<(typeof RATING_VALUES)[number], string> = {
  1: "Counterproductive",
  2: "Ineffective",
  3: "Partly effective",
  4: "Effective",
};

// Options needed before a rate_all or best_worst item is published.
export const MIN_OPTIONS_MULTI = 4;

/** An option's 0-100 score on the 4-point scale: 0-24 → 1, 25-49 → 2, 50-74 → 3, 75-100 → 4. */
export function keyRating(score: number): number {
  if (score >= 75) return 4;
  if (score >= 50) return 3;
  if (score >= 25) return 2;
  return 1;
}

/** Pearson correlation, or null when either side has no spread. */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 2 || ys.length !== n) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

// The largest possible distance on the 4-point scale (also a missing rating).
const MAX_DISTANCE = RATING_MAX - RATING_MIN;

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
 * Sets the best or the worst pick in best_worst. The two picks are always
 * different options: picking the option that already holds the other pick
 * changes nothing (the other pick is never cleared silently). The exam
 * screen also disables that control, so arrow keys skip it.
 */
export function pickBestWorst(raw: string | null | undefined, role: "best" | "worst", key: string): string {
  const bw = parseBestWorst(raw);
  const other = role === "best" ? "worst" : "best";
  if (bw[other] === key) return encodeBestWorst(bw);
  return encodeBestWorst({ ...bw, [role]: key });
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
 * rate_all or best_worst item needs at least four options, each with its own
 * score (a legacy key without scores has nothing to rate against); a
 * best_worst item needs one option scored lower than every other; a rate_all
 * key must be stretched: one option keyed 4 (75+) and one keyed 1 (0-24).
 * Null when sound. Mirrors publish_assessment() in 0033.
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
  if (format === "rate_all") {
    const keys = opts.map((o) => keyRating(o.score as number));
    if (!keys.includes(4) || !keys.includes(1)) return "needs one option scored 75 or more and one scored 24 or less (keyed 4 and 1)";
  }
  return null;
}

/**
 * Grades one multiple-choice answer for its format, 0-100 (whole number).
 *   single      the chosen option's score (unchanged from Batch 36).
 *   rate_all    50% distance part 100 * (1 - mean|rating - key| / 3), a
 *               missing rating counting the full distance 3, plus 50% pattern
 *               part 100 * max(0, pearson(ratings, key)). The pattern part is
 *               0 when any rating is missing. When at least two options
 *               are rated and every rating given is the same, the whole item
 *               scores 0 (leaving one blank does not get round the rule).
 *   best_worst  50% the best pick's score plus 50% worst credit
 *               100 * (best - picked worst) / (best - lowest), clamped 0-100
 *               (0 when every score is equal). A missing pick earns 0 for its
 *               half; the same option for both earns 0 overall.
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
    const keys = list.map((o) => keyRating(optionScore(o)));
    const given = list.map((o) => ratings[o.key]);
    const distance = given.reduce<number>((n, r, i) => n + (r === undefined ? MAX_DISTANCE : Math.abs(r - keys[i])), 0) / list.length;
    const distancePart = 100 * (1 - distance / MAX_DISTANCE);
    const complete = given.every((r) => r !== undefined);
    // The standard: rating every option the same earns nothing at all, and
    // leaving some blank while rating the rest the same does not avoid it.
    const rated = given.filter((r): r is number => r !== undefined);
    if (rated.length >= 2 && new Set(rated).size === 1) return 0;
    const r = complete ? pearson(given as number[], keys) : null;
    const patternPart = r === null ? 0 : 100 * Math.max(0, r);
    return Math.round(0.5 * distancePart + 0.5 * patternPart);
  }

  const bw = parseBestWorst(raw);
  if (bw.best && bw.best === bw.worst) return 0;
  const byKey = new Map(list.map((o) => [o.key, o]));
  const best = bw.best ? byKey.get(bw.best) : undefined;
  const worst = bw.worst ? byKey.get(bw.worst) : undefined;
  const bestCredit = best ? optionScore(best) : 0;
  let worstCredit = 0;
  if (worst) {
    const scores = list.map((o) => optionScore(o));
    const top = Math.max(...scores);
    const span = top - Math.min(...scores);
    worstCredit = span > 0 ? Math.max(0, Math.min(100, ((top - optionScore(worst)) / span) * 100)) : 0;
  }
  return Math.round(0.5 * bestCredit + 0.5 * worstCredit);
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
