import { describe, expect, it } from "vitest";
import {
  describeResponse,
  encodeBestWorst,
  encodeRatings,
  formatKeyProblem,
  formatRationale,
  gradeResponse,
  isMcqAnswerComplete,
  keyRating,
  parseBestWorst,
  parseRatings,
  pickBestWorst,
  ratingCredit,
  responseFormatOf,
  setRating,
  withFormatColumn,
  worstOption,
} from "./response-format";
import { gradeMcq } from "./answer-key";
import { publishChecks } from "./publish-checks";
import { systemInstructions, timeLimitFor, validateGenerated, type GenerationOptions } from "./generation";

// A graded key: B best (100), C runner-up (60), D weak (20), A worst (0).
const graded = [
  { key: "A", text: "Escalate to the director", correct: false, score: 0 },
  { key: "B", text: "Agree a joint plan with both leads", correct: true, score: 100 },
  { key: "C", text: "Ask finance for the figures first", correct: false, score: 60 },
  { key: "D", text: "Let the teams sort it out", correct: false, score: 20 },
];
const legacy = [
  { key: "A", text: "One", correct: false },
  { key: "B", text: "Two", correct: true },
  { key: "C", text: "Three" },
];
const KEYS = ["A", "B", "C", "D"];

describe("the stored format", () => {
  it("treats missing, null and unknown values as single", () => {
    expect(responseFormatOf(undefined)).toBe("single");
    expect(responseFormatOf(null)).toBe("single");
    expect(responseFormatOf("rating")).toBe("single");
    expect(responseFormatOf("rate_all")).toBe("rate_all");
    expect(responseFormatOf("best_worst")).toBe("best_worst");
  });
});

describe("answer encoding", () => {
  it("round-trips ratings in letter order and skips bad parts", () => {
    expect(encodeRatings({ C: 5, A: 4 })).toBe("A=4,C=5");
    expect(parseRatings("A=4,B=9,c=2,D=x,E=,=3")).toEqual({ A: 4, C: 2 });
    expect(parseRatings("")).toEqual({});
    expect(setRating("A=4", "B", 2)).toBe("A=4,B=2");
    expect(setRating("A=4,B=2", "A", 1)).toBe("A=1,B=2");
  });

  it("round-trips best and worst", () => {
    expect(parseBestWorst("best=B,worst=D")).toEqual({ best: "B", worst: "D" });
    expect(parseBestWorst("worst=a")).toEqual({ best: null, worst: "A" });
    expect(parseBestWorst("B")).toEqual({ best: null, worst: null });
    expect(encodeBestWorst({ best: "B", worst: null })).toBe("best=B");
    expect(encodeBestWorst({ best: null, worst: null })).toBe("");
  });

  it("never lets one option be both most and least effective", () => {
    const a = pickBestWorst("", "best", "B");
    const b = pickBestWorst(a, "worst", "B");
    expect(parseBestWorst(b)).toEqual({ best: null, worst: "B" });
    expect(pickBestWorst("best=A,worst=D", "best", "C")).toBe("best=C,worst=D");
  });
});

describe("a complete answer", () => {
  it("single: any pick, as before", () => {
    expect(isMcqAnswerComplete("single", KEYS, "B")).toBe(true);
    expect(isMcqAnswerComplete("single", KEYS, " ")).toBe(false);
  });
  it("rate_all: every option rated", () => {
    expect(isMcqAnswerComplete("rate_all", KEYS, "A=1,B=5,C=3")).toBe(false);
    expect(isMcqAnswerComplete("rate_all", KEYS, "A=1,B=5,C=3,D=2")).toBe(true);
  });
  it("best_worst: two different known options", () => {
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=B")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=Z")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=A")).toBe(true);
  });
});

describe("derived keys", () => {
  it("places a 0-100 score on the 1-5 scale", () => {
    expect([0, 12, 13, 37, 38, 60, 62, 63, 87, 88, 100].map(keyRating)).toEqual([1, 1, 2, 2, 3, 3, 3, 4, 4, 5, 5]);
  });
  it("credits a rating by its distance from the key", () => {
    expect([5, 4, 3, 2, 1].map((r) => ratingCredit(r, 5))).toEqual([100, 60, 20, 0, 0]);
  });
  it("finds the unique lowest option as the worst", () => {
    expect(worstOption(graded)?.key).toBe("A");
    expect(worstOption(graded.map((o) => (o.key === "D" ? { ...o, score: 0 } : o)))).toBeNull();
  });
});

