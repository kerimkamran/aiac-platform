// Graded answer keys for multiple-choice items (Batch 36, quality engine).
//
// Each option in questions.options carries its own score instead of "one
// correct option, 100 or 0":
//   { key, text, correct, score, failure_type?, rationale? }
// Exactly one option is the best: score 100 and correct: true. The others earn
// partial credit (0-99). Every weaker option names the failure it represents.
//
// Rows written before this batch have no score: the correct option counts 100
// and every other option 0, so old tests keep scoring exactly as before.
//
// Pure logic only. Mirrors of the database rules (publish_assessment in
// 0031_graded_answer_keys.sql, get_runner_questions) live here so the pages,
// the server actions and the tests share one definition.

export const FAILURE_TYPES = [
  "near_miss",
  "surface_trap",
  "caring_sounding_trap",
  "premature_escalation",
  "abdication",
  "rule_breach",
  "false_equivalence",
] as const;
export type FailureType = (typeof FAILURE_TYPES)[number];

// Staff-facing names (the builder and reports are English-only staff pages).
export const FAILURE_TYPE_LABELS: Record<FailureType, string> = {
  near_miss: "Near miss",
  surface_trap: "Surface trap",
  caring_sounding_trap: "Caring-sounding trap",
  premature_escalation: "Premature escalation",
  abdication: "Abdication",
  rule_breach: "Rule breach",
  false_equivalence: "False equivalence",
};

export function isFailureType(v: unknown): v is FailureType {
  return typeof v === "string" && (FAILURE_TYPES as readonly string[]).includes(v);
}

export const FULL_CREDIT = 100;
export const MAX_OPTION_RATIONALE = 300;

export type KeyOption = {
  key: string;
  text: string;
  correct?: boolean;
  score?: number;
  failure_type?: string;
  rationale?: string;
};

/** An option score is a whole number from 0 to 100. */
export function isValidOptionScore(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100;
}

/**
 * True when an option is flagged as the best answer. The builder always
 * writes a real boolean; some legacy rows hold the string "true", which the
 * database (option_is_correct in 0031) accepts too.
 */
export function isCorrectFlag(v: unknown): boolean {
  return v === true || v === "true";
}

/** The points an option earns. Legacy rows: correct = 100, anything else 0. */
export function optionScore(o: { correct?: unknown; score?: unknown } | null | undefined): number {
  if (!o) return 0;
  if (isValidOptionScore(o.score)) return o.score;
  return isCorrectFlag(o.correct) ? FULL_CREDIT : 0;
}

/** The best (keyed) option: the one worth 100, else the legacy correct flag. */
export function bestOption<T extends { correct?: unknown; score?: unknown }>(options: T[] | null | undefined): T | null {
  const list = options || [];
  return list.find((o) => optionScore(o) === FULL_CREDIT) ?? list.find((o) => isCorrectFlag(o.correct)) ?? null;
}

/** Grades one multiple-choice answer from the stored options. */
export function gradeMcq(
  options: { key: string; correct?: unknown; score?: unknown }[] | null | undefined,
  selected: string | null | undefined
): number {
  if (!selected) return 0;
  const chosen = (options || []).find((o) => o.key === selected);
  return chosen ? optionScore(chosen) : 0;
}

export type CreditKind = "full" | "partial" | "none";
export function creditKind(score: number): CreditKind {
  if (score >= FULL_CREDIT) return "full";
  return score > 0 ? "partial" : "none";
}

/**
 * The publish rule for one multiple-choice item, as publish_assessment()
 * enforces it: at least two options with text, every score a whole number
 * 0-100 where given, exactly one option marked correct, exactly one option
 * worth 100, and they are the same option. Null when the key is sound.
 */
