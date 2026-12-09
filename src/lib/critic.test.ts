import { describe, expect, it, vi } from "vitest";
import {
  BUILDER_PAGE_MAX_DURATION_MS,
  CRITIC_SYSTEM,
  CRITIC_TIMEOUT_MS,
  MIN_CRITIC_TIMEOUT_MS,
  MIN_REWRITE_TIMEOUT_MS,
  NOTE_CRITIC_FAILED,
  NOTE_NO_TIME,
  NOTE_NO_TIME_REWRITE,
  NOTE_REWRITE_INVALID,
  buildCriticPrompt,
  buildRewritePrompt,
  criticEngineOrder,
  criticItem,
  criticResultOf,
  criticSummary,
  criticTimeoutMs,
  flaggedCount,
  isGuessable,
  mergeCriticStats,
  parseCriticAnswer,
  qualityAfterEdit,
  questionTextChanged,
  editedCount,
  rewriteTimeoutMs,
  runCriticPass,
  withQualityColumn,
  type CriticCall,
  type CriticDeps,
} from "./critic";
import { PAGE_MAX_DURATION_MS, RETRY_MARGIN_MS, runChunkedGeneration, type CompetencyForPrompt, type GeneratedQuestion } from "./generation";
import { publishChecks } from "./publish-checks";
import type { ResponseFormat } from "./response-format";

const usage = { model: "fake", inputTokens: 5, outputTokens: 7 };

// A valid graded item. Best is A (100), runner-up B (60), C (20), D lowest (0).
// Rationales and failure types carry markers that must never reach the critic.
const item = (prompt: string, format: ResponseFormat = "best_worst"): GeneratedQuestion => ({
  type: "mcq",
  prompt,
  format,
  options: [
    { text: "Ship the fix tonight and brief the client tomorrow", correct: true, score: 100, rationale: "SECRET-RATIONALE-best" },
    { text: "Hold the release until the audit team signs it off", score: 60, failure_type: "near_miss", rationale: "SECRET-RATIONALE-runner" },
    { text: "Ask the vendor to take over the incident queue now", score: 20, failure_type: "abdication", rationale: "SECRET-RATIONALE-weak" },
    { text: "Patch production quietly and skip the change record", score: 0, failure_type: "rule_breach", rationale: "SECRET-RATIONALE-worst" },
  ],
});

// A rewrite the validator accepts (same key shape, different wording).
const rewriteJson = (id: string) => ({
  id,
  type: "mcq",
  prompt: "The release is due tonight and the audit is open. What should you do?",
  options: [
    { text: "Release tonight with the fix and tell the client first", score: 100, rationale: "Best." },
    { text: "Delay the release until the auditors finish their review", score: 60, failure_type: "near_miss", rationale: "Close." },
    { text: "Hand the incident queue to the vendor for the evening", score: 20, failure_type: "abdication", rationale: "Weak." },
    { text: "Patch production directly and log the change next week", score: 0, failure_type: "rule_breach", rationale: "Wrong." },
  ],
});

const answer = (items: { id: string; best: string; worst: string; cue?: string }[]) =>
  JSON.stringify({ items: items.map((i) => ({ cue: "It is the most detailed response.", ...i })) });

function deps(over: Partial<CriticDeps> = {}): CriticDeps {
  return {
    critic: vi.fn<CriticCall>(async () => ({ text: answer([]), usage })),
    criticLabel: "Gemini",
    rewrite: null,
    elapsedMs: () => 0,
    nowIso: () => "2026-12-06T00:00:00.000Z",
    ...over,
  };
}

