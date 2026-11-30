import { describe, expect, it } from "vitest";
import {
  answerKeyProblem,
  bestOption,
  candidateOptions,
  describeChoice,
  gradeMcq,
  optionScore,
  parseOptionForm,
  toStoredOptions,
} from "./answer-key";
import { publishChecks } from "./publish-checks";
import { mcqRationale } from "./score-change";
import { scoredWithLabel, scoringEngineCandidates } from "./engine-rules";

const graded = [
  { key: "A", text: "Escalate to the director", correct: false, score: 0, failure_type: "premature_escalation", rationale: "Too early." },
  { key: "B", text: "Agree a joint plan with both leads", correct: true, score: 100, rationale: "Best." },
  { key: "C", text: "Ask finance for the figures first", correct: false, score: 60, failure_type: "near_miss", rationale: "Right idea, wrong order." },
  { key: "D", text: "Let the teams sort it out", correct: false, score: 20, failure_type: "abdication", rationale: "Leaves it." },
];
const legacy = [
  { key: "A", text: "One", correct: false },
  { key: "B", text: "Two", correct: true },
  { key: "C", text: "Three" },
];

describe("grading multiple choice", () => {
  it("uses the chosen option's own score on a graded key", () => {
    expect(gradeMcq(graded, "B")).toBe(100);
    expect(gradeMcq(graded, "C")).toBe(60);
    expect(gradeMcq(graded, "D")).toBe(20);
    expect(gradeMcq(graded, "A")).toBe(0);
  });
  it("keeps legacy rows working: correct 100, others 0", () => {
    expect(gradeMcq(legacy, "B")).toBe(100);
    expect(gradeMcq(legacy, "A")).toBe(0);
    expect(gradeMcq(legacy, "C")).toBe(0);
  });
  it("scores no answer or an unknown letter as 0", () => {
    expect(gradeMcq(graded, null)).toBe(0);
    expect(gradeMcq(graded, "")).toBe(0);
    expect(gradeMcq(graded, "Z")).toBe(0);
    expect(gradeMcq(null, "A")).toBe(0);
  });
  it("ignores an invalid score and falls back to the flag", () => {
    expect(optionScore({ correct: true, score: 150 })).toBe(100);
    expect(optionScore({ score: 12.5 })).toBe(0);
  });
  it("finds the best option", () => {
    expect(bestOption(graded)?.key).toBe("B");
    expect(bestOption(legacy)?.key).toBe("B");
  });
  it("keeps the rationale neutral: no key, no other option's score", () => {
    for (const score of [0, 20, 60, 100]) {
      const r = mcqRationale("C", score);
      expect(r).not.toMatch(/\bB\b|100|60|correct answer is/);
    }
    expect(mcqRationale("C", 60)).toBe("Selected option C; partial credit from the answer key.");
    expect(mcqRationale("B", 100)).toBe("Selected option B; matches the answer key.");
    expect(mcqRationale("A", 0)).toBe("Selected option A; scored against the answer key.");
  });
  it("describes the choice for staff", () => {
    expect(describeChoice(graded, "C")).toEqual({ key: "C", score: 60, kind: "partial" });
    expect(describeChoice(graded, "B")).toEqual({ key: "B", score: 100, kind: "full" });
    expect(describeChoice(legacy, "A")).toEqual({ key: "A", score: 0, kind: "none" });
    expect(describeChoice(graded, null)).toBeNull();
  });
});

describe("what a candidate receives", () => {
  it("strips every option down to key and text", () => {
    const out = candidateOptions(graded);
    for (const o of out) expect(Object.keys(o).sort()).toEqual(["key", "text"]);
    expect(JSON.stringify(out)).not.toMatch(/correct|score|failure_type|rationale/);
  });
});

