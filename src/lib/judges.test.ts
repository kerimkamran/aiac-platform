import { describe, expect, it, vi } from "vitest";
import {
  NOTE_JUDGES_NONE,
  NOTE_JUDGES_NO_TIME,
  buildJudgePrompt,
  disputedCount,
  judgeEngineOrder,
  judgeResultOf,
  judgesAfterEdit,
  judgeSummary,
  keyBestIndex,
  panelVerdict,
  parseJudgeAnswer,
  runJudgePass,
  type JudgeVote,
} from "@/lib/judges";
import { qualityAfterEdit } from "@/lib/critic";
import { criticItem } from "@/lib/critic";
import type { GeneratedQuestion } from "@/lib/generation";

const opts = (best: number) =>
  [0, 1, 2, 3].map((i) => ({
    text: `Option ${i} with some detail`,
    score: i === best ? 100 : i === 1 ? 60 : 10,
    correct: i === best,
    rationale: "r",
  }));
const mcq = (best = 0): GeneratedQuestion => ({ type: "mcq", prompt: "Case. What should you do?", options: opts(best) });
const vote = (best: number, engine = "E"): JudgeVote => ({ engine, best, worst: null, reason: "" });
const answer = (picks: Record<string, string>) =>
  JSON.stringify({ items: Object.entries(picks).map(([id, best]) => ({ id, best, worst: "D", reason: "Because." })) });

describe("panel verdict", () => {
  it("needs two votes and a key", () => {
    expect(panelVerdict([vote(0)], 0)).toBe("unchecked");
    expect(panelVerdict([vote(0), vote(0)], null)).toBe("unchecked");
  });
  it("agree, split and disagree", () => {
    expect(panelVerdict([vote(0), vote(0), vote(0)], 0)).toBe("agree");
    expect(panelVerdict([vote(0), vote(0), vote(2)], 0)).toBe("split");
    expect(panelVerdict([vote(0), vote(2), vote(2)], 0)).toBe("disagree");
    expect(panelVerdict([vote(0), vote(2)], 0)).toBe("disagree");
  });
  it("finds the keyed best option", () => {
    expect(keyBestIndex(opts(2))).toBe(2);
    expect(keyBestIndex([{ score: 50 }, { score: 20 }])).toBeNull();
  });
});

describe("what the judges see", () => {
  it("never includes scores, rationales or failure types", () => {
    const item = criticItem("q1", { prompt: "Case", options: opts(0) });
    const prompt = buildJudgePrompt([item]);
    expect(prompt).not.toMatch(/100|rationale|score/i);
    expect(prompt).toContain("A. Option 0");
  });
  it("parses letters and ignores unknown ids", () => {
    const items = [criticItem("q1", { prompt: "Case", options: opts(0) })];
    const picks = parseJudgeAnswer({ items: [{ id: "q1", best: "c", worst: "C", reason: "x" }, { id: "zz", best: "A" }] }, items);
    expect(picks.get("q1")).toEqual({ best: 2, worst: null, reason: "x" });
    expect(picks.has("zz")).toBe(false);
  });
});

describe("runJudgePass", () => {
  const deps = (calls: ((s: string, u: string) => string)[]) => ({
    judges: calls.map((fn, i) => ({
      label: `J${i + 1}`,
      call: vi.fn(async (s: string, u: string) => ({ text: fn(s, u), usage: { model: "m" } })),
    })),
    level: "director" as const,
    elapsedMs: () => 0,
    nowIso: () => "t",
  });

  it("marks agreement and disagreement per item, keeping the critic result", async () => {
    const qs = [mcq(0), mcq(1)];
    qs[0].quality = { critic: { status: "passed", checked_at: "t" } };
    const d = deps([() => answer({ q1: "A", q2: "C" }), () => answer({ q1: "A", q2: "C" }), () => answer({ q1: "A", q2: "B" })]);
    const stats = await runJudgePass(qs, d);
    expect(stats).toMatchObject({ judged: 2, agree: 1, disagree: 1, calls: 3 });
    expect(qs[0].quality?.critic?.status).toBe("passed");
    expect(judgeResultOf(qs[0].quality)?.status).toBe("agree");
    expect(judgeResultOf(qs[1].quality)).toMatchObject({ status: "disagree", key_best: 1 });
    expect(disputedCount(qs)).toBe(1);
    expect(judgeSummary(qs)).toMatchObject({ agree: 1, disagree: 1 });
  });

  it("a failing judge leaves the others' votes", async () => {
    const qs = [mcq(0)];
    const d = deps([
      () => answer({ q1: "A" }),
      () => {
        throw new Error("down");
      },
      () => answer({ q1: "A" }),
    ]);
    await runJudgePass(qs, d);
    expect(judgeResultOf(qs[0].quality)).toMatchObject({ status: "agree" });
    expect(judgeResultOf(qs[0].quality)?.votes).toHaveLength(2);
  });

  it("no judges or no time leaves items unchecked", async () => {
    const a = [mcq()];
    await runJudgePass(a, { ...deps([]), judges: [] });
    expect(judgeResultOf(a[0].quality)).toMatchObject({ status: "unchecked", note: NOTE_JUDGES_NONE });
    const b = [mcq()];
    const d = deps([() => answer({ q1: "A" }), () => answer({ q1: "A" })]);
    await runJudgePass(b, { ...d, elapsedMs: () => 10_000_000 });
    expect(judgeResultOf(b[0].quality)).toMatchObject({ status: "unchecked", note: NOTE_JUDGES_NO_TIME });
    expect(d.judges[0].call).not.toHaveBeenCalled();
  });

  it("skips open questions", async () => {
    const qs: GeneratedQuestion[] = [{ type: "text", prompt: "Tell us" }];
    const stats = await runJudgePass(qs, deps([() => "{}", () => "{}"]));
    expect(stats.calls).toBe(0);
    expect(qs[0].quality).toBeUndefined();
  });
});

describe("engine order", () => {
  const e = (key: string, provider: string, extra: Record<string, unknown> = {}) => ({ key, provider, enabled: true, ...extra });
  it("one per other provider first, the writer last", () => {
    const order = judgeEngineOrder({ key: "claude", provider: "anthropic" }, [
      e("claude", "anthropic"),
      e("opus", "anthropic"),
      e("gpt", "openai"),
      e("gpt-mini", "openai"),
      e("gemini", "google"),
    ]);
    expect(order.slice(0, 2)).toEqual(["gpt", "gemini"]);
    expect(order.at(-1)).toBe("claude");
  });
  it("respects the context rule and switched-off engines", () => {
    const order = judgeEngineOrder(
      { key: "claude", provider: "anthropic" },
      [e("gpt", "openai", { allow_context: false }), e("gemini", "google", { allow_context: true }), e("old", "openai", { enabled: false })],
      { contextSent: true }
    );
    expect(order).toEqual(["gemini", "claude"]);
  });
});

describe("after an edit", () => {
  const stored = {
    critic: { status: "passed", checked_at: "t" },
    judges: { status: "disagree", votes: [vote(2), vote(2)], key_best: 0, checked_at: "t" },
  };
  it("a text change marks the votes stale", () => {
    expect(judgesAfterEdit(stored, true)).toMatchObject({ stale: true });
    expect(disputedCount([{ quality: qualityAfterEdit(stored, true) }])).toBe(0);
  });
  it("a key change alone works the verdict out again", () => {
    expect(judgesAfterEdit(stored, false, opts(2))).toMatchObject({ status: "agree", key_best: 2 });
    expect(qualityAfterEdit(stored, false, opts(2))).toMatchObject({ critic: { status: "passed" }, judges: { status: "agree" } });
  });
});