describe("the critic never sees the key", () => {
  it("copies only the prompt, option texts and format", () => {
    const q = item("Pick the response");
    const it = criticItem("q1", q);
    expect(Object.keys(it).sort()).toEqual(["format", "id", "options", "prompt"]);
    expect(it.options).toEqual(q.options!.map((o) => o.text));
  });

  it("leaves scores, correct flags, failure types and rationales out of both messages", () => {
    const items = [criticItem("q1", item("Case one")), criticItem("q2", item("Case two", "rate_all"))];
    const user = buildCriticPrompt(items);
    for (const text of [user, CRITIC_SYSTEM]) {
      expect(text).not.toMatch(/SECRET-RATIONALE/);
      expect(text).not.toMatch(/"?(score|correct|rationale|failure_type)"?\s*:/i);
      expect(text).not.toMatch(/near_miss|abdication|rule_breach/);
    }
    expect(user).toContain("A. Ship the fix tonight");
    expect(user).toContain("D. Patch production quietly");
  });

  it("the call made during a pass carries no key data", async () => {
    const critic = vi.fn<CriticCall>(async () => ({ text: answer([{ id: "q1", best: "B", worst: "C" }]), usage }));
    await runCriticPass([item("Case")], deps({ critic }));
    const [system, user] = critic.mock.calls[0];
    expect(`${system}\n${user}`).not.toMatch(/SECRET-RATIONALE|near_miss|"score"|"correct"/);
  });

  it("the rewrite (writer engine) does get the key it needs", () => {
    const q = item("Case");
    const text = buildRewritePrompt([{ id: "q1", prompt: q.prompt, options: q.options!, cue: "longest" }]);
    expect(text).toContain('"score":100');
    expect(text).toContain("longest");
  });
});

describe("guessable decision", () => {
  const opts = item("x").options!;
  it("single: the critic's best matches the key's best", () => {
    expect(isGuessable("single", opts, { best: 0, worst: null, cue: "" })).toBe(true);
    expect(isGuessable("single", opts, { best: 1, worst: 3, cue: "" })).toBe(false);
  });
  it("best and worst: both picks must match", () => {
    expect(isGuessable("best_worst", opts, { best: 0, worst: 3, cue: "" })).toBe(true);
    expect(isGuessable("best_worst", opts, { best: 0, worst: 2, cue: "" })).toBe(false);
    expect(isGuessable("best_worst", opts, { best: 1, worst: 3, cue: "" })).toBe(false);
    expect(isGuessable("best_worst", opts, { best: 0, worst: null, cue: "" })).toBe(false);
  });
  it("rate every option: best in the top key rating and worst in the bottom one", () => {
    // Ratings: 100 → 4, 60 → 3, 20 → 1, 0 → 1. Either 1-rated option is the bottom.
    expect(isGuessable("rate_all", opts, { best: 0, worst: 3, cue: "" })).toBe(true);
    expect(isGuessable("rate_all", opts, { best: 0, worst: 2, cue: "" })).toBe(true);
    expect(isGuessable("rate_all", opts, { best: 0, worst: 1, cue: "" })).toBe(false);
    expect(isGuessable("rate_all", opts, { best: 1, worst: 3, cue: "" })).toBe(false);
  });
  it("legacy keys use the correct flag", () => {
    const legacy = [{ correct: true }, {}, {}, {}];
    expect(isGuessable("single", legacy, { best: 0, worst: null, cue: "" })).toBe(true);
  });
});

describe("reading the critic's answer", () => {
  const items = [criticItem("q1", item("a")), criticItem("q2", item("b"))];
  it("maps letters to options and caps the cue", () => {
    const got = parseCriticAnswer({ items: [{ id: "q1", best: "b", worst: "D", cue: "x".repeat(400) }] }, items);
    expect(got.get("q1")).toMatchObject({ best: 1, worst: 3 });
    expect(got.get("q1")!.cue.length).toBe(160);
  });
  it("skips unknown ids, bad letters and a worst equal to best", () => {
    const got = parseCriticAnswer(
      { items: [{ id: "zz", best: "A" }, { id: "q1", best: "Q" }, { id: "q2", best: "C", worst: "C" }] },
      items
    );
    expect(got.has("q1")).toBe(false);
    expect(got.get("q2")).toMatchObject({ best: 2, worst: null, cue: "No cue named." });
    expect(parseCriticAnswer("nonsense", items).size).toBe(0);
  });
});

