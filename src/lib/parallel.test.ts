import { describe, expect, it } from "vitest";
import { parseParallel, type ParallelItem } from "@/lib/generation";
import { exposureCount, exposureState, retireAfterOf } from "@/lib/exposure";

const item: ParallelItem = {
  id: "q1",
  prompt: "Leyla's team missed two deadlines. What should you do?",
  options: [
    { text: "Meet her privately and agree a plan with a second engineer", score: 100 },
    { text: "Reassign the lead now and explain it as a workload change", score: 60, failure_type: "near_miss" },
    { text: "Start a formal process so standards look consistent to all", score: 10, failure_type: "premature_escalation" },
    { text: "Wait until the migration is over before raising anything", score: 20, failure_type: "abdication" },
  ],
};
const good = {
  id: "q1",
  prompt: "Murad's unit missed two audit dates. What should you do?",
  options: [
    "Talk with him one to one and pair him with a second analyst",
    "Move the audit lead now and call it a change in workload",
    "Open a formal review so the rules look the same for all",
    "Hold off on any talk until the audit has been completed",
  ],
  rationales: ["a", "b", "c", "d"],
};

describe("parallel versions", () => {
  it("accepts a rewrite that keeps the shape", () => {
    expect(parseParallel({ questions: [good] }, [item]).q1.options).toHaveLength(4);
  });
  it("rejects an unchanged prompt, a changed option count or a giveaway", () => {
    expect(parseParallel({ questions: [{ ...good, prompt: item.prompt }] }, [item]).q1).toBeUndefined();
    expect(parseParallel({ questions: [{ ...good, options: good.options.slice(0, 3) }] }, [item]).q1).toBeUndefined();
    const longKey = { ...good, options: [good.options[0] + " and then report every figure to the board in full detail", ...good.options.slice(1)] };
    expect(parseParallel({ questions: [longKey] }, [item]).q1).toBeUndefined();
  });
  it("ignores unknown ids and bad shapes", () => {
    expect(parseParallel({ questions: [{ ...good, id: "zz" }] }, [item])).toEqual({});
    expect(parseParallel(null, [item])).toEqual({});
  });
});

describe("exposure", () => {
  it("reads the limit with a safe default", () => {
    expect(retireAfterOf({ retire_after: 300 })).toBe(300);
    expect(retireAfterOf({ retire_after: 3 })).toBe(150);
    expect(retireAfterOf(null)).toBe(150);
  });
  it("counts started attempts and flags near and over", () => {
    expect(exposureCount([{ status: "invited" }, { status: "submitted" }, { status: "in_progress" }])).toBe(2);
    expect(exposureState(10, 150)).toBe("fresh");
    expect(exposureState(120, 150)).toBe("near");
    expect(exposureState(150, 150)).toBe("over");
  });
});
