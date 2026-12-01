import { describe, expect, it } from "vitest";
import {
  canManageEngines,
  engineDbErrorMessage,
  engineKeyFromName,
  isEngineKey,
  validateBaseUrl,
  validateEngineForm,
  type EngineFormFields,
} from "./engine-rules";

const form = (over: Partial<EngineFormFields> = {}): EngineFormFields => ({
  name: "Kimi",
  provider: "openai_compatible",
  model: "moonshot-v1-32k",
  baseUrl: "https://api.moonshot.ai/v1",
  enabled: true,
  allowContext: false,
  temperature: "",
  reasoningEffort: "",
  thinkingOff: false,
  ...over,
});

describe("canManageEngines", () => {
  it("allows only an active Super Admin", () => {
    expect(canManageEngines("system_admin")).toBe(true);
    expect(canManageEngines("system_admin", "active")).toBe(true);
    expect(canManageEngines("system_admin", "suspended")).toBe(false);
    for (const role of ["hr_admin", "org_admin", "recruiter", "hiring_manager", "candidate", "", null, undefined]) {
      expect(canManageEngines(role)).toBe(false);
    }
  });
});

describe("validateBaseUrl", () => {
  it("accepts https and trims the trailing slash", () => {
    expect(validateBaseUrl(" https://api.example.com/v1/ ")).toEqual({ ok: true, value: "https://api.example.com/v1" });
  });
  it.each([
    ["", /Add the base URL/],
    ["http://api.example.com/v1", /https/],
    ["ftp://api.example.com", /https/],
    ["not a url", /valid/],
    ["https://user:pw@api.example.com", /user name/],
    ["https://api.example.com/v1?x=1", /\?/],
    ["https://localhost/v1", /full host/],
    ["https://api.example.com/v1/chat/completions", /added for you/],
  ])("refuses %s", (raw, re) => {
    const r = validateBaseUrl(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });
});

describe("validateEngineForm", () => {
  it("accepts a valid OpenAI-compatible engine", () => {
    const r = validateEngineForm(form({ temperature: "0.4" }));
    expect(r).toEqual({
      ok: true,
      value: {
        name: "Kimi",
        provider: "openai_compatible",
        model: "moonshot-v1-32k",
        baseUrl: "https://api.moonshot.ai/v1",
        enabled: true,
        allowContext: false,
        extra: { temperature: 0.4 },
      },
    });
  });

  it("refuses an unknown provider", () => {
    const r = validateEngineForm(form({ provider: "mistral" }));
    expect(r.ok).toBe(false);
  });

  it("requires an https base URL for OpenAI-compatible engines only", () => {
    expect(validateEngineForm(form({ baseUrl: "http://x.example.com" })).ok).toBe(false);
    const openai = validateEngineForm(form({ provider: "openai", model: "gpt-x", baseUrl: "http://ignored" }));
    expect(openai.ok && openai.value.baseUrl).toBe(null);
  });

  it("refuses an empty name or a model id with spaces", () => {
    expect(validateEngineForm(form({ name: " " })).ok).toBe(false);
    expect(validateEngineForm(form({ model: "" })).ok).toBe(false);
    expect(validateEngineForm(form({ model: "gpt 5" })).ok).toBe(false);
  });

  it("checks temperature and reasoning effort", () => {
    expect(validateEngineForm(form({ temperature: "3" })).ok).toBe(false);
    expect(validateEngineForm(form({ temperature: "abc" })).ok).toBe(false);
    expect(validateEngineForm(form({ reasoningEffort: "extreme" })).ok).toBe(false);
    const r = validateEngineForm(form({ reasoningEffort: "high" }));
    expect(r.ok && r.value.extra.reasoning_effort).toBe("high");
  });

  it("keeps settings the form doesn't show, and maps the thinking switch for Anthropic", () => {
    const kimi = validateEngineForm(form({ temperature: "0.5" }), { temperature: 0.4, scoring_temperature: 0.2 });
    expect(kimi.ok && kimi.value.extra).toEqual({ temperature: 0.5, scoring_temperature: 0.2 });

    const claude = validateEngineForm(form({ provider: "anthropic", model: "claude-sonnet-5", thinkingOff: true, temperature: "0.3" }));
    expect(claude.ok && claude.value.extra).toEqual({ thinking: "disabled" });

    const claudeOn = validateEngineForm(form({ provider: "anthropic", model: "claude-opus-5-5", thinkingOff: false }), { thinking: "disabled" });
    expect(claudeOn.ok && claudeOn.value.extra).toEqual({});
  });
});

describe("engine keys", () => {
  it("makes a slug from the name and avoids taken keys", () => {
    expect(engineKeyFromName("GPT 5 (OpenAI)")).toBe("gpt-5-openai");
    expect(engineKeyFromName("Claude", ["claude"])).toBe("claude-2");
    expect(engineKeyFromName("Ə")).toBe("engine");
    expect(isEngineKey(engineKeyFromName("Any name at all"))).toBe(true);
  });
  it("accepts the backfilled keys and refuses odd ones", () => {
    for (const k of ["claude", "fugu", "kimi", "gpt-5"]) expect(isEngineKey(k)).toBe(true);
    for (const k of ["", "A", "x", "has space", "../etc", null, 3]) expect(isEngineKey(k)).toBe(false);
  });
});

describe("engineDbErrorMessage", () => {
  it("explains the database refusals in plain words", () => {
    expect(engineDbErrorMessage("default engine")).toMatch(/default engine/);
    expect(engineDbErrorMessage("engine in use")).toMatch(/draft/);
    expect(engineDbErrorMessage("not authorized")).toMatch(/Super Admin/);
    expect(engineDbErrorMessage("something else")).toMatch(/couldn't be saved/);
  });
});
