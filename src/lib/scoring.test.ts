import { describe, expect, it } from "vitest";

import { isUnreadByAi, readableRationale } from "./scoring";

describe("old-engine rationale", () => {
  const legacy =
    "Phase-1 rule-based scoring: 5 words; 0 action-oriented and 0 outcome-oriented signal(s) detected against the competency's Skilled-level behavioural anchors. This is a simulated engine (SRS Part 4 specifies the production LLM-based engine as Product Vision) — directional only. Flagged for human reviewer confirmation (human-in-the-loop requirement, Part 4).";
  it("is reworded for reviewers and counted as unread by the AI", () => {
    expect(isUnreadByAi(legacy)).toBe(true);
    const text = readableRationale(legacy);
    expect(text).toContain("Not read by the AI scorer");
    expect(text).toContain("5 words");
    expect(text).not.toMatch(/SRS|Phase-1|simulated/);
  });
  it("leaves other rationales alone", () => {
    expect(readableRationale("Clear, specific example.")).toBe("Clear, specific example.");
    expect(isUnreadByAi("Clear, specific example.")).toBe(false);
  });
});

describe("fallback scorer and nonsense answers", () => {
  it("scores random keys 0, flags them and says why", async () => {
    const { scoreTextResponse, isUnreadByAi } = await import("./scoring");
    const r = await scoreTextResponse({
      questionPrompt: "What do you do first?",
      responseText: "asdf qwerty sdfgh",
      competency: { name: "Customer focus", description: null, indicators: [] },
      engine: null,
      apiKey: null,
    });
    expect(r.score).toBe(0);
    expect(r.needsReview).toBe(true);
    expect(r.rationale).toMatch(/does not look like a real answer/);
    expect(isUnreadByAi(r.rationale)).toBe(true);
  });

  it("still scores a real answer by length and structure", async () => {
    const { scoreTextResponse } = await import("./scoring");
    const r = await scoreTextResponse({
      questionPrompt: "What do you do first?",
      responseText: "I call the client first. Then I agree a fix with the network team. I promise a follow-up within the hour.",
      competency: { name: "Customer focus", description: null, indicators: [] },
      engine: null,
      apiKey: null,
    });
    expect(r.score).toBeGreaterThan(30);
  });
});

describe("AI scoring through callEngine", () => {
  const answer = "I call the client first. Then I agree a fix with the network team. I promise a follow-up within the hour.";
  const competency = { name: "Customer focus", description: null, indicators: [] };
  const kimi = {
    key: "kimi",
    provider: "openai_compatible" as const,
    model: "moonshot-v1-32k",
    baseUrl: "https://api.moonshot.ai/v1",
    label: "Kimi",
    extra: { temperature: 0.4, scoring_temperature: 0.2 },
  };

  it("sends the scoring settings and a small budget, and reads the score", async () => {
    const { vi } = await import("vitest");
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"score": 80, "rationale": "Specific.", "needsReview": false}' } }] }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { scoreTextResponse } = await import("./scoring");
      const r = await scoreTextResponse({ questionPrompt: "Q", responseText: answer, competency, engine: kimi, apiKey: "k" });
      expect(r).toEqual({ score: 80, rationale: "Specific.", needsReview: false });
      const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
      expect(body.temperature).toBe(0.2);
      expect(body.max_tokens).toBe(1024);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to the heuristic when the engine fails", async () => {
    const { vi } = await import("vitest");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    try {
      const { scoreTextResponse, isUnreadByAi } = await import("./scoring");
      const r = await scoreTextResponse({ questionPrompt: "Q", responseText: answer, competency, engine: kimi, apiKey: "k" });
      expect(isUnreadByAi(r.rationale)).toBe(true);
      expect(r.needsReview).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("gives reasoning engines more room", async () => {
    const { scoringMaxTokens } = await import("./scoring");
    expect(scoringMaxTokens(kimi)).toBe(1024);
    expect(scoringMaxTokens({ key: "c", provider: "anthropic", model: "claude-sonnet-5", label: "C", extra: { thinking: "disabled" } })).toBe(1024);
    expect(scoringMaxTokens({ key: "f", provider: "openai_compatible", model: "fugu", baseUrl: "https://a.b/v1", label: "F", extra: { scoring_reasoning_effort: "medium" } })).toBe(4096);
    expect(scoringMaxTokens({ key: "g", provider: "google", model: "gemini-x", label: "G" })).toBe(4096);
  });
});
