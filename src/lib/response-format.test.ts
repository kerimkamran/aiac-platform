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
  defaultFormatFor,
  pearson,
  resolveFormat,
  responseFormatOf,
  setRating,
  withFormatColumn,
  worstOption,
  type ResponseFormat,
  newQuestionFormat,
} from "./response-format";
import { gradeMcq } from "./answer-key";
import { publishChecks } from "./publish-checks";
import { formatRules, systemInstructions, validateGenerated, type GenerationOptions } from "./generation";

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
  it("defaults from the level: best and worst at entry, rate every option above", () => {
    expect(defaultFormatFor("entry")).toBe("best_worst");
    for (const l of ["senior", "manager", "director", "c_level"] as const) expect(defaultFormatFor(l)).toBe("rate_all");
    expect(resolveFormat("", "entry")).toBe("best_worst");
    expect(resolveFormat(null, "manager")).toBe("rate_all");
    expect(resolveFormat("single", "manager")).toBe("single");
    expect(resolveFormat("best_worst", "c_level")).toBe("best_worst");
  });
});

describe("answer encoding", () => {
  it("round-trips ratings in letter order and skips bad parts", () => {
    expect(encodeRatings({ C: 3, A: 4 })).toBe("A=4,C=3");
    expect(parseRatings("A=4,B=5,c=2,D=x,E=,=3,F=0")).toEqual({ A: 4, C: 2 });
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
    expect(parseBestWorst(b)).toEqual({ best: "B", worst: null });
    expect(pickBestWorst("best=A,worst=D", "best", "C")).toBe("best=C,worst=D");
  });

  it("never clears the other pick silently (arrow keys through the best picks)", () => {
    // Moving best down A -> B -> C while worst is C: C is refused, worst stays.
    let v = "best=A,worst=C";
    v = pickBestWorst(v, "best", "B");
    expect(v).toBe("best=B,worst=C");
    v = pickBestWorst(v, "best", "C");
    expect(v).toBe("best=B,worst=C");
    expect(pickBestWorst("best=B,worst=C", "worst", "B")).toBe("best=B,worst=C");
  });
});

describe("a complete answer", () => {
  it("single: any pick, as before", () => {
    expect(isMcqAnswerComplete("single", KEYS, "B")).toBe(true);
    expect(isMcqAnswerComplete("single", KEYS, " ")).toBe(false);
  });
  it("rate_all: every option rated", () => {
    expect(isMcqAnswerComplete("rate_all", KEYS, "A=1,B=4,C=3")).toBe(false);
    expect(isMcqAnswerComplete("rate_all", KEYS, "A=1,B=4,C=3,D=2")).toBe(true);
  });
  it("best_worst: two different known options", () => {
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=B")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=Z")).toBe(false);
    expect(isMcqAnswerComplete("best_worst", KEYS, "best=B,worst=A")).toBe(true);
  });
});