describe("grading", () => {
  it("single grades exactly like before (graded and legacy keys)", () => {
    for (const k of ["A", "B", "C", "D", "", "Z"]) expect(gradeResponse("single", graded, k)).toBe(gradeMcq(graded, k || null));
    for (const k of ["A", "B", "C"]) expect(gradeResponse("single", legacy, k)).toBe(gradeMcq(legacy, k));
    expect(gradeResponse("single", graded, null)).toBe(0);
  });

  it("rate_all: matching every key rating scores 100", () => {
    // keys: A 0 -> 1, B 100 -> 5, C 60 -> 3, D 20 -> 2
    expect(gradeResponse("rate_all", graded, "A=1,B=5,C=3,D=2")).toBe(100);
  });
  it("rate_all: one step off everywhere scores 60, a flat answer scores low", () => {
    expect(gradeResponse("rate_all", graded, "A=2,B=4,C=4,D=3")).toBe(60);
    // A 3 vs 1 -> 20, B 3 vs 5 -> 20, C 3 vs 3 -> 100, D 3 vs 2 -> 60
    expect(gradeResponse("rate_all", graded, "A=3,B=3,C=3,D=3")).toBe(50);
    expect(gradeResponse("rate_all", graded, "A=5,B=1,C=5,D=5")).toBe(5);
  });
  it("rate_all: unrated options earn nothing", () => {
    expect(gradeResponse("rate_all", graded, "B=5")).toBe(25);
    expect(gradeResponse("rate_all", graded, "")).toBe(0);
  });

  it("best_worst: both right scores 100, both reversed 0", () => {
    expect(gradeResponse("best_worst", graded, "best=B,worst=A")).toBe(100);
    expect(gradeResponse("best_worst", graded, "best=A,worst=B")).toBe(0);
  });
  it("best_worst: partial picks earn partial credit", () => {
    // best C = 60; worst D: (100-20)/(100-0) = 80 -> (60+80)/2 = 70
    expect(gradeResponse("best_worst", graded, "best=C,worst=D")).toBe(70);
    expect(gradeResponse("best_worst", graded, "best=B")).toBe(50);
    expect(gradeResponse("best_worst", graded, "worst=A")).toBe(50);
    expect(gradeResponse("best_worst", graded, "best=B,worst=B")).toBe(50);
    expect(gradeResponse("best_worst", graded, "")).toBe(0);
  });
});

describe("rationales and staff view", () => {
  it("rationales never give away the key", () => {
    const r1 = formatRationale("rate_all", KEYS, "A=2,B=4", 30);
    expect(r1).toBe("Rated 2 of 4 options; scored against the answer key.");
    const r2 = formatRationale("best_worst", KEYS, "best=C,worst=D", 70);
    expect(r2).toContain("Picked C as most effective and D as least effective");
    expect(r2).not.toMatch(/\bB\b|\bA\b/);
  });

  it("describes ratings and picks next to the key", () => {
    const rate = describeResponse("rate_all", graded, "A=1,B=4");
    expect(rate.map((l) => [l.key, l.picked, l.keyed, l.match])).toEqual([
      ["A", "1", "1", true],
      ["B", "4", "5", false],
      ["C", "–", "3", false],
      ["D", "–", "2", false],
    ]);
    const bw = describeResponse("best_worst", graded, "best=B,worst=D");
    expect(bw.map((l) => [l.key, l.picked, l.keyed, l.match])).toEqual([
      ["A", "", "worst", false],
      ["B", "best", "best", true],
      ["C", "", "", false],
      ["D", "worst", "", false],
    ]);
    expect(describeResponse("single", graded, "B")).toEqual([]);
  });
});

