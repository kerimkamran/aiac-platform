// Item statistics for a published test (Batch 40). Staff only.
//
// Per question, from finished attempts (submitted, scored, reviewed), one per
// person: each person's latest finished attempt (highest attempt_no), so a
// retake does not count twice.
//
//   answers         answers with a score (0-100) on this question.
//   difficulty      mean score / 100 (the share of the points people earn;
//                   higher means easier).
//   discrimination  corrected item-total correlation: Pearson between the
//                   score on this question and the person's mean score on
//                   the OTHER scored questions of the test. A question that
//                   strong performers get right and weak performers get
//                   wrong has a high value. Null when it cannot be worked
//                   out (fewer than 3 people, or no spread on either side).
//   options         for "pick the best" (single): the share of answers that
//                   chose each option; for "best and worst": the share that
//                   picked it as best and as worst. Not given for "rate
//                   every option" or open questions.
//
// Flags (quality standard, item statistics): difficulty above .85 is too
// easy, below .30 too hard; discrimination below .20; an option chosen by
// fewer than 5% (for best and worst: picked as neither best nor worst by
// at least 5%). Flags are raised only once a question has 30 answers; the
// page says "Not enough answers yet" under 30 attempts, and that figures
// firm up at 100 or more.
//
// Missing answers: a person with no scored answer on a question is left out
// of that question's figures (not counted as 0); a question still waiting
// for its score (null) is left out the same way. Pure logic only.

import { pearson, parseBestWorst, responseFormatOf, type ResponseFormat } from "@/lib/response-format";

export const FINISHED_STATUSES = ["submitted", "scored", "reviewed"] as const;
export const MIN_ANSWERS = 30;
export const FIRM_ANSWERS = 100;
export const TOO_EASY_ABOVE = 0.85;
export const TOO_HARD_BELOW = 0.3;
export const MIN_DISCRIMINATION = 0.2;
export const MIN_OPTION_SHARE = 0.05;
// Below this many people a correlation means nothing.
const MIN_PAIRS = 3;

export type StatsAttempt = { id: string; candidate_id: string; attempt_no?: number | null; status: string };
export type StatsResponse = { candidate_assessment_id: string; question_id: string; score: number | string | null; selected_option?: string | null };
export type StatsQuestion = { id: string; question_type: string; response_format?: unknown; options?: unknown };

export type ItemFlag =
  | { kind: "too_easy" }
  | { kind: "too_hard" }
  | { kind: "low_discrimination" }
  | { kind: "rare_option"; keys: string[] };

export type OptionShare = { key: string; share: number; bestShare?: number; worstShare?: number };

export type ItemStat = {
  questionId: string;
  format: ResponseFormat | "open";
  answers: number;
  difficulty: number | null;
  discrimination: number | null;
  // Answers with a pick, the base of the option shares.
  picked: number;
  options: OptionShare[] | null;
  flags: ItemFlag[];
};

export type TestStats = {
  attempts: number;
  enough: boolean;
  firm: boolean;
  items: ItemStat[];
};

export function isFinished(status: string): boolean {
  return (FINISHED_STATUSES as readonly string[]).includes(status);
}

/** Each person's latest finished attempt (highest attempt_no; a missing number counts as 1). */
export function latestFinishedAttempts<T extends StatsAttempt>(attempts: T[]): T[] {
  const best = new Map<string, T>();
  for (const a of attempts) {
    if (!isFinished(a.status)) continue;
    const prev = best.get(a.candidate_id);
    if (!prev || (a.attempt_no ?? 1) > (prev.attempt_no ?? 1)) best.set(a.candidate_id, a);
  }
  return Array.from(best.values());
}

function optionKeys(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options
    .filter((o) => o && typeof o === "object" && typeof (o as { key?: unknown }).key === "string" && String((o as { text?: unknown }).text ?? "").trim())
    .map((o) => String((o as { key: string }).key).toUpperCase());
}

function toScore(v: number | string | null): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
}

const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

