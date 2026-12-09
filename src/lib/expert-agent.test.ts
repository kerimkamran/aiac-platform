import { describe, expect, it } from "vitest";
import { MAX_GOLD, addGold, agentPromptBlock, goldExamplesOf, goldForPrompt, removeGold, type GoldExample } from "@/lib/expert-agent";
import { systemInstructions } from "@/lib/generation";

const g = (id: string, level: GoldExample["level"] = "manager"): GoldExample => ({
  question_id: id,
  level,
  competency: "Decision making",
  prompt: `Case ${id}. What should you do?`,
  options: [
    { text: "Best", score: 100 },
    { text: "Runner", score: 60, failure_type: "near_miss" },
  ],
  added_at: "2026-12-09",
});

describe("gold examples", () => {
  it("reads stored values and drops malformed ones", () => {
    expect(goldExamplesOf([g("a"), { question_id: 1 }, { question_id: "b", prompt: "x", options: [{ text: "only one", score: 1 }] }])).toHaveLength(1);
    expect(goldExamplesOf(null)).toEqual([]);
  });
  it("adds newest first, replaces the same question and keeps at most the limit", () => {
    let list: GoldExample[] = [];
    for (let i = 0; i < MAX_GOLD + 3; i++) list = addGold(list, g(`q${i}`));
    expect(list).toHaveLength(MAX_GOLD);
    expect(list[0].question_id).toBe(`q${MAX_GOLD + 2}`);
    expect(addGold(list, g("q14", "director")).filter((x) => x.question_id === "q14")).toHaveLength(1);
    expect(removeGold(list, "q14").some((x) => x.question_id === "q14")).toBe(false);
  });
  it("prefers the target level and sends at most three", () => {
    const picked = goldForPrompt([g("a", "manager"), g("b", "c_level"), g("c", "c_level"), g("d", "manager")], "c_level");
    expect(picked.map((x) => x.question_id)).toEqual(["b", "c", "a"]);
  });
});

describe("prompt block", () => {
  it("is empty with no active version", () => {
    expect(agentPromptBlock(null, "manager")).toBe("");
    expect(agentPromptBlock({ additions: " ", gold: [] }, "manager")).toBe("");
  });
  it("carries the house standard and the gold examples into the writer prompt", () => {
    const sys = systemInstructions(3, {
      language: "en",
      level: "manager",
      purpose: "hiring",
      questionTotal: 9,
      mix: "balanced",
      context: [],
      agent: { additions: "- Use retail cases.", gold: [g("a")] },
    });
    expect(sys).toContain("HOUSE STANDARD FROM THE SUPER ADMIN");
    expect(sys).toContain("- Use retail cases.");
    expect(sys).toContain("GOLD EXAMPLE 1");
    expect(sys).toContain("NEVER reuse their scenario");
  });
});
