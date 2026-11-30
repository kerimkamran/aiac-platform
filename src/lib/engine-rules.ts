// Rules for the AI engines the Super Admin manages in /admin/ai-engines.
// Pure functions, shared by the server actions and their tests. The database
// checks the same things again (migration 0030).

import { ENGINE_PROVIDERS, REASONING_EFFORTS, isEngineProvider, normalizeExtra, type EngineExtra, type EngineProvider } from "@/lib/ai-engine";

// Owner decision 6 (30 Nov 2026): only the Super Admin adds, changes or
// removes AI engines and their keys. HR admins no longer can.
export function canManageEngines(role: string | null | undefined, status?: string | null): boolean {
  return role === "system_admin" && (status === undefined || status === null || status === "active");
}

export const PROVIDER_LABELS: Record<EngineProvider, string> = {
  anthropic: "Anthropic (Claude)",
  openai: "OpenAI",
  google: "Google Gemini",
  openai_compatible: "OpenAI-compatible",
};

export const ENGINE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export function isEngineKey(v: unknown): v is string {
  return typeof v === "string" && ENGINE_KEY_RE.test(v);
}

// A short slug for a new engine, made from its name: "GPT 5 (OpenAI)" -> "gpt-5-openai".
export function engineKeyFromName(name: string, taken: string[] = []): string {
  let base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (base.length < 2) base = "engine";
  let key = base;
  for (let i = 2; taken.includes(key); i++) key = `${base}-${i}`;
  return key;
}

// https only, a host, no query or fragment, no spaces. Credentials in the URL
// are refused (the key has its own field).
export function validateBaseUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const v = raw.trim().replace(/\/+$/, "");
  if (!v) return { ok: false, error: "Add the base URL, for example https://api.example.com/v1." };
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return { ok: false, error: "The base URL isn't a valid address." };
  }
  if (url.protocol !== "https:") return { ok: false, error: "The base URL must start with https://." };
  if (url.username || url.password) return { ok: false, error: "Don't put a user name or key in the base URL." };
  if (url.search || url.hash || /[\s?#]/.test(v)) return { ok: false, error: "The base URL can't have ? or # in it." };
  if (!url.hostname.includes(".")) return { ok: false, error: "The base URL needs a full host name." };
  if (/\/chat\/completions$/.test(url.pathname)) {
    return { ok: false, error: "Leave off /chat/completions; it is added for you." };
  }
  return { ok: true, value: v };
}

export type EngineInput = {
  name: string;
  provider: EngineProvider;
  model: string;
  baseUrl: string | null;
  enabled: boolean;
  allowContext: boolean;
  extra: EngineExtra;
};

export type EngineFormFields = {
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  enabled: boolean;
  allowContext: boolean;
  temperature: string;
  reasoningEffort: string;
  thinkingOff: boolean;
};

// Checks the Add/Edit form. `previousExtra` keeps settings the form doesn't
// show (for example the scoring_* values the backfilled engines carry).
export function validateEngineForm(
  f: EngineFormFields,
  previousExtra: unknown = {}
): { ok: true; value: EngineInput } | { ok: false; error: string } {
  const name = f.name.trim();
  if (!name) return { ok: false, error: "Give the engine a name." };
  if (name.length > 60) return { ok: false, error: "Keep the name under 60 characters." };

  if (!isEngineProvider(f.provider)) {
    return { ok: false, error: `Choose a provider: ${ENGINE_PROVIDERS.map((p) => PROVIDER_LABELS[p]).join(", ")}.` };
  }
  const provider = f.provider;

  const model = f.model.trim();
  if (!model) return { ok: false, error: "Type the model id exactly as the provider names it." };
  if (model.length > 120 || /\s/.test(model)) return { ok: false, error: "The model id can't contain spaces." };

  let baseUrl: string | null = null;
  if (provider === "openai_compatible") {
    const b = validateBaseUrl(f.baseUrl);
    if (!b.ok) return b;
    baseUrl = b.value;
  }

  const extra: EngineExtra = { ...normalizeExtra(previousExtra) };
  delete extra.temperature;
  delete extra.reasoning_effort;
  delete extra.thinking;

  const t = f.temperature.trim();
  if (t) {
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > 2) return { ok: false, error: "Temperature must be a number from 0 to 2." };
    if (provider !== "anthropic") extra.temperature = n;
  }

  const effort = f.reasoningEffort.trim();
  if (effort) {
    if (!(REASONING_EFFORTS as readonly string[]).includes(effort)) return { ok: false, error: "Choose a reasoning effort from the list." };
    if (provider === "openai" || provider === "openai_compatible") extra.reasoning_effort = effort;
  }

  if (provider === "anthropic") {
    if (f.thinkingOff) extra.thinking = "disabled";
  } else {
    delete extra.effort;
  }
  if (provider !== "openai" && provider !== "openai_compatible") delete extra.scoring_reasoning_effort;

  return { ok: true, value: { name, provider, model, baseUrl, enabled: f.enabled, allowContext: f.allowContext, extra } };
}

// Plain words for the database errors add_engine/delete_engine raise.
export function engineDbErrorMessage(message: string | undefined | null): string {
  const m = message || "";
  if (m.includes("not authorized")) return "Only the Super Admin can manage AI engines.";
  if (m.includes("default engine")) return "This is the default engine. Choose another default first.";
  if (m.includes("engine in use")) return "A draft is still using this engine. Publish or delete that draft first, or switch the engine off instead.";
  if (m.includes("engine exists")) return "An engine with this name already exists.";
  if (m.includes("engine not found")) return "That engine no longer exists.";
  if (m.includes("base_url")) return "The base URL must start with https:// (only for OpenAI-compatible engines).";
  if (m.includes("provider")) return "Choose a supported provider.";
  if (m.includes("model")) return "The model id can't be empty or contain spaces.";
  return "The change couldn't be saved. Try again.";
}

// ---------------------------------------------------------------------------
// Scoring fallback (Batch 36): when a test's engine is switched off or
// removed, its open answers are scored by the current default engine before
// the heuristic scorer is used.
// ---------------------------------------------------------------------------

// "test": the test's own engine; "default": the current default engine
// because the test's engine is off, removed or has no key; "none": no usable
// engine, so the heuristic scorer runs.
export type ScoringEngineSource = "test" | "default" | "none";

// Which engines to try, in order: the test's engine, then the default.
// Duplicates and blanks are skipped.
export function scoringEngineCandidates(testEngine: string | null | undefined, defaultEngine: string | null | undefined): string[] {
  const out: string[] = [];
  for (const k of [testEngine, defaultEngine]) {
    const key = typeof k === "string" ? k.trim() : "";
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

// What scored an open answer, stored with it for staff (candidate_responses
// is not readable by candidates since 0028).
export function scoredWithLabel(
  choice: { engineLabel: string | null; source: ScoringEngineSource },
  usedHeuristic: boolean,
  testEngine: string | null | undefined
): string {
  if (usedHeuristic || !choice.engineLabel || choice.source === "none") return "heuristic";
  if (choice.source === "default") {
    return `${choice.engineLabel} (default engine; the test's engine${testEngine ? ` "${testEngine}"` : ""} is off or removed)`;
  }
  return choice.engineLabel;
}
