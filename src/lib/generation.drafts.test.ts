import { describe, expect, it } from "vitest";
import { optionDraftingRules, optionDraftsFor, pickBestFour, systemInstructions, validateGenerated, type GeneratedOption } from "@/lib/generation";

const o = (text: string, score: number, failure_type?: string): GeneratedOption =>
  ({ text, score, correct: score === 100, failure_type, rationale: "Reason." }) as GeneratedOption;

// Six drafted options of similar length: one best, two runner-ups, three weak.
const drafted = [
  o("Agree a two-week pilot with the regional team and report the figures", 100),
  o("Approve the rollout now and review the figures at quarter end meeting", 55, "near_miss"),
  o("Ask finance to confirm the figures before agreeing any rollout at all", 68, "premature_escalation"),
  o("Leave the decision to the regional head who knows the customers well", 20, "abdication"),
  o("Send a friendly note to the team thanking them for their hard work", 10, "caring_sounding_trap"),
  o("Copy last year's plan so the team can start without any more delay", 15, "surface_trap"),
];

describe("option drafting", () => {
  it("drafts six options only at Ultimate", () => {
    expect(optionDraftsFor({ level: "c_level" })).toBe(6);
    expect(optionDraftsFor({ level: "manager", difficulty: "advanced" })).toBe(4);
    expect(optionDraftingRules(4)).toBe("");
    expect(optionDraftingRules(6)).toContain("Write 6 candidate options");
  });

  it("the Ultimate prompt asks for the drafts", () => {
    const sys = systemInstructions(3, { language: "en", level: "c_level", purpose: "hiring", questionTotal: 10, mix: "balanced", context: [] });
    expect(sys).toContain("OPTION DRAFTING");
  });

  it("keeps the best, the strongest runner-up and two weak options of different types", () => {
    const four = pickBestFour(drafted, "single")!;
    expect(four).toHaveLength(4);
    expect(four.filter((x) => x.score === 100)).toHaveLength(1);
    expect(four.find((x) => x.score && x.score >= 50 && x.score < 100)?.score).toBe(68);
    const weak = four.filter((x) => (x.score ?? 0) <= 30);
    expect(weak).toHaveLength(2);
    expect(new Set(weak.map((x) => x.failure_type)).size).toBe(2);
  });

  it("returns null when no four pass", () => {
    // No runner-up among the drafts: every set of four lacks the 50-70 option.
    expect(pickBestFour([o("a", 100), o("b", 10, "abdication"), o("c", 10, "near_miss"), o("d", 15, "surface_trap"), o("e", 20, "rule_breach")], "single")).toBeNull();
  });

  it("validateGenerated accepts drafts only when asked for them", () => {
    const data = { sections: [{ competencyCode: "C1", questions: [{ type: "mcq", prompt: "Case. What should you do?", options: drafted }] }] };
    expect(validateGenerated(data, "single").assessment.sections).toHaveLength(0);
    const { assessment } = validateGenerated(data, "single", 6);
    expect(assessment.sections[0].questions[0].options).toHaveLength(4);
  });
});