describe("publish rules for the formats", () => {
  it("single adds nothing", () => {
    expect(formatKeyProblem("single", legacy)).toBeNull();
  });
  it("needs three options, each with a score", () => {
    expect(formatKeyProblem("rate_all", graded)).toBeNull();
    expect(formatKeyProblem("rate_all", graded.slice(0, 2))).toMatch(/at least 3/);
    expect(formatKeyProblem("rate_all", legacy)).toMatch(/own score/);
  });
  it("best_worst needs one uniquely lowest option", () => {
    expect(formatKeyProblem("best_worst", graded)).toBeNull();
    expect(formatKeyProblem("best_worst", graded.map((o) => (o.key === "D" ? { ...o, score: 0 } : o)))).toMatch(/lower than all/);
  });

  it("the checklist blocks a broken best-and-worst item and stays unchanged for single-only tests", () => {
    const tie = graded.map((o) => (o.key === "D" ? { ...o, score: 0 } : o));
    const section = (q: { question_type: string; options: typeof graded; response_format?: string | null }[]) => ({ target_score: 70, questions: q });
    const singleOnly = publishChecks({ sections: [section([{ question_type: "mcq", options: tie }])] });
    expect(singleOnly.map((c) => c.label).some((l) => /best-and-worst/.test(l))).toBe(false);
    const broken = publishChecks({ sections: [section([{ question_type: "mcq", options: tie, response_format: "best_worst" }])] });
    const check = broken.find((c) => /best-and-worst/.test(c.label))!;
    expect(check.ok).toBe(false);
    expect(check.blocking).toBe(true);
    const sound = publishChecks({ sections: [section([{ question_type: "mcq", options: graded, response_format: "best_worst" }])] });
    expect(sound.find((c) => /best-and-worst/.test(c.label))!.ok).toBe(true);
  });
});

describe("bulk inserts", () => {
  it("leaves the column out when every row is single", () => {
    const rows = withFormatColumn([{ a: 1, response_format: "single" }, { a: 2, response_format: null }]);
    expect(rows).toEqual([{ a: 1 }, { a: 2 }]);
  });
  it("gives every row a format when one row needs it", () => {
    const rows = withFormatColumn([{ a: 1, response_format: null }, { a: 2, response_format: "rate_all" }]);
    expect(rows).toEqual([
      { a: 1, response_format: "single" },
      { a: 2, response_format: "rate_all" },
    ]);
  });
});

describe("generation with formats", () => {
  const base = () => [
    { text: "Meet both team leads today and agree one shared plan", score: 100, rationale: "Best." },
    { text: "Ask finance for the full figures before you decide it", score: 60, failure_type: "near_miss", rationale: "Close." },
    { text: "Let the two teams settle the priority between them now", score: 20, failure_type: "abdication", rationale: "Leaves it." },
    { text: "Move the deadline yourself and tell the client after it", score: 0, failure_type: "rule_breach", rationale: "Bends a rule." },
  ];
  const STEM = "Two team leads disagree about which release goes first. Which response is the most effective, and which is the least effective?";
  const run = (format: unknown, options = base()) =>
    validateGenerated({ sections: [{ competencyCode: "C1", questions: [{ type: "mcq", prompt: STEM, format, options }] }] });

  it("keeps a valid format and leaves single out", () => {
    expect(run("best_worst").assessment.sections[0].questions[0].format).toBe("best_worst");
    expect(run("rate_all").assessment.sections[0].questions[0].format).toBe("rate_all");
    expect(run("single").assessment.sections[0].questions[0].format).toBeUndefined();
    expect(run("rating").assessment.sections[0].questions[0].format).toBeUndefined();
  });

  it("drops a best-and-worst item with no single lowest option", () => {
    const tie = base().map((o) => (o.score === 20 ? { ...o, score: 0 } : o));
    const { report } = run("best_worst", tie);
    expect(report.droppedQuestions).toBe(1);
    expect(report.droppedReasons[0]).toMatch(/best-and-worst/);
  });

  const options: GenerationOptions = { language: "en", level: "manager", purpose: "hiring", questionTotal: 14, mix: "balanced", context: [] };
  it("asks for formats only when the reviewer chose mixed", () => {
    expect(systemInstructions(3, options)).not.toContain("ANSWER FORMATS");
    expect(systemInstructions(3, { ...options, answerFormats: "single" })).not.toContain('"format"');
    const mixed = systemInstructions(3, { ...options, answerFormats: "mixed" });
    expect(mixed).toContain("ANSWER FORMATS");
    expect(mixed).toContain('"format"?: "single" | "rate_all" | "best_worst"');
  });

  it("gives a rate-every-option item a minute more", () => {
    expect(timeLimitFor([{ type: "mcq" }, { type: "mcq" }, { type: "mcq" }, { type: "mcq" }, { type: "mcq" }])).toBe(20);
    expect(timeLimitFor([{ type: "mcq", format: "rate_all" }, { type: "mcq", format: "best_worst" }, { type: "text" }, { type: "text" }])).toBe(25);
  });
});