describe("time budget", () => {
  const usable = PAGE_MAX_DURATION_MS - RETRY_MARGIN_MS;
  it("gives the critic its full timeout early and nothing when too little is left", () => {
    expect(criticTimeoutMs(0)).toBe(CRITIC_TIMEOUT_MS);
    expect(criticTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS - 1)).toBe(MIN_CRITIC_TIMEOUT_MS);
    expect(criticTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS + 1000)).toBeNull();
  });
  it("starts a rewrite only when a re-check still fits after it", () => {
    expect(rewriteTimeoutMs(0)).not.toBeNull();
    expect(rewriteTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS - MIN_REWRITE_TIMEOUT_MS + 1000)).toBeNull();
    // Enough for a critic call but not for a rewrite plus re-check.
    const late = usable - MIN_CRITIC_TIMEOUT_MS - 10_000;
    expect(criticTimeoutMs(late)).not.toBeNull();
    expect(rewriteTimeoutMs(late)).toBeNull();
  });
  it("uses the builder page limit for a single regeneration", () => {
    expect(criticTimeoutMs(100_000, BUILDER_PAGE_MAX_DURATION_MS)).toBeNull();
    // A reserve for saving the draft shortens both steps by the same amount.
    expect(criticTimeoutMs(200_000, undefined, 20_000)).toBe(PAGE_MAX_DURATION_MS - RETRY_MARGIN_MS - 20_000 - 200_000 - 1);
    expect(criticTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS - 1, undefined, 20_000)).toBeNull();
    expect(rewriteTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS - MIN_REWRITE_TIMEOUT_MS - 1)).not.toBeNull();
    expect(rewriteTimeoutMs(usable - MIN_CRITIC_TIMEOUT_MS - MIN_REWRITE_TIMEOUT_MS - 1, undefined, 20_000)).toBeNull();
    expect(criticTimeoutMs(40_000, BUILDER_PAGE_MAX_DURATION_MS)).toBe(BUILDER_PAGE_MAX_DURATION_MS - RETRY_MARGIN_MS - 40_000 - 1);
  });

  it("skips the critic with a note when the budget is too small, without calling it", async () => {
    const d = deps({ elapsedMs: () => PAGE_MAX_DURATION_MS - 20_000 });
    const qs = [item("a"), item("b")];
    const stats = await runCriticPass(qs, d);
    expect(d.critic).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ unchecked: 2, checked: 0, calls: 0, notes: [NOTE_NO_TIME] });
    expect(qs.every((q) => q.quality?.critic?.status === "unchecked")).toBe(true);
    expect(qs).toHaveLength(2);
  });

  it("flags without rewriting when only a critic call fits", async () => {
    let t = 0;
    const late = PAGE_MAX_DURATION_MS - RETRY_MARGIN_MS - MIN_CRITIC_TIMEOUT_MS - 10_000;
    const rewrite = vi.fn<CriticCall>();
    const critic = vi.fn<CriticCall>(async () => ({ text: answer([{ id: "q1", best: "A", worst: "D" }]), usage }));
    const qs = [item("a")];
    const stats = await runCriticPass(qs, deps({ critic, rewrite, elapsedMs: () => (t += late / 2) }));
    expect(rewrite).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ guessed: 1, flagged: 1, notes: [NOTE_NO_TIME_REWRITE] });
    expect(qs[0].quality?.critic).toMatchObject({ status: "guessed", note: NOTE_NO_TIME_REWRITE });
  });
});

