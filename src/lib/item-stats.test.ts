import { describe, expect, it } from "vitest";
import { computeItemStats, flagLabel, latestFinishedAttempts, type StatsAttempt, type StatsQuestion, type StatsResponse } from "./item-stats";

const opts = (keys: string[]) => keys.map((k) => ({ key: k, text: `Option ${k}`, score: 0 }));
const single: StatsQuestion = { id: "q1", question_type: "mcq", response_format: null, options: opts(["A", "B", "C", "D"]) };
const bw: StatsQuestion = { id: "q2", question_type: "mcq", response_format: "best_worst", options: opts(["A", "B", "C", "D"]) };
const rate: StatsQuestion = { id: "q3", question_type: "mcq", response_format: "rate_all", options: opts(["A", "B", "C", "D"]) };
const open: StatsQuestion = { id: "q4", question_type: "text", options: null };

function people(n: number, status = "scored"): StatsAttempt[] {
  return Array.from({ length: n }, (_, i) => ({ id: `ca${i}`, candidate_id: `p${i}`, attempt_no: 1, status }));
}
const resp = (ca: string, q: string, score: number | null, selected: string | null = null): StatsResponse => ({
  candidate_assessment_id: ca,
  question_id: q,
  score,
  selected_option: selected,
});

describe("latestFinishedAttempts", () => {
  it("keeps each person's latest finished attempt only", () => {
    const attempts: StatsAttempt[] = [
      { id: "a1", candidate_id: "p1", attempt_no: 1, status: "scored" },
      { id: "a2", candidate_id: "p1", attempt_no: 2, status: "reviewed" },
      { id: "a3", candidate_id: "p1", attempt_no: 3, status: "in_progress" },
      { id: "b1", candidate_id: "p2", attempt_no: 1, status: "submitted" },
      { id: "c1", candidate_id: "p3", attempt_no: 1, status: "invited" },
      { id: "d1", candidate_id: "p4", attempt_no: null, status: "scored" },
    ];
    expect(latestFinishedAttempts(attempts).map((a) => a.id).sort()).toEqual(["a2", "b1", "d1"]);
  });
});

