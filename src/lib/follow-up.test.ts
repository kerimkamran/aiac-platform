import { describe, expect, it } from "vitest";
import { followUpKey, followUpSystem, followUpUser, parseFollowUp, scoredPair, wordCount } from "@/lib/follow-up";

describe("follow-up questions", () => {
  it("asks in the test's language and treats the answer as data", () => {
    expect(followUpSystem("az")).toContain("Azerbaijani");
    expect(followUpSystem(null)).toContain("English");
    expect(followUpUser("Q?", "My answer")).toContain("<<<CANDIDATE ANSWER>>>\nMy answer");
  });
  it("accepts one short question only", () => {
    expect(parseFollowUp({ follow_up: "You chose to delay the launch. What would you tell the client who was promised March?" })).toMatch(/\?$/);
    expect(parseFollowUp({ follow_up: "Good answer." })).toBeNull();
    expect(parseFollowUp({ follow_up: `${"x".repeat(700)}?` })).toBeNull();
    expect(parseFollowUp(null)).toBeNull();
  });
  it("scores both answers together", () => {
    const pair = scoredPair("Q?", "First.", { prompt: "Why?", answer: "Because." });
    expect(pair.prompt).toContain("follow-up question about their own answer: Why?");
    expect(pair.answer).toBe("First.\n\n[Answer to the follow-up question: Why?]\nBecause.");
    expect(scoredPair("Q?", "First.", undefined)).toEqual({ prompt: "Q?", answer: "First." });
    expect(scoredPair("Q?", "First.", { prompt: "Why?", answer: " " }).answer).toContain("(no answer)");
  });
  it("counts words and keys the answer", () => {
    expect(wordCount("  one two\nthree ")).toBe(3);
    expect(followUpKey("abc")).toBe("fu_abc");
  });
});

import { withFollowUpTime } from "@/lib/time-estimate";
describe("follow-up time", () => {
  it("adds about three minutes per open question, rounded to five", () => {
    expect(withFollowUpTime(40, 0)).toBe(40);
    expect(withFollowUpTime(40, 3)).toBe(50);
    expect(withFollowUpTime(40, 4)).toBe(55);
  });
});