export function answerKeyProblem(options: { text?: string | null; correct?: unknown; score?: unknown }[] | null | undefined): string | null {
  const opts = (options || []).filter((o) => typeof o.text === "string" && o.text.trim());
  if (opts.length < 2) return "needs at least two options";
  if (opts.some((o) => o.score !== undefined && o.score !== null && !isValidOptionScore(o.score))) {
    return "every option score must be a whole number from 0 to 100";
  }
  if (opts.filter((o) => isCorrectFlag(o.correct)).length !== 1) return "needs exactly one best answer";
  if (opts.filter((o) => optionScore(o) === FULL_CREDIT).length !== 1) return "needs exactly one option worth 100";
  const keyed = opts.find((o) => isCorrectFlag(o.correct))!;
  if (optionScore(keyed) !== FULL_CREDIT) return "the best answer must be worth 100";
  return null;
}

/**
 * What a candidate may see of an option: its letter and text, nothing else.
 * get_runner_questions() builds exactly this object in the database; this is
 * the same rule for any TypeScript path that hands options to a candidate.
 */
export function candidateOptions(options: { key: string; text: string }[] | null | undefined): { key: string; text: string }[] {
  return (options || []).map((o) => ({ key: String(o.key), text: String(o.text) }));
}

export function optionLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

/**
 * Turns generated or translated options into stored ones: letters in order,
 * correct derived from the score (best = 100), failure type only on weaker
 * options. Options without a score keep the legacy correct flag.
 */
export function toStoredOptions(
  options: { text: string; correct?: boolean; score?: number; failure_type?: string; rationale?: string }[]
): KeyOption[] {
  return options.map((o, i) => {
    const graded = isValidOptionScore(o.score);
    const score = optionScore(o);
    const out: KeyOption = { key: optionLetter(i), text: o.text, correct: score === FULL_CREDIT };
    if (graded) out.score = score;
    if (score < FULL_CREDIT && isFailureType(o.failure_type)) out.failure_type = o.failure_type;
    if (typeof o.rationale === "string" && o.rationale.trim()) out.rationale = o.rationale.trim().slice(0, MAX_OPTION_RATIONALE);
    return out;
  });
}

export type OptionFormInput = {
  texts: string[];
  scores: string[];
  failureTypes?: string[];
  rationales?: string[];
};

/**
 * Reads the option rows of the manual add/edit question forms. Blank options
 * are dropped and the rest re-lettered. Every kept option needs a score from
 * 0 to 100 and exactly one must be 100 (the best answer).
 */
export function parseOptionForm(input: OptionFormInput): { ok: true; options: KeyOption[] } | { ok: false; error: string } {
  const rows = input.texts.map((text, i) => ({
    text: String(text ?? "").trim(),
    scoreRaw: String(input.scores[i] ?? "").trim(),
    failureType: String(input.failureTypes?.[i] ?? "").trim(),
    rationale: String(input.rationales?.[i] ?? "").trim(),
  }));
  const kept = rows.filter((r) => r.text.length > 0);
  if (kept.length < 2) return { ok: false, error: "A multiple-choice question needs at least two options." };

  const scores: number[] = [];
  for (const r of kept) {
    const n = r.scoreRaw === "" ? NaN : Number(r.scoreRaw);
    if (!isValidOptionScore(n)) return { ok: false, error: "Give every option a whole-number score from 0 to 100." };
    scores.push(n);
  }
  if (scores.filter((s) => s === FULL_CREDIT).length !== 1) {
    return { ok: false, error: "Exactly one option must score 100: that is the best answer." };
  }

  const options = kept.map((r, i) => {
    const o: KeyOption = { key: optionLetter(i), text: r.text, correct: scores[i] === FULL_CREDIT, score: scores[i] };
    if (scores[i] < FULL_CREDIT && isFailureType(r.failureType)) o.failure_type = r.failureType;
    if (r.rationale) o.rationale = r.rationale.slice(0, MAX_OPTION_RATIONALE);
    return o;
  });
  return { ok: true, options };
}

/** Staff wording for the option a candidate chose, e.g. "B (partial credit 60/100)". */
export function describeChoice(
  options: { key: string; correct?: unknown; score?: unknown }[] | null | undefined,
  selected: string | null | undefined
): { key: string; score: number; kind: CreditKind } | null {
  if (!selected) return null;
  const chosen = (options || []).find((o) => o.key === selected);
  if (!chosen) return null;
  const score = optionScore(chosen);
  return { key: selected, score, kind: creditKind(score) };
}
