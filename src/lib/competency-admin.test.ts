import { describe, expect, it } from "vitest";
import {
  byPriority,
  cleanCode,
  codeFromName,
  isTestType,
  parseIndicatorLines,
  parseSuggestions,
  priorityLine,
  priorityOf,
  rankByPriority,
  reorder,
  strategyBlock,
  suggestUser,
  MAX_INDICATORS_PER_LEVEL,
} from "./competency-admin";
import { buildUserPrompt, organisationBlock, systemInstructions } from "./generation";

const C = (id: string, name: string, category: string, priority = 2, sort_order = 0) => ({ id, name, category, priority, sort_order });

describe("codes", () => {
  it("makes an upper-case code from the name and keeps it unique", () => {
    expect(codeFromName("Customer Focus")).toBe("CUSTOMER_FOCUS");
    expect(codeFromName("Customer Focus", ["customer_focus"])).toBe("CUSTOMER_FOCUS_2");
    expect(codeFromName("Müştəri yönümlülük")).toMatch(/^[A-Z0-9_]+$/);
    expect(codeFromName("əə")).toBe("COMP");
  });
  it("cleans a typed code", () => {
    expect(cleanCode(" data-driven decisions ")).toBe("DATA_DRIVEN_DECISIONS");
  });
});

describe("indicators", () => {
  it("reads one per line, strips bullets, drops blanks and repeats", () => {
    expect(parseIndicatorLines("- Listens well\n\n• Listens well\n * Asks questions \nx")).toEqual(["Listens well", "Asks questions"]);
  });
  it("keeps at most the limit", () => {
    const many = Array.from({ length: 20 }, (_, i) => `Indicator ${i}`).join("\n");
    expect(parseIndicatorLines(many)).toHaveLength(MAX_INDICATORS_PER_LEVEL);
  });
});

describe("priority and order", () => {
  it("normalises priority", () => {
    expect(priorityOf("1")).toBe(1);
    expect(priorityOf(3)).toBe(3);
    expect(priorityOf("x")).toBe(2);
    expect(priorityOf(null)).toBe(2);
  });
  it("sorts high first, then the admin order, then name", () => {
    const list = [C("a", "Zeta", "Core", 2), C("b", "Alpha", "Core", 2), C("c", "Mid", "Core", 1, 20), C("d", "Low", "Core", 1, 10)];
    expect(list.sort(byPriority).map((c) => c.id)).toEqual(["d", "c", "b", "a"]);
  });
  it("moves within the same category and priority only", () => {
    const list = [C("a", "A", "Core", 2, 10), C("b", "B", "Core", 2, 20), C("c", "C", "Core", 1, 10), C("d", "D", "Leadership", 2, 5)];
    const ups = reorder(list, "b", "up");
    expect(ups).toEqual([
      { id: "b", sort_order: 10 },
      { id: "a", sort_order: 20 },
    ]);
    expect(reorder(list, "a", "up")).toEqual([]);
    expect(reorder(list, "c", "down")).toEqual([]);
  });
  it("falls back to a priority ranking without Leadership below manager", () => {
    const list = [C("l", "Lead", "Leadership", 1), C("f", "Func", "Functional", 1), C("c1", "Core1", "Core", 2), C("c0", "Core0", "Core", 1)];
    expect(rankByPriority(list, { max: 3, leadership: false }).map((c) => c.id)).toEqual(["c0", "f", "c1"]);
    expect(rankByPriority(list, { max: 4, leadership: true }).map((c) => c.id)).toEqual(["c0", "f", "l", "c1"]);
  });
});

describe("AI suggestions", () => {
  it("keeps known codes once, in the AI's order, up to max", () => {
    const data = { picks: [{ code: "b", reason: "Fits the strategy." }, { code: "X" }, { code: "A", reason: 5 }, { code: "B" }, { code: "C" }] };
    expect(parseSuggestions(data, ["A", "B", "C"], 2)).toEqual([
      { code: "B", reason: "Fits the strategy." },
      { code: "A", reason: "" },
    ]);
    expect(parseSuggestions("nonsense", ["A"], 3)).toEqual([]);
  });
  it("puts the strategy, test type and catalogue in the prompt", () => {
    const p = suggestUser({
      strategy: "Grow digital revenue",
      testType: "general",
      jobTitle: "",
      levelLabel: "Manager",
      purpose: "selection",
      max: 6,
      catalogue: [{ code: "CF", name: "Customer focus", category: "Core", priority: 1, description: "Puts customers first" }],
    });
    expect(p).toContain("Grow digital revenue");
    expect(p).toContain("General competency test");
    expect(p).toContain("CF | Customer focus | Core | priority High");
  });
  it("recognises test types", () => {
    expect(isTestType("general")).toBe(true);
    expect(isTestType("other")).toBe(false);
  });
});

describe("generation prompts", () => {
  const comp = { code: "CF", name: "Customer focus", category: "Core", description: "d", indicators: [], priority: 1 };
  const base = { language: "en" as const, level: "manager" as const, purpose: "hiring" as const, questionTotal: 4, mix: "balanced" as const, context: [] };

  it("adds the strategy and general-test rules only when asked", () => {
    expect(strategyBlock("")).toBe("");
    expect(organisationBlock({})).toBe("");
    const both = organisationBlock({ testType: "general", strategy: "Be the digital leader" });
    expect(both).toContain("GENERAL COMPETENCY TEST");
    expect(both).toContain("Be the digital leader");
    expect(systemInstructions(2, { ...base, strategy: "Be the digital leader" })).toContain("COMPANY STRATEGY");
  });

  it("marks high-priority competencies and leaves out the job title for a general test", () => {
    expect(priorityLine(1)).toContain("HIGH");
    expect(priorityLine(2)).toBe("");
    const general = buildUserPrompt([comp], { ...base, testType: "general", position: { title: "Ignored" } });
    expect(general).toContain("Test type: general competency test");
    expect(general).not.toContain("Job title: Ignored");
    expect(general).toContain("Priority: HIGH");
    const position = buildUserPrompt([comp], { ...base, position: { title: "Team lead" } });
    expect(position).toContain("Job title: Team lead");
  });
});
