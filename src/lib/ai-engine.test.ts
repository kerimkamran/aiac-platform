import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiOutputError,
  ProviderHttpError,
  buildEngineRequest,
  callEngine,
  chatCompletionsUrl,
  extractJson,
  normalizeExtra,
  parseEngineResponse,
  providerErrorMessage,
  type EngineConfig,
} from "./ai-engine";

afterEach(() => vi.unstubAllGlobals());

// The three engines as migration 0030 backfills them.
const CLAUDE: EngineConfig = { key: "claude", provider: "anthropic", model: "claude-sonnet-5", label: "Claude", extra: { thinking: "disabled" } };
const FUGU: EngineConfig = {
  key: "fugu",
  provider: "openai_compatible",
  model: "fugu",
  baseUrl: "https://api.sakana.ai/v1",
  label: "Sakana Fugu",
  extra: { reasoning_effort: "high", scoring_reasoning_effort: "medium" },
};
const KIMI: EngineConfig = {
  key: "kimi",
  provider: "openai_compatible",
  model: "moonshot-v1-32k",
  baseUrl: "https://api.moonshot.ai/v1",
  label: "Kimi",
  extra: { temperature: 0.4, scoring_temperature: 0.2 },
};
const GPT: EngineConfig = { key: "gpt", provider: "openai", model: "gpt-test-model", label: "GPT", extra: { reasoning_effort: "low" } };
const GEMINI: EngineConfig = { key: "gemini", provider: "google", model: "models/gemini-test", label: "Gemini", extra: { temperature: 0.3 } };