describe("critic pass", () => {
  it("marks guessed and passed items and never removes one", async () => {
    const critic = vi.fn<CriticCall>(async () => ({
      text: answer([
        { id: "q1", best: "A", worst: "D", cue: "Longest option." },
        { id: "q2", best: "B", worst: "D" },
      ]),
      usage,
    }));
    const open: GeneratedQuestion = { type: "text", prompt: "Describe a time" };
    const qs = [item("a"), open, item("b")];
    const stats = await runCriticPass(qs, deps({ critic }));
    expect(qs).toHaveLength(3);
    expect(qs[0].quality?.critic).toMatchObject({ status: "guessed", cue: "Longest option.", engine: "Gemini" });
    expect(qs[2].quality?.critic?.status).toBe("passed");
    expect(open.quality).toBeUndefined();
    expect(stats).toMatchObject({ checked: 2, guessed: 1, flagged: 1, calls: 1 });
  });

  it("rewrites guessed items once and keeps the fix when the re-check passes", async () => {
    const critic = vi
      .fn<CriticCall>()
      .mockResolvedValueOnce({ text: answer([{ id: "q1", best: "A", worst: "D" }]), usage })
      // The re-check cannot find the best option of the rewrite.
      .mockImplementationOnce(async () => ({ text: answer([{ id: "q1", best: "Z", worst: "A" }]), usage }));
    const rewrite = vi.fn<CriticCall>(async () => ({ text: JSON.stringify({ items: [rewriteJson("q1")] }), usage }));
    const qs = [item("The release is due tonight. What should you do?")];
    const original = qs[0];
    const stats = await runCriticPass(qs, deps({ critic, rewrite }));
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(critic).toHaveBeenCalledTimes(2);
    // The parse drops "Z", so the re-check gave no usable pick: kept, still flagged.
    expect(qs[0]).toBe(original);
    expect(qs[0].prompt).toContain("audit is open");
    expect(qs[0].quality?.critic).toMatchObject({ status: "guessed", rewritten: true });
    expect(stats.rewritten).toBe(1);
  });

  it("counts a rewrite the critic can no longer guess as fixed", async () => {
    const critic = vi
      .fn<CriticCall>()
      .mockResolvedValueOnce({ text: answer([{ id: "q1", best: "A", worst: "D" }]), usage })
      .mockImplementationOnce(async (_s, user) => {
        // Pick the option that is NOT the rewrite's best (find it by text).
        const lines = user.split("\n").filter((l) => /^[A-D]\. /.test(l));
        const notBest = lines.find((l) => !l.includes("tell the client first"))!.slice(0, 1);
        return { text: answer([{ id: "q1", best: notBest, worst: notBest === "A" ? "B" : "A" }]), usage };
      });
    const rewrite = vi.fn<CriticCall>(async () => ({ text: JSON.stringify({ items: [rewriteJson("q1")] }), usage }));
    const qs = [item("Case", "best_worst")];
    const stats = await runCriticPass(qs, deps({ critic, rewrite }));
    expect(qs[0].quality?.critic).toMatchObject({ status: "passed", rewritten: true });
    expect(stats).toMatchObject({ guessed: 1, rewritten: 1, fixed: 1, flagged: 0 });
    expect(criticSummary(qs)).toMatchObject({ flagged: 0, rewritten: 1, checked: 1 });
  });

  it("keeps the original when the rewrite fails validation (including the format rule)", async () => {
    const critic = vi.fn<CriticCall>(async () => ({ text: answer([{ id: "q1", best: "A", worst: "D" }]), usage }));
    // Two options share the lowest score: invalid for best-and-worst.
    const bad = rewriteJson("q1");
    bad.options[2].score = 0;
    const rewrite = vi.fn<CriticCall>(async () => ({ text: JSON.stringify({ items: [bad] }), usage }));
    const qs = [item("Original case", "best_worst")];
    await runCriticPass(qs, deps({ critic, rewrite }));
    expect(qs[0].prompt).toBe("Original case");
    expect(qs[0].quality?.critic).toMatchObject({ status: "guessed", note: NOTE_REWRITE_INVALID });
    expect(critic).toHaveBeenCalledTimes(1);
  });

  it("never throws when the critic fails; items are left unchecked", async () => {
    const critic = vi.fn<CriticCall>(async () => {
      throw new Error("provider down");
    });
    const qs = [item("a")];
    const stats = await runCriticPass(qs, deps({ critic }));
    expect(stats).toMatchObject({ unchecked: 1, notes: [NOTE_CRITIC_FAILED] });
    expect(qs[0].quality?.critic?.status).toBe("unchecked");
  });

  it("does nothing for open questions only", async () => {
    const d = deps();
    const stats = await runCriticPass([{ type: "text", prompt: "Describe" }], d);
    expect(d.critic).not.toHaveBeenCalled();
    expect(stats.calls).toBe(0);
  });

  it("merges chunk stats", () => {
    const a = { checked: 2, guessed: 1, rewritten: 1, fixed: 1, flagged: 0, unchecked: 0, calls: 3, usages: [usage], notes: ["x"] };
    expect(mergeCriticStats([a, null, a])).toMatchObject({ checked: 4, calls: 6, notes: ["x"] });
  });
});