describe("publish check mirror (publish_assessment, 0031)", () => {
  it("accepts a graded key and a legacy key", () => {
    expect(answerKeyProblem(graded)).toBeNull();
    expect(answerKeyProblem(legacy)).toBeNull();
  });
  it("rejects two options worth 100", () => {
    expect(answerKeyProblem(graded.map((o) => (o.key === "C" ? { ...o, score: 100 } : o)))).toMatch(/100/);
  });
  it("rejects a best answer not worth 100", () => {
    expect(answerKeyProblem(graded.map((o) => (o.key === "B" ? { ...o, score: 90 } : o)))).not.toBeNull();
  });
  it("rejects a score out of range or not whole", () => {
    expect(answerKeyProblem(graded.map((o) => (o.key === "A" ? { ...o, score: -5 } : o)))).toMatch(/0 to 100/);
    expect(answerKeyProblem(graded.map((o) => (o.key === "A" ? { ...o, score: 12.5 } : o)))).toMatch(/0 to 100/);
  });
  it("rejects a 100 option that is not the one marked correct", () => {
    const bad = graded.map((o) => (o.key === "B" ? { ...o, correct: false } : o.key === "C" ? { ...o, correct: true } : o));
    expect(answerKeyProblem(bad)).not.toBeNull();
  });
  it("blocks publishing in the checklist", () => {
    const checks = publishChecks({
      sections: [
        { target_score: 70, competency_id: null, questions: [{ question_type: "mcq", options: graded.map((o) => ({ ...o, score: 100 })) }] },
      ],
    });
    expect(checks.find((c) => /multiple-choice/.test(c.label))?.ok).toBe(false);
    const good = publishChecks({ sections: [{ target_score: 70, competency_id: null, questions: [{ question_type: "mcq", options: graded }] }] });
    expect(good.find((c) => /multiple-choice/.test(c.label))?.ok).toBe(true);
  });
});

describe("manual add/edit form", () => {
  it("reads scores, failure types and rationales, drops blanks and re-letters", () => {
    const r = parseOptionForm({
      texts: ["First", "", "Third", "Fourth"],
      scores: ["100", "0", "55", "10"],
      failureTypes: ["near_miss", "", "near_miss", "nonsense"],
      rationales: ["Best", "", "Close", ""],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.options.map((o) => o.key)).toEqual(["A", "B", "C"]);
    expect(r.options[0]).toEqual({ key: "A", text: "First", correct: true, score: 100, rationale: "Best" });
    expect(r.options[1]).toMatchObject({ key: "B", score: 55, correct: false, failure_type: "near_miss" });
    expect(r.options[2].failure_type).toBeUndefined();
  });
  it("needs exactly one option worth 100", () => {
    expect(parseOptionForm({ texts: ["a", "b"], scores: ["100", "100"] }).ok).toBe(false);
    expect(parseOptionForm({ texts: ["a", "b"], scores: ["90", "10"] }).ok).toBe(false);
  });
  it("needs a whole-number score from 0 to 100 on every option", () => {
    expect(parseOptionForm({ texts: ["a", "b"], scores: ["100", ""] }).ok).toBe(false);
    expect(parseOptionForm({ texts: ["a", "b"], scores: ["100", "101"] }).ok).toBe(false);
    expect(parseOptionForm({ texts: ["a", "b"], scores: ["100", "2.5"] }).ok).toBe(false);
  });
  it("needs two options", () => {
    expect(parseOptionForm({ texts: ["a", ""], scores: ["100", "0"] }).ok).toBe(false);
  });
});

describe("stored options from generation, regeneration and translation", () => {
  it("letters options in order and keeps scores, failure types and rationales", () => {
    const out = toStoredOptions([
      { text: "x", score: 60, failure_type: "near_miss", rationale: "r1" },
      { text: "y", score: 100, correct: true, failure_type: "abdication", rationale: "r2" },
    ]);
    expect(out[0]).toEqual({ key: "A", text: "x", correct: false, score: 60, failure_type: "near_miss", rationale: "r1" });
    // The best option never carries a failure type.
    expect(out[1]).toEqual({ key: "B", text: "y", correct: true, score: 100, rationale: "r2" });
  });
  it("keeps legacy generated options legacy", () => {
    expect(toStoredOptions([{ text: "a", correct: true }, { text: "b" }])).toEqual([
      { key: "A", text: "a", correct: true },
      { key: "B", text: "b", correct: false },
    ]);
  });
});

describe("scoring engine fallback", () => {
  it("tries the test's engine, then the default", () => {
    expect(scoringEngineCandidates("kimi", "claude")).toEqual(["kimi", "claude"]);
    expect(scoringEngineCandidates("claude", "claude")).toEqual(["claude"]);
    expect(scoringEngineCandidates(null, "claude")).toEqual(["claude"]);
    expect(scoringEngineCandidates(" ", "")).toEqual([]);
  });
  it("says which engine scored", () => {
    expect(scoredWithLabel({ engineLabel: "Claude", source: "test" }, false, "claude")).toBe("Claude");
    expect(scoredWithLabel({ engineLabel: "Claude", source: "default" }, false, "kimi")).toMatch(/Claude \(default engine; the test's engine "kimi"/);
    expect(scoredWithLabel({ engineLabel: "Claude", source: "test" }, true, "claude")).toBe("heuristic");
    expect(scoredWithLabel({ engineLabel: null, source: "none" }, false, "kimi")).toBe("heuristic");
  });
});
