import { describe, expect, it } from "vitest";
import { DIFFICULTY_KEYS, DIFFICULTY_RULES, defaultDifficultyFor, isDifficulty, resolveDifficulty } from "./difficulty";
import { LEVEL_KEYS, LEVEL_DEMANDS, levelDemandLines } from "./levels";
import {
  DILEMMA_RULES,
  GRADED_KEY_RULES,
  difficultyOf,
  levelAndDifficultyBlock,
  systemInstructions,
  type GenerationOptions,
} from "./generation";

const base: GenerationOptions = { language: "en", level: "manager", purpose: "hiring", questionTotal: 14, mix: "balanced", context: [] };

describe("difficulty defaults per level", () => {
  it("is Standard for Entry, Advanced for Senior to Director, Ultimate for C-level", () => {
    expect(defaultDifficultyFor("entry")).toBe("standard");
    expect(defaultDifficultyFor("senior")).toBe("advanced");
    expect(defaultDifficultyFor("manager")).toBe("advanced");
    expect(defaultDifficultyFor("director")).toBe("advanced");
    expect(defaultDifficultyFor("c_level")).toBe("ultimate");
  });
  it("has a default for every level", () => {
    for (const l of LEVEL_KEYS) expect(DIFFICULTY_KEYS).toContain(defaultDifficultyFor(l));
  });
  it("keeps a valid stored value and derives null or unknown values from the level", () => {
    expect(resolveDifficulty("ultimate", "entry")).toBe("ultimate");
    expect(resolveDifficulty(null, "entry")).toBe("standard");
    expect(resolveDifficulty(undefined, "c_level")).toBe("ultimate");
    expect(resolveDifficulty("impossible", "manager")).toBe("advanced");
  });
  it("recognises only the three settings", () => {
    expect(DIFFICULTY_KEYS.every(isDifficulty)).toBe(true);
    expect(isDifficulty("hard")).toBe(false);
    expect(isDifficulty(null)).toBe(false);
  });
  it("generation options fall back to the level's default", () => {
    expect(difficultyOf({ level: "entry" })).toBe("standard");
    expect(difficultyOf({ level: "entry", difficulty: "advanced" })).toBe("advanced");
  });
});

describe("the dilemma rules in the generation prompt", () => {
  const text = systemInstructions(3, base);
  it("asks for real dilemmas where every option is defensible and costly", () => {
    expect(text).toContain(DILEMMA_RULES);
    expect(DILEMMA_RULES).toMatch(/two legitimate goals are in conflict/);
    expect(DILEMMA_RULES).toMatch(/Every option is defensible/);
    expect(DILEMMA_RULES).toMatch(/carries a real cost/);
    expect(GRADED_KEY_RULES).toMatch(/Every option, the best included, carries a real cost/);
  });
  it("applies the section 5 cue rules", () => {
    expect(DILEMMA_RULES).toMatch(/not the longest/);
    expect(DILEMMA_RULES).toMatch(/Hedging/);
    expect(DILEMMA_RULES).toMatch(/collaborative option is WRONG because it delays a duty/);
    expect(DILEMMA_RULES).toMatch(/most ethical-sounding option does not always win/);
    expect(DILEMMA_RULES).toMatch(/Never key an option that breaks a rule/);
    expect(DILEMMA_RULES).toMatch(/"Get more information" is never the obvious best option/);
  });
  it("still keeps the answer format and the giveaway checks in the key rules", () => {
    expect(text).toContain("exactly 4 response options");
    expect(text).toContain("within about 15% of the same length");
  });
  it("is also part of the regeneration prompt builder block", () => {
    expect(levelAndDifficultyBlock(base)).toContain(DIFFICULTY_RULES.advanced);
  });
});

describe("level rules (section 7) in the prompt", () => {
  it("includes every dimension for the chosen level", () => {
    for (const level of LEVEL_KEYS) {
      const text = systemInstructions(3, { ...base, level });
      expect(text).toContain(levelDemandLines(level));
      const d = LEVEL_DEMANDS[level];
      for (const value of [d.timeHorizon, d.factors, d.stakeholders, d.ambiguity, d.information, d.stakes, d.ethics]) {
        expect(text).toContain(value);
      }
    }
  });
  it("scales with the level", () => {
    expect(systemInstructions(3, { ...base, level: "entry" })).toContain("3 months to 1 year");
    expect(systemInstructions(3, { ...base, level: "c_level" })).toContain("the board, a regulator, investors, the media and government");
  });
});

describe("difficulty rules in the prompt", () => {
  it("uses the level default when no difficulty is chosen", () => {
    expect(systemInstructions(3, { ...base, level: "entry" })).toContain("DIFFICULTY: STANDARD");
    expect(systemInstructions(3, { ...base, level: "manager" })).toContain("DIFFICULTY: ADVANCED");
    expect(systemInstructions(3, { ...base, level: "c_level" })).toContain("DIFFICULTY: ULTIMATE");
  });
  it("uses the chosen difficulty over the default, and only that one", () => {
    const text = systemInstructions(3, { ...base, level: "entry", difficulty: "ultimate" });
    expect(text).toContain("DIFFICULTY: ULTIMATE");
    expect(text).not.toContain("DIFFICULTY: STANDARD");
    expect(text).not.toContain("DIFFICULTY: ADVANCED");
  });
  it("asks Advanced and Ultimate cases for concrete figures or a constraint", () => {
    expect(DIFFICULTY_RULES.advanced).toMatch(/concrete figures/);
    expect(DIFFICULTY_RULES.advanced).toMatch(/hard constraint/);
    expect(DIFFICULTY_RULES.ultimate).toMatch(/concrete figures or a hard constraint/);
  });
  it("adds the Ultimate levers", () => {
    const u = DIFFICULTY_RULES.ultimate;
    expect(u).toMatch(/No clean option/);
    expect(u).toMatch(/separated by ONE decisive fact buried/);
    expect(u).toMatch(/at least four of these levers/);
    expect(u).toMatch(/The option that sounds right is wrong/);
    expect(u).toMatch(/Experts must still agree/);
  });
});
