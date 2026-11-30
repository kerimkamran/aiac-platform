import { describe, expect, it } from "vitest";
import { gradedKeyProblem, mcqQualityProblem, systemInstructions, validateGenerated, type GenerationOptions } from "./generation";
import { FAILURE_TYPES } from "./answer-key";

// Four options of equal length that meet the graded-key standard.
const base = () => [
  { text: "Meet both team leads today and agree one shared plan", score: 100, rationale: "Best." },
  { text: "Ask finance for the full figures before you decide it", score: 60, failure_type: "near_miss", rationale: "Close." },
  { text: "Let the two teams settle the priority between them now", score: 20, failure_type: "abdication", rationale: "Leaves it." },
  { text: "Move the deadline yourself and tell the client after it", score: 0, failure_type: "rule_breach", rationale: "Bends a rule." },
];

const STEM = "Two team leads disagree about which release goes first. What is the most effective first action?";

const run = (options: unknown[], prompt = STEM) =>
  validateGenerated({ sections: [{ competencyCode: "C1", questions: [{ type: "mcq", prompt, options }] }] });

const options: GenerationOptions = { language: "en", level: "manager", purpose: "hiring", questionTotal: 14, mix: "balanced", context: [] };

describe("graded answer keys from generation", () => {
  it("keeps a sound key with scores, failure types and rationales", () => {
    const { assessment, report } = run(base());
    expect(report.droppedQuestions).toBe(0);
    const opts = assessment.sections[0].questions[0].options!;
    expect(opts.map((o) => o.score).sort((a, b) => a! - b!)).toEqual([0, 20, 60, 100]);
    const best = opts.find((o) => o.score === 100)!;
    expect(best.correct).toBe(true);
    expect(best.failure_type).toBeUndefined();
    expect(opts.filter((o) => o.correct)).toHaveLength(1);
    expect(opts.every((o) => o.rationale)).toBe(true);
  });

  it("accepts numeric strings as scores", () => {
    const { report } = run(base().map((o) => ({ ...o, score: String(o.score) })));
    expect(report.droppedQuestions).toBe(0);
  });

  it("drops a key without scores", () => {
    const { report } = run(base().map((o) => ({ text: o.text, correct: o.score === 100 })));
    expect(report.droppedReasons[0]).toMatch(/score/);
  });

  it("drops a key whose runner-up is outside 50-70", () => {
    const { report } = run(base().map((o) => (o.score === 60 ? { ...o, score: 80 } : o)));
    expect(report.droppedReasons[0]).toMatch(/did not follow the key/);
  });

  it("drops a key with a weak option above 30", () => {
    const { report } = run(base().map((o) => (o.score === 20 ? { ...o, score: 45 } : o)));
    expect(report.droppedReasons[0]).toMatch(/did not follow the key/);
  });

  it("drops a key with two runner-ups", () => {
    const { report } = run(base().map((o) => (o.score === 20 ? { ...o, score: 55 } : o)));
    expect(report.droppedReasons[0]).toMatch(/did not follow the key/);
  });

  it("drops a weaker option with no or an unknown failure type", () => {
    expect(run(base().map((o) => (o.score === 0 ? { ...o, failure_type: undefined } : o))).report.droppedReasons[0]).toMatch(/failure type/);
    expect(run(base().map((o) => (o.score === 0 ? { ...o, failure_type: "laziness" } : o))).report.droppedReasons[0]).toMatch(/failure type/);
  });

  it("drops two weaker options that share a failure type", () => {
    const { report } = run(base().map((o) => (o.score === 0 ? { ...o, failure_type: "abdication" } : o)));
    expect(report.droppedReasons[0]).toMatch(/shared a failure type/);
  });

  it("drops an option without a rationale", () => {
    const { report } = run(base().map((o) => (o.score === 20 ? { ...o, rationale: " " } : o)));
    expect(report.droppedReasons[0]).toMatch(/rationale/);
  });

  it("drops a correct flag on an option not scored 100", () => {
    const { report } = run(base().map((o) => (o.score === 60 ? { ...o, correct: true } : o)));
    expect(report.droppedReasons[0]).toMatch(/marked correct/);
  });

  it("gradedKeyProblem accepts the standard shape", () => {
    expect(gradedKeyProblem(base() as never)).toBeNull();
  });
});

describe("length giveaway (15%, keyed text over 60 characters)", () => {
  const others = ["x".repeat(70), "y".repeat(70), "z".repeat(70)].map((text) => ({ text }));
  it("allows a keyed option up to 15% longer", () => {
    expect(mcqQualityProblem([{ text: "k".repeat(80), score: 100 }, ...others])).toBeNull();
  });
  it("drops a keyed option more than 15% longer", () => {
    expect(mcqQualityProblem([{ text: "k".repeat(81), score: 100 }, ...others])).toMatch(/15%/);
  });
  it("ignores short keyed options", () => {
    const short = ["aaaa", "bbbb", "cccc"].map((text) => ({ text }));
    expect(mcqQualityProblem([{ text: "k".repeat(60), score: 100 }, ...short])).toBeNull();
  });
});

describe("wording scan", () => {
  it("drops absolutes that appear only in wrong options", () => {
    const opts = base().map((o) => (o.score === 0 ? { ...o, text: "Always move the deadline and tell the client after it" } : o));
    expect(mcqQualityProblem(opts)).toMatch(/absolute/);
  });
  it("finds absolutes in Azerbaijani and Russian", () => {
    const az = base().map((o) => (o.score === 0 ? { ...o, text: "Heç vaxt müştəriyə zəng etməyin" } : o));
    expect(mcqQualityProblem(az)).toMatch(/absolute/);
    const ru = base().map((o) => (o.score === 0 ? { ...o, text: "Только сообщите об этом клиенту" } : o));
    expect(mcqQualityProblem(ru)).toMatch(/absolute/);
  });
  it("allows absolutes when the best option uses one too", () => {
    const opts = base().map((o) =>
      o.score === 0 ? { ...o, text: "Never wait: move the deadline and tell the client" } : o.score === 100 ? { ...o, text: "Only meet both leads today and agree one shared plan" } : o
    );
    expect(mcqQualityProblem(opts)).toBeNull();
  });
  it("does not match an absolute inside another word", () => {
    const opts = base().map((o) => (o.score === 0 ? { ...o, text: "Lonely reviewers sign off on the plan after it" } : o));
    expect(mcqQualityProblem(opts)).toBeNull();
  });
  it("drops a best option that repeats three words from the stem", () => {
    const opts = base().map((o) => (o.score === 100 ? { ...o, text: "Decide which release goes first and tell both leads" } : o));
    expect(mcqQualityProblem(opts, STEM)).toMatch(/consecutive words/);
    expect(run(opts).report.droppedReasons[0]).toMatch(/consecutive words/);
  });
  it("keeps it when a wrong option echoes the stem too", () => {
    const opts = base().map((o) =>
      o.score === 100
        ? { ...o, text: "Decide which release goes first and tell both leads" }
        : o.score === 20
          ? { ...o, text: "Let them choose which release goes first on their own" }
          : o
    );
    expect(mcqQualityProblem(opts, STEM)).toBeNull();
  });
});

describe("generation prompt", () => {
  it("asks for scores, the fixed failure types and a rationale per option", () => {
    const text = systemInstructions(3, options);
    for (const f of FAILURE_TYPES) expect(text).toContain(f);
    expect(text).toContain('"score": number');
    expect(text).toContain('"rationale": string');
    expect(text).toMatch(/50-70/);
    expect(text).toMatch(/0-30/);
  });
});