describe("derived keys", () => {
  it("places a 0-100 score on the 4-point scale", () => {
    expect([0, 24, 25, 49, 50, 74, 75, 100].map(keyRating)).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
  });
  it("computes Pearson correlation, null without spread", () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(pearson([2, 2, 2], [1, 2, 3])).toBeNull();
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

  // Key ratings: A 0 -> 1, B 100 -> 4, C 60 -> 3, D 20 -> 1.
  it("rate_all: matching every key rating scores 100", () => {
    expect(gradeResponse("rate_all", graded, "A=1,B=4,C=3,D=1")).toBe(100);
  });
  it("rate_all: the same rating on every option scores 0", () => {
    for (const r of [1, 2, 3, 4]) expect(gradeResponse("rate_all", graded, `A=${r},B=${r},C=${r},D=${r}`)).toBe(0);
  });
  it("rate_all: leaving options blank and rating the rest the same also scores 0", () => {
    // Before the fix "A=2,B=2,C=2" earned 25 from the distance part.
    expect(gradeResponse("rate_all", graded, "A=2,B=2,C=2")).toBe(0);
    expect(gradeResponse("rate_all", graded, "B=4,C=4")).toBe(0);
    // One rating alone is not a pattern: it keeps its distance credit.
    expect(gradeResponse("rate_all", graded, "B=4")).toBe(13);
    // Two different ratings with one blank still earn distance credit.
    expect(gradeResponse("rate_all", graded, "A=1,B=4,C=3")).toBe(38);
  });
  it("rate_all: the right order one step off scores well; a reversed answer near nothing", () => {
    // distance 1 -> 66.7; pearson((2,3,4,2),(1,4,3,1)) = 0.754 -> 75.4.
    expect(gradeResponse("rate_all", graded, "A=2,B=3,C=4,D=2")).toBe(71);
    // distance 2.5 -> 16.7; negative correlation -> 0.
    expect(gradeResponse("rate_all", graded, "A=4,B=1,C=2,D=4")).toBe(8);
  });
  it("rate_all: a missing rating counts the full distance and drops the pattern part", () => {
    // distances 3, 0, 3, 3 -> 2.25 -> 25, halved.
    expect(gradeResponse("rate_all", graded, "B=4")).toBe(13);
    expect(gradeResponse("rate_all", graded, "A=1,B=4,C=3")).toBe(38);
    expect(gradeResponse("rate_all", graded, "")).toBe(0);
  });

  it("best_worst: both right scores 100, both reversed 0", () => {
    expect(gradeResponse("best_worst", graded, "best=B,worst=A")).toBe(100);
    expect(gradeResponse("best_worst", graded, "best=A,worst=B")).toBe(0);
  });
  it("best_worst: partial picks earn partial credit", () => {
    // best C = 60; worst D: (100-20)/(100-0) = 80 -> 30 + 40 = 70
    expect(gradeResponse("best_worst", graded, "best=C,worst=D")).toBe(70);
    expect(gradeResponse("best_worst", graded, "best=B")).toBe(50);
    expect(gradeResponse("best_worst", graded, "worst=A")).toBe(50);
    expect(gradeResponse("best_worst", graded, "")).toBe(0);
  });
  it("best_worst: the same option for both earns 0", () => {
    expect(gradeResponse("best_worst", graded, "best=B,worst=B")).toBe(0);
  });
  it("best_worst: worst credit is 0 when every option scores the same", () => {
    const flat = graded.map((o) => ({ ...o, score: 50 }));
    expect(gradeResponse("best_worst", flat, "best=B,worst=A")).toBe(25);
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
    const rate = describeResponse("rate_all", graded, "A=1,B=3");
    expect(rate.map((l) => [l.key, l.picked, l.keyed, l.match])).toEqual([
      ["A", "1", "1", true],
      ["B", "3", "4", false],
      ["C", "–", "3", false],
      ["D", "–", "1", false],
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
  it("needs four options, each with a score", () => {
    expect(formatKeyProblem("rate_all", graded)).toBeNull();
    expect(formatKeyProblem("best_worst", graded.slice(0, 3))).toMatch(/at least 4/);
    expect(formatKeyProblem("rate_all", graded.slice(0, 3))).toMatch(/at least 4/);
    expect(formatKeyProblem("rate_all", [...legacy, { key: "D", text: "Four" }])).toMatch(/own score/);
  });
  it("rate_all needs a stretched key: one option keyed 4 and one keyed 1", () => {
    const noBottom = graded.map((o) => (o.key === "A" ? { ...o, score: 30 } : o.key === "D" ? { ...o, score: 25 } : o));
    expect(formatKeyProblem("rate_all", noBottom)).toMatch(/24 or less/);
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
  const run = (format: ResponseFormat, options = base()) =>
    validateGenerated({ sections: [{ competencyCode: "C1", questions: [{ type: "mcq", prompt: STEM, options }] }] }, format);

  it("gives every multiple-choice item the draft's format", () => {
    expect(run("best_worst").assessment.sections[0].questions[0].format).toBe("best_worst");
    expect(run("rate_all").assessment.sections[0].questions[0].format).toBe("rate_all");
    expect(run("single").assessment.sections[0].questions[0].format).toBeUndefined();
    expect(validateGenerated({ sections: [{ competencyCode: "C1", questions: [{ type: "mcq", prompt: STEM, options: base() }] }] }).assessment.sections[0].questions[0].format).toBeUndefined();
  });

  it("drops a best-and-worst item with no single lowest option", () => {
    const tie = base().map((o) => (o.score === 20 ? { ...o, score: 0 } : o));
    const { report } = run("best_worst", tie);
    expect(report.droppedQuestions).toBe(1);
    expect(report.droppedReasons[0]).toMatch(/best-and-worst/);
  });

  it("drops a rate-every-option item whose key is not stretched", () => {
    const flat = base().map((o) => (o.score === 0 ? { ...o, score: 25 } : o.score === 20 ? { ...o, score: 30 } : o));
    const { report } = run("rate_all", flat);
    expect(report.droppedQuestions).toBe(1);
    expect(report.droppedReasons[0]).toMatch(/rate-every-option/);
  });

  const options: GenerationOptions = { language: "en", level: "manager", purpose: "hiring", questionTotal: 14, mix: "balanced", context: [] };
  it("adds the format's rules to the prompt", () => {
    expect(systemInstructions(3, options)).not.toContain("ANSWER FORMAT");
    expect(systemInstructions(3, { ...options, answerFormat: "single" })).not.toContain("ANSWER FORMAT");
    const rate = systemInstructions(3, { ...options, answerFormat: "rate_all" });
    expect(rate).toContain(formatRules("rate_all"));
    expect(rate).toContain("counterproductive");
    expect(systemInstructions(3, { ...options, answerFormat: "best_worst" })).toContain(formatRules("best_worst"));
  });
});

describe("the format of a hand-added question", () => {
  it("uses the format the draft was generated with", () => {
    expect(newQuestionFormat({ chosen: "single", level: "manager", existing: ["rate_all"] })).toBe("single");
    expect(newQuestionFormat({ chosen: "best_worst", level: "c_level" })).toBe("best_worst");
  });
  it("else the most common format among the draft's multiple-choice questions", () => {
    expect(newQuestionFormat({ chosen: undefined, level: "manager", existing: [null, null, "rate_all"] })).toBe("single");
    expect(newQuestionFormat({ level: null, existing: ["best_worst", "best_worst", "rate_all"] })).toBe("best_worst");
    // A tie goes to the level's default.
    expect(newQuestionFormat({ level: "entry", existing: ["rate_all", "best_worst"] })).toBe("best_worst");
  });
  it("else the level's default, and Pick the best only when nothing is known", () => {
    expect(newQuestionFormat({ level: "entry", existing: [] })).toBe("best_worst");
    expect(newQuestionFormat({ level: "director" })).toBe("rate_all");
    expect(newQuestionFormat({ chosen: "nonsense", level: null, existing: [] })).toBe("single");
  });
});