export function computeItemStats(input: { questions: StatsQuestion[]; attempts: StatsAttempt[]; responses: StatsResponse[] }): TestStats {
  const chosen = latestFinishedAttempts(input.attempts);
  const attemptIds = new Set(chosen.map((a) => a.id));
  const questionIds = new Set(input.questions.map((q) => q.id));

  // scores[attempt][question] and picks[attempt][question]
  const scores = new Map<string, Map<string, number>>();
  const picks = new Map<string, Map<string, string>>();
  for (const r of input.responses) {
    if (!attemptIds.has(r.candidate_assessment_id) || !questionIds.has(r.question_id)) continue;
    const s = toScore(r.score);
    if (s !== null) {
      if (!scores.has(r.candidate_assessment_id)) scores.set(r.candidate_assessment_id, new Map());
      scores.get(r.candidate_assessment_id)!.set(r.question_id, s);
    }
    const sel = String(r.selected_option ?? "").trim();
    if (sel) {
      if (!picks.has(r.candidate_assessment_id)) picks.set(r.candidate_assessment_id, new Map());
      picks.get(r.candidate_assessment_id)!.set(r.question_id, sel);
    }
  }

  const items = input.questions.map((q): ItemStat => {
    const format: ResponseFormat | "open" = q.question_type === "mcq" ? responseFormatOf(q.response_format) : "open";
    const itemScores: number[] = [];
    const restScores: number[] = [];
    let total = 0;
    for (const id of attemptIds) {
      const mine = scores.get(id);
      const s = mine?.get(q.id);
      if (s === undefined) continue;
      itemScores.push(s);
      total += s;
      // The person's mean on the other scored questions.
      let sum = 0;
      let n = 0;
      for (const [qid, v] of mine!) {
        if (qid === q.id) continue;
        sum += v;
        n++;
      }
      if (n > 0) restScores.push(sum / n);
      else restScores.push(NaN);
    }
    const answers = itemScores.length;
    const difficulty = answers > 0 ? round(total / answers / 100) : null;

    const pairsX: number[] = [];
    const pairsY: number[] = [];
    itemScores.forEach((s, i) => {
      if (!Number.isNaN(restScores[i])) {
        pairsX.push(s);
        pairsY.push(restScores[i]);
      }
    });
    const r = pairsX.length >= MIN_PAIRS ? pearson(pairsX, pairsY) : null;
    const discrimination = r === null ? null : round(r);

    let picked = 0;
    let options: OptionShare[] | null = null;
    if (format === "single" || format === "best_worst") {
      const keys = optionKeys(q.options);
      const best = new Map(keys.map((k) => [k, 0]));
      const worst = new Map(keys.map((k) => [k, 0]));
      for (const id of attemptIds) {
        const raw = picks.get(id)?.get(q.id);
        if (!raw) continue;
        if (format === "single") {
          const k = raw.toUpperCase();
          if (!best.has(k)) continue;
          best.set(k, best.get(k)! + 1);
          picked++;
        } else {
          const bw = parseBestWorst(raw);
          const b = bw.best && best.has(bw.best) ? bw.best : null;
          const w = bw.worst && worst.has(bw.worst) ? bw.worst : null;
          if (!b && !w) continue;
          if (b) best.set(b, best.get(b)! + 1);
          if (w && w !== b) worst.set(w, worst.get(w)! + 1);
          picked++;
        }
      }
      options = keys.map((k) => {
        const b = picked ? best.get(k)! / picked : 0;
        if (format === "single") return { key: k, share: round(b, 3) };
        const w = picked ? worst.get(k)! / picked : 0;
        return { key: k, share: round(b + w, 3), bestShare: round(b, 3), worstShare: round(w, 3) };
      });
    }

    const flags: ItemFlag[] = [];
    if (answers >= MIN_ANSWERS && difficulty !== null) {
      if (difficulty > TOO_EASY_ABOVE) flags.push({ kind: "too_easy" });
      if (difficulty < TOO_HARD_BELOW) flags.push({ kind: "too_hard" });
      if (discrimination !== null && discrimination < MIN_DISCRIMINATION) flags.push({ kind: "low_discrimination" });
    }
    if (options && picked >= MIN_ANSWERS) {
      const rare = options.filter((o) => o.share < MIN_OPTION_SHARE).map((o) => o.key);
      if (rare.length > 0) flags.push({ kind: "rare_option", keys: rare });
    }

    return { questionId: q.id, format, answers, difficulty, discrimination, picked, options, flags };
  });

  return { attempts: chosen.length, enough: chosen.length >= MIN_ANSWERS, firm: chosen.length >= FIRM_ANSWERS, items };
}

export function flagLabel(flag: ItemFlag): string {
  switch (flag.kind) {
    case "too_easy":
      return "Too easy (difficulty above .85)";
    case "too_hard":
      return "Too hard (difficulty below .30)";
    case "low_discrimination":
      return "Does not separate strong from weak (discrimination below .20)";
    case "rare_option":
      return `Option ${flag.keys.join(", ")} chosen by under 5%`;
  }
}