describe("computeItemStats", () => {
  it("works out difficulty, discrimination and option shares", () => {
    // Five people: the better they do on q4, the better on q1.
    const attempts = people(5);
    const q1 = [0, 25, 50, 75, 100];
    const q4 = [10, 30, 50, 70, 90];
    const picks = ["A", "B", "B", "C", "C"];
    const responses = attempts.flatMap((a, i) => [resp(a.id, "q1", q1[i], picks[i]), resp(a.id, "q4", q4[i])]);
    const stats = computeItemStats({ questions: [single, open], attempts, responses });
    expect(stats.attempts).toBe(5);
    expect(stats.enough).toBe(false);
    expect(stats.firm).toBe(false);
    const s = stats.items[0];
    expect(s.answers).toBe(5);
    expect(s.difficulty).toBe(0.5);
    expect(s.discrimination).toBe(1);
    expect(s.picked).toBe(5);
    expect(s.options).toEqual([
      { key: "A", share: 0.2 },
      { key: "B", share: 0.4 },
      { key: "C", share: 0.4 },
      { key: "D", share: 0 },
    ]);
    // Not enough answers: no flags even with an option nobody chose.
    expect(s.flags).toEqual([]);
    expect(stats.items[1].format).toBe("open");
    expect(stats.items[1].options).toBeNull();
  });

  it("counts only the latest finished attempt per person", () => {
    const attempts: StatsAttempt[] = [
      { id: "old", candidate_id: "p1", attempt_no: 1, status: "scored" },
      { id: "new", candidate_id: "p1", attempt_no: 2, status: "scored" },
      { id: "open", candidate_id: "p2", attempt_no: 1, status: "in_progress" },
    ];
    const responses = [resp("old", "q1", 0, "A"), resp("new", "q1", 100, "B"), resp("open", "q1", 100, "B")];
    const s = computeItemStats({ questions: [single], attempts, responses });
    expect(s.attempts).toBe(1);
    expect(s.items[0].answers).toBe(1);
    expect(s.items[0].difficulty).toBe(1);
    expect(s.items[0].options?.find((o) => o.key === "B")?.share).toBe(1);
  });

  it("shows best and worst shares for best and worst items", () => {
    const attempts = people(4);
    const answers = ["best=A,worst=D", "best=A,worst=C", "best=B,worst=D", "best=A"];
    const responses = attempts.map((a, i) => resp(a.id, "q2", 50, answers[i]));
    const s = computeItemStats({ questions: [bw], attempts, responses }).items[0];
    expect(s.picked).toBe(4);
    expect(s.options).toEqual([
      { key: "A", share: 0.75, bestShare: 0.75, worstShare: 0 },
      { key: "B", share: 0.25, bestShare: 0.25, worstShare: 0 },
      { key: "C", share: 0.25, bestShare: 0, worstShare: 0.25 },
      { key: "D", share: 0.5, bestShare: 0, worstShare: 0.5 },
    ]);
  });

  it("gives no option shares for rate every option", () => {
    const attempts = people(2);
    const s = computeItemStats({ questions: [rate], attempts, responses: attempts.map((a) => resp(a.id, "q3", 60, "A=4,B=3,C=2,D=1")) }).items[0];
    expect(s.options).toBeNull();
    expect(s.difficulty).toBe(0.6);
  });

  it("raises the flags once there are 30 answers", () => {
    const attempts = people(40);
    // q1: everyone scores 100 and picks A → too easy, B/C/D rare. q4 varies.
    const responses = attempts.flatMap((a, i) => [resp(a.id, "q1", 100, "A"), resp(a.id, "q4", (i * 7) % 100)]);
    const stats = computeItemStats({ questions: [single, open], attempts, responses });
    expect(stats.enough).toBe(true);
    expect(stats.firm).toBe(false);
    const s = stats.items[0];
    // Zero variance on the item: no discrimination, so no discrimination flag.
    expect(s.discrimination).toBeNull();
    expect(s.flags).toEqual([{ kind: "too_easy" }, { kind: "rare_option", keys: ["B", "C", "D"] }]);
    expect(flagLabel(s.flags[1])).toBe("Option B, C, D chosen by under 5%");
  });

  it("flags too hard and weak discrimination", () => {
    const attempts = people(30);
    // q1 low scores unrelated (reversed) to the rest.
    const responses = attempts.flatMap((a, i) => [resp(a.id, "q1", i % 2 === 0 ? 0 : 20, "A"), resp(a.id, "q4", i % 2 === 0 ? 90 : 10)]);
    const s = computeItemStats({ questions: [{ ...single, options: opts(["A"]) }, open], attempts, responses }).items[0];
    expect(s.difficulty).toBe(0.1);
    expect(s.discrimination).toBe(-1);
    expect(s.flags.map((f) => f.kind)).toEqual(["too_hard", "low_discrimination"]);
  });

  it("marks figures firm at 100 people", () => {
    expect(computeItemStats({ questions: [], attempts: people(100), responses: [] }).firm).toBe(true);
  });

  it("handles degenerate cases without dividing by zero", () => {
    // No attempts at all.
    const none = computeItemStats({ questions: [single], attempts: [], responses: [] });
    expect(none.attempts).toBe(0);
    expect(none.items[0]).toMatchObject({ answers: 0, difficulty: null, discrimination: null, picked: 0, flags: [] });
    expect(none.items[0].options?.every((o) => o.share === 0)).toBe(true);

    // One answer: a difficulty, but no correlation.
    const one = computeItemStats({ questions: [single, open], attempts: people(1), responses: [resp("ca0", "q1", 80, "A"), resp("ca0", "q4", 50)] });
    expect(one.items[0].difficulty).toBe(0.8);
    expect(one.items[0].discrimination).toBeNull();

    // Missing answers and a score still pending are left out, not counted as 0.
    const attempts = people(4);
    const responses = [resp("ca0", "q1", 100, "A"), resp("ca1", "q1", null, "B"), resp("ca2", "q4", 40)];
    const s = computeItemStats({ questions: [single, open], attempts, responses });
    expect(s.items[0].answers).toBe(1);
    expect(s.items[0].difficulty).toBe(1);
    expect(s.items[0].picked).toBe(2);
    expect(s.items[1].answers).toBe(1);

    // Only one question in the test: no other questions to correlate with.
    const lone = computeItemStats({ questions: [single], attempts: people(5), responses: people(5).map((a, i) => resp(a.id, "q1", i * 20, "A")) });
    expect(lone.items[0].discrimination).toBeNull();

    // Answers for other tests' questions, unknown option letters and
    // malformed scores are ignored.
    const noise = computeItemStats({
      questions: [single],
      attempts: people(1),
      responses: [resp("ca0", "other", 100, "A"), { candidate_assessment_id: "ca0", question_id: "q1", score: "abc", selected_option: "Z" }],
    });
    expect(noise.items[0]).toMatchObject({ answers: 0, picked: 0 });
  });

  it("reads scores stored as numeric strings and clamps them to 0-100", () => {
    const s = computeItemStats({ questions: [open], attempts: people(2), responses: [resp("ca0", "q4", null), { candidate_assessment_id: "ca1", question_id: "q4", score: "150" }] });
    expect(s.items[0].difficulty).toBe(1);
  });
});