describe("extractJson", () => {
  it("reads JSON inside a markdown fence", () => {
    expect(extractJson('Here you go:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });

  it("throws a typed error for a truncated object", () => {
    expect(() => extractJson('{"sections": [{"competencyCode": "X"')).toThrow(AiOutputError);
  });
});

describe("buildEngineRequest", () => {
  it("Anthropic: Messages API, key header, version, thinking off for the backfilled Claude", () => {
    const r = buildEngineRequest(CLAUDE, "sk-1", "sys", "user");
    expect(r.url).toBe("https://api.anthropic.com/v1/messages");
    expect(r.headers).toMatchObject({ "x-api-key": "sk-1", "anthropic-version": "2023-06-01" });
    expect(r.headers.authorization).toBeUndefined();
    expect(r.body).toEqual({
      model: "claude-sonnet-5",
      max_tokens: 16000,
      system: "sys",
      messages: [{ role: "user", content: "user" }],
      thinking: { type: "disabled" },
    });
  });

  it("Anthropic: leaves thinking out when the engine doesn't set it, and passes effort", () => {
    const r = buildEngineRequest({ ...CLAUDE, model: "claude-opus-5-5", extra: { effort: "low" } }, "k", "s", "u", { maxTokens: 500 });
    expect(r.body.thinking).toBeUndefined();
    expect(r.body.output_config).toEqual({ effort: "low" });
    expect(r.body.max_tokens).toBe(500);
    expect(r.body.temperature).toBeUndefined();
  });

  it("OpenAI: official URL, bearer key, developer role, max_completion_tokens", () => {
    const r = buildEngineRequest(GPT, "sk-2", "sys", "user");
    expect(r.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(r.headers.authorization).toBe("Bearer sk-2");
    expect(r.body).toEqual({
      model: "gpt-test-model",
      max_completion_tokens: 16000,
      messages: [
        { role: "developer", content: "sys" },
        { role: "user", content: "user" },
      ],
      reasoning_effort: "low",
    });
    expect(r.body.max_tokens).toBeUndefined();
  });

  it("Google: generateContent with system instruction and the key header", () => {
    const r = buildEngineRequest(GEMINI, "g-key", "sys", "user", { maxTokens: 2048 });
    expect(r.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent");
    expect(r.headers["x-goog-api-key"]).toBe("g-key");
    expect(r.headers.authorization).toBeUndefined();
    expect(r.url).not.toContain("g-key");
    expect(r.body).toEqual({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [{ role: "user", parts: [{ text: "user" }] }],
      generationConfig: { maxOutputTokens: 2048, temperature: 0.3 },
    });
  });

  it("OpenAI-compatible: base URL + /chat/completions, system role, max_tokens (Fugu and Kimi unchanged)", () => {
    const fugu = buildEngineRequest(FUGU, "k", "sys", "user");
    expect(fugu.url).toBe("https://api.sakana.ai/v1/chat/completions");
    expect(fugu.body).toEqual({
      model: "fugu",
      max_tokens: 16000,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "user" },
      ],
      reasoning_effort: "high",
    });
    const kimi = buildEngineRequest(KIMI, "k", "sys", "user");
    expect(kimi.url).toBe("https://api.moonshot.ai/v1/chat/completions");
    expect(kimi.body.temperature).toBe(0.4);
    expect(kimi.body.reasoning_effort).toBeUndefined();
  });

  it("uses the scoring settings when scoring", () => {
    expect(buildEngineRequest(FUGU, "k", "s", "u", { purpose: "scoring" }).body.reasoning_effort).toBe("medium");
    expect(buildEngineRequest(KIMI, "k", "s", "u", { purpose: "scoring" }).body.temperature).toBe(0.2);
  });

  it("trims a trailing slash from the base URL", () => {
    expect(chatCompletionsUrl("https://x.example.com/v1/")).toBe("https://x.example.com/v1/chat/completions");
  });

  it("refuses an OpenAI-compatible engine without a base URL", () => {
    expect(() => buildEngineRequest({ ...KIMI, baseUrl: null }, "k", "s", "u")).toThrow(/base URL/);
  });
});

describe("parseEngineResponse", () => {
  it("Anthropic: text and usage; max_tokens and context-window stops are cut-offs; refusal is refused", () => {
    const ok = parseEngineResponse(CLAUDE, {
      stop_reason: "end_turn",
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: "{}" }],
      usage: { input_tokens: 10, output_tokens: 20 },
    });
    expect(ok).toEqual({ text: "{}", usage: { model: "claude-sonnet-5", inputTokens: 10, outputTokens: 20 } });
    expect(() => parseEngineResponse(CLAUDE, { stop_reason: "max_tokens", content: [{ type: "text", text: "{" }] })).toThrow(
      expect.objectContaining({ code: "cut_off" })
    );
    expect(() => parseEngineResponse(CLAUDE, { stop_reason: "model_context_window_exceeded", content: [] })).toThrow(
      expect.objectContaining({ code: "cut_off" })
    );
    expect(() => parseEngineResponse(CLAUDE, { stop_reason: "refusal", content: [] })).toThrow(expect.objectContaining({ code: "refused" }));
    expect(() => parseEngineResponse(CLAUDE, { stop_reason: "end_turn", content: [] })).toThrow(expect.objectContaining({ code: "no_content" }));
  });

  it("OpenAI and compatible: finish_reason length is a cut-off; content_filter and refusal are refused", () => {
    for (const cfg of [GPT, KIMI]) {
      const ok = parseEngineResponse(cfg, {
        choices: [{ finish_reason: "stop", message: { content: "{}" } }],
        usage: { prompt_tokens: 5, completion_tokens: 6 },
      });
      expect(ok.usage).toEqual({ model: cfg.model, inputTokens: 5, outputTokens: 6 });
      expect(() => parseEngineResponse(cfg, { choices: [{ finish_reason: "length", message: { content: "{" } }] })).toThrow(
        expect.objectContaining({ code: "cut_off" })
      );
      expect(() => parseEngineResponse(cfg, { choices: [{ finish_reason: "content_filter", message: { content: null } }] })).toThrow(
        expect.objectContaining({ code: "refused" })
      );
      expect(() => parseEngineResponse(cfg, { choices: [{ finish_reason: "stop", message: { content: null, refusal: "no" } }] })).toThrow(
        expect.objectContaining({ code: "refused" })
      );
    }
  });

  it("Google: joins answer parts, skips thought parts; MAX_TOKENS is a cut-off; SAFETY and blocked prompts are refused", () => {
    const ok = parseEngineResponse(GEMINI, {
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "thinking...", thought: true }, { text: '{"a"' }, { text: ":1}" }] } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 8 },
    });
    expect(ok).toEqual({ text: '{"a":1}', usage: { model: "models/gemini-test", inputTokens: 7, outputTokens: 8 } });
    expect(() => parseEngineResponse(GEMINI, { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{" }] } }] })).toThrow(
      expect.objectContaining({ code: "cut_off" })
    );
    expect(() => parseEngineResponse(GEMINI, { candidates: [{ finishReason: "SAFETY" }] })).toThrow(expect.objectContaining({ code: "refused" }));
    expect(() => parseEngineResponse(GEMINI, { promptFeedback: { blockReason: "OTHER" } })).toThrow(expect.objectContaining({ code: "refused" }));
  });
});

describe("normalizeExtra", () => {
  it("keeps known settings with valid values only", () => {
    expect(
      normalizeExtra({ temperature: 0.4, reasoning_effort: "high", thinking: "disabled", effort: "low", junk: 1, scoring_temperature: 9 })
    ).toEqual({ temperature: 0.4, reasoning_effort: "high", thinking: "disabled", effort: "low" });
    expect(normalizeExtra(null)).toEqual({});
    expect(normalizeExtra([1])).toEqual({});
    expect(normalizeExtra({ reasoning_effort: "extreme", thinking: "on" })).toEqual({});
  });
});

describe("provider errors", () => {
  it("reads the provider's message and masks the key", () => {
    expect(providerErrorMessage('{"error":{"message":"Invalid key sk-secret-123"}}', "sk-secret-123")).toBe("Invalid key [key]");
    expect(providerErrorMessage('[{"error":{"code":400,"message":"model not found"}}]')).toBe("model not found");
    expect(providerErrorMessage("plain text")).toBe("plain text");
  });
});

describe("callEngine", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("posts the built request and returns text and usage", async () => {
    const fetchMock = vi.fn(async () => ok({ stop_reason: "end_turn", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 2 } }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await callEngine(CLAUDE, "k", "sys", "user");
    expect(r.text).toBe("{}");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(String(init.body)).thinking).toEqual({ type: "disabled" });
  });

  it("reports a cut-off from an OpenAI-compatible engine", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ choices: [{ finish_reason: "length", message: { content: "{" } }] })));
    await expect(callEngine(KIMI, "k", "sys", "user")).rejects.toMatchObject({ code: "cut_off" });
  });

  it("turns an HTTP error into a friendly message and keeps the provider's text for the Super Admin", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })));
    const err = await callEngine(GPT, "k", "s", "u").catch((e) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err.message).toMatch(/rejected the AI key/);
    expect(err.providerMessage).toBe("bad key");
  });
});
