import { describe, expect, it } from "vitest";
import {
  followsSuggestion,
  itemSeconds,
  manualAfterSave,
  suggestedTimeMinutes,
  timedQuestionFromRow,
  wordCount,
  type TimedQuestion,
} from "./time-estimate";

const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");
const mcq = (promptWords: number, optionWords: number[], format?: string): TimedQuestion => ({
  type: "mcq",
  prompt: words(promptWords),
  options: optionWords.map((n) => ({ text: words(n) })),
  format,
});

describe("wordCount", () => {
  it("counts words split by any whitespace", () => {
    expect(wordCount("  one two\nthree\tfour ")).toBe(4);
    expect(wordCount("")).toBe(0);
    expect(wordCount(null)).toBe(0);
    expect(wordCount("Komanda üzvü   gecikir")).toBe(3);
  });
});

describe("itemSeconds", () => {
  it("reads scenario and options at 200 words a minute, then adds thinking per format", () => {
    // 160 + 4 x 10 = 200 words = 60 s of reading.
    expect(itemSeconds(mcq(160, [10, 10, 10, 10]), "senior")).toBe(60 + 45);
    expect(itemSeconds(mcq(160, [10, 10, 10, 10], "single"), "senior")).toBe(60 + 45);
    expect(itemSeconds(mcq(160, [10, 10, 10, 10], "best_worst"), "entry")).toBe(60 + 75);
    expect(itemSeconds(mcq(160, [10, 10, 10, 10], "rate_all"), "senior")).toBe(60 + 105);
  });

  it("gives an open answer 5 minutes, 7 at manager level and above", () => {
    const open: TimedQuestion = { type: "text", prompt: words(100) };
    expect(itemSeconds(open, "entry")).toBe(30 + 300);
    expect(itemSeconds(open, "senior")).toBe(30 + 300);
    expect(itemSeconds(open, null)).toBe(30 + 300);
    expect(itemSeconds(open, "manager")).toBe(30 + 420);
    expect(itemSeconds(open, "director")).toBe(30 + 420);
    expect(itemSeconds(open, "c_level")).toBe(30 + 420);
  });

  it("ignores options on an open question and an unknown format counts as single", () => {
    expect(itemSeconds({ type: "text", prompt: words(0), options: [{ text: words(200) }] }, "entry")).toBe(300);
    expect(itemSeconds(mcq(0, [], "ranking"), "entry")).toBe(45);
  });
});

describe("suggestedTimeMinutes", () => {
  it("rounds the total up to the next 5 minutes", () => {
    // 10 rate_all items of 200 words: 10 x 165 s = 27.5 min → 30.
    expect(suggestedTimeMinutes(Array.from({ length: 10 }, () => mcq(160, [10, 10, 10, 10], "rate_all")), "senior")).toBe(30);
    // Exactly 20 minutes stays 20: 4 open items of 0 words at 300 s.
    expect(suggestedTimeMinutes(Array.from({ length: 4 }, () => ({ type: "text", prompt: "" })), "entry")).toBe(20);
    // Any time past a step moves to the next one (20 min + 45 s → 25).
    expect(suggestedTimeMinutes([...Array.from({ length: 4 }, () => ({ type: "text", prompt: "" })), mcq(0, [])], "entry")).toBe(25);
  });

  it("is shorter than the old 4/8-minute rule for a typical test", () => {
    // 12 best_worst items of ~180 words plus 3 open items at entry level.
    const qs = [...Array.from({ length: 12 }, () => mcq(140, [10, 10, 10, 10], "best_worst")), ...Array.from({ length: 3 }, () => ({ type: "text", prompt: words(80) }))];
    const old = 12 * 4 + 3 * 8;
    const suggested = suggestedTimeMinutes(qs, "entry");
    expect(suggested).toBe(45); // 12 x 129 s + 3 x 324 s = 2520 s = 42 min → 45
    expect(suggested).toBeLessThan(old);
  });

  it("never goes under 5 or over 480 minutes", () => {
    expect(suggestedTimeMinutes([], "entry")).toBe(5);
    expect(suggestedTimeMinutes([mcq(5, [1, 1])], "entry")).toBe(5);
    expect(suggestedTimeMinutes(Array.from({ length: 200 }, () => ({ type: "text", prompt: "" })), "c_level")).toBe(480);
  });
});

describe("timedQuestionFromRow", () => {
  it("maps a stored question", () => {
    expect(timedQuestionFromRow({ question_type: "mcq", prompt: "p", options: [{ text: "a" }], response_format: "rate_all" })).toEqual({
      type: "mcq",
      prompt: "p",
      options: [{ text: "a" }],
      format: "rate_all",
    });
    expect(timedQuestionFromRow({ question_type: "text", prompt: null, options: "junk" })).toEqual({ type: "text", prompt: "", options: null, format: undefined });
  });
});

describe("followsSuggestion", () => {
  it("only an untouched draft follows the content", () => {
    expect(followsSuggestion({ status: "draft", time_limit_manual: false })).toBe(true);
    expect(followsSuggestion({ status: "draft", time_limit_manual: true })).toBe(false);
    expect(followsSuggestion({ status: "published", time_limit_manual: false })).toBe(false);
    // Before migration 0035 the flag is missing: never overwrite.
    expect(followsSuggestion({ status: "draft" })).toBe(false);
  });
});

describe("manualAfterSave", () => {
  it("keeps the flag when the limit did not change", () => {
    expect(manualAfterSave(40, 40, 35, true)).toBe(true);
    expect(manualAfterSave(35, 35, 35, false)).toBe(false);
  });
  it("marks a changed limit as set by hand unless it is the suggestion", () => {
    expect(manualAfterSave(35, 50, 35, false)).toBe(true);
    expect(manualAfterSave(60, 35, 35, true)).toBe(false);
  });
});