describe("generation keeps going when the critic hook fails", () => {
  const comp = (code: string): CompetencyForPrompt => ({ code, name: code, category: "Core", description: null, indicators: [] });
  const modelJson = JSON.stringify({
    sections: [
      {
        competencyCode: "A",
        questions: [rewriteJson("x"), { type: "text", prompt: "Describe one" }, { type: "text", prompt: "Describe two" }],
      },
    ],
  });
  it("a throwing hook loses nothing", async () => {
    const call = vi.fn(async () => ({ text: modelJson, usage }));
    const result = await runChunkedGeneration(call, [comp("A")], 3, Date.now, "best_worst", async () => {
      throw new Error("boom");
    });
    expect(result.assessment.sections[0].questions).toHaveLength(3);
  });
  it("a hook's stats and quality reach the result", async () => {
    const call = vi.fn(async () => ({ text: modelJson, usage }));
    const critic = vi.fn<CriticCall>(async () => ({ text: answer([{ id: "q1", best: "D", worst: "C" }]), usage }));
    const result = await runChunkedGeneration(call, [comp("A")], 3, Date.now, "best_worst", (chunk, ctx) =>
      runCriticPass(chunk.sections.flatMap((s) => s.questions), deps({ critic, elapsedMs: ctx.elapsedMs }))
    );
    expect(result.critic).toHaveLength(1);
    const mcq = result.assessment.sections[0].questions.find((q) => q.type === "mcq")!;
    expect(mcq.quality?.critic?.status).toBeDefined();
  });
});

describe("choosing the critic engine", () => {
  const engines = [
    { key: "claude", provider: "anthropic", enabled: true },
    { key: "claude-2", provider: "anthropic", enabled: true },
    { key: "gpt", provider: "openai", enabled: true },
    { key: "gemini", provider: "google", enabled: false },
    { key: "kimi", provider: "openai_compatible", enabled: true, removed_at: "2026-01-01" },
  ];
  it("prefers another provider, then the same provider, then the writer", () => {
    expect(criticEngineOrder({ key: "claude", provider: "anthropic" }, engines)).toEqual(["gpt", "claude-2", "claude"]);
  });
  it("falls back to the writer alone", () => {
    expect(criticEngineOrder({ key: "claude", provider: "anthropic" }, [engines[0]])).toEqual(["claude"]);
  });
  it("with job context, uses only engines approved for context, else the writer", () => {
    const withConsent = [
      { key: "claude", provider: "anthropic", enabled: true, allow_context: true },
      { key: "claude-2", provider: "anthropic", enabled: true, allow_context: true },
      { key: "gpt", provider: "openai", enabled: true, allow_context: false },
      { key: "gemini", provider: "google", enabled: true, allow_context: null },
      { key: "mistral", provider: "mistral", enabled: true, allow_context: true },
    ];
    const writer = { key: "claude", provider: "anthropic" };
    expect(criticEngineOrder(writer, withConsent, { contextSent: true })).toEqual(["mistral", "claude-2", "claude"]);
    expect(criticEngineOrder(writer, withConsent.slice(0, 1).concat(withConsent[2]), { contextSent: true })).toEqual(["claude"]);
    // Without context any enabled engine may check.
    expect(criticEngineOrder(writer, withConsent, { contextSent: false })).toEqual(["gpt", "gemini", "mistral", "claude-2", "claude"]);
  });
});

describe("stored quality", () => {
  const guessed = { critic: { status: "guessed", cue: "Longest", engine: "GPT", checked_at: "t" } };
  it("reads stored values safely", () => {
    expect(criticResultOf(guessed)).toMatchObject({ status: "guessed", cue: "Longest" });
    expect(criticResultOf({ critic: { status: "weird" } })).toBeNull();
    expect(criticResultOf(null)).toBeNull();
    expect(flaggedCount([{ quality: guessed }, { quality: null }, {}])).toBe(1);
  });
  it("an edit to a guessed item marks it edited; no change keeps it", () => {
    expect(qualityAfterEdit(guessed, true)?.critic?.status).toBe("edited");
    expect(qualityAfterEdit(guessed, false)?.critic?.status).toBe("guessed");
    expect(qualityAfterEdit(null, true)).toBeNull();
  });
  it("whitespace-only changes are not edits", () => {
    const before = { prompt: "You lead a team.", options: ["Act now", "Wait"] };
    expect(questionTextChanged(before, { prompt: "  You lead a team.\n", options: ["Act now ", " Wait"] })).toBe(false);
    expect(questionTextChanged(before, { prompt: "You  lead a\nteam.", options: ["Act now", "Wait"] })).toBe(false);
    expect(questionTextChanged(before, { prompt: "You lead a team.", options: ["Act now", "Wait a week"] })).toBe(true);
    expect(questionTextChanged(before, { prompt: "You lead two teams.", options: ["Act now", "Wait"] })).toBe(true);
    expect(questionTextChanged(before, { prompt: "You lead a team.", options: ["Wait", "Act now"] })).toBe(true);
  });
  it("counts edited, not re-checked items apart from guessed ones", () => {
    const edited = qualityAfterEdit(guessed, true);
    const qs = [{ quality: guessed }, { quality: edited }, { quality: edited }, { quality: null }];
    expect(flaggedCount(qs)).toBe(1);
    expect(editedCount(qs)).toBe(2);
  });
  it("adds the quality column only when a row has a value", () => {
    expect(withQualityColumn([{ a: 1, quality: null }])[0]).not.toHaveProperty("quality");
    const rows = withQualityColumn([{ a: 1, quality: guessed }, { a: 2 }]);
    expect(rows[1]).toHaveProperty("quality", null);
  });
});

describe("publish checklist", () => {
  const mcq = (quality: unknown) => ({
    question_type: "mcq",
    options: [
      { text: "a", score: 100, correct: true },
      { text: "b", score: 0 },
    ],
    quality,
  });
  it("warns, without blocking, about questions still marked guessed", () => {
    const checks = publishChecks({ sections: [{ target_score: 60, questions: [mcq({ critic: { status: "guessed", checked_at: "t" } })] }] });
    const c = checks.find((x) => x.label.includes("AI guessed this"))!;
    expect(c).toMatchObject({ ok: false, blocking: false });
    expect(c.label).toContain("1 question is");
  });
  it("shows nothing for tests the critic never checked", () => {
    const checks = publishChecks({ sections: [{ target_score: 60, questions: [mcq(null)] }] });
    expect(checks.some((x) => x.label.includes("AI guessed"))).toBe(false);
  });
});
