// Shared engine layer for every AI call in the app: assessment generation,
// case-library generation, document extraction and open-answer scoring.
//
// This file is a leaf: it imports nothing from the rest of src/lib, so the
// generation, case-library and case-upload modules can all depend on it
// without depending on each other (previously case-library imported from
// generation and case-upload reached back into both through dynamic imports).
//
// Engines are rows the Super Admin adds in /admin/ai-engines (Batch 35). Each
// has a provider, a model id the Super Admin types, and for OpenAI-compatible
// services a base URL. The request and response shapes per provider live here
// as pure functions, so they are tested without the network.

// The engine's slug (generation_engines.key). Any engine the Super Admin adds.
export type EngineKey = string;

export const ENGINE_PROVIDERS = ["anthropic", "openai", "google", "openai_compatible"] as const;
export type EngineProvider = (typeof ENGINE_PROVIDERS)[number];

export function isEngineProvider(v: unknown): v is EngineProvider {
  return typeof v === "string" && (ENGINE_PROVIDERS as readonly string[]).includes(v);
}

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

// Optional provider settings stored in generation_engines.extra. The scoring_*
// values apply only when an open answer is scored (Fugu and Kimi scored with
// different settings from the ones they generate with before Batch 35).
export type EngineExtra = {
  temperature?: number;
  reasoning_effort?: string;
  scoring_temperature?: number;
  scoring_reasoning_effort?: string;
  // Anthropic only: "disabled" sends thinking {type: "disabled"}; "adaptive"
  // sends {type: "adaptive"}; unset leaves the model's own default.
  thinking?: "disabled" | "adaptive";
  // Anthropic only: output_config.effort.
  effort?: string;
};

export type EngineConfig = {
  key: EngineKey;
  provider: EngineProvider;
  model: string;
  baseUrl?: string | null;
  label: string;
  extra?: EngineExtra;
};

// Keeps only known settings with valid values, so a hand-edited row can never
// put an unexpected field into a provider request.
export function normalizeExtra(raw: unknown): EngineExtra {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: EngineExtra = {};
  const temp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 2 ? v : undefined);
  const effort = (v: unknown) => (typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v) ? v : undefined);
  const t = temp(r.temperature);
  if (t !== undefined) out.temperature = t;
  const st = temp(r.scoring_temperature);
  if (st !== undefined) out.scoring_temperature = st;
  const re = effort(r.reasoning_effort);
  if (re) out.reasoning_effort = re;
  const sre = effort(r.scoring_reasoning_effort);
  if (sre) out.scoring_reasoning_effort = sre;
  if (r.thinking === "disabled" || r.thinking === "adaptive") out.thinking = r.thinking;
  if (typeof r.effort === "string" && (ANTHROPIC_EFFORTS as readonly string[]).includes(r.effort)) out.effort = r.effort;
  return out;
}

// Enough room for a full assessment chunk without being cut off. Cut-offs are
// detected and reported instead of parsed.
export const CLAUDE_MAX_TOKENS = 16000;

// OpenAI-compatible engines get an explicit output limit too. Without one, a
// provider default (possibly small) decides when the answer is cut off. Kimi's
// moonshot-v1-32k shares a 32k window between input and output, and the
// largest prompt we send stays well under 16k tokens, so 16000 fits.
export const OPENAI_COMPAT_MAX_TOKENS = 16000;

export class AiOutputError extends Error {
  readonly code: "cut_off" | "no_content" | "bad_json" | "timeout" | "refused";
  constructor(message: string, code: AiOutputError["code"]) {
    super(message);
    this.name = "AiOutputError";
    this.code = code;
  }
}

// A provider answered with an HTTP error. `message` is the staff-facing text;
// `providerMessage` is the provider's own short explanation, shown only to the
// Super Admin on "Test connection".
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly providerMessage: string;
  constructor(message: string, status: number, providerMessage: string) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.providerMessage = providerMessage;
  }
}

export type EngineUsage = { inputTokens?: number; outputTokens?: number; model: string };

export type EngineResult = { text: string; usage: EngineUsage };

export type CallOptions = {
  maxTokens?: number;
  // "scoring" applies the scoring_* settings from `extra`.
  purpose?: "generation" | "scoring";
  timeoutMs?: number;
};

// Staff-facing message. Never includes provider response bodies.
const CUT_OFF_MESSAGE =
  "The AI response was cut off before it finished, so nothing was saved. Generate again; if it keeps happening, shorten the job description or notes.";

// Pulls the provider's own error text out of a response body: Anthropic,
// OpenAI and Gemini all use {error: {message}}; Gemini sometimes wraps it in
// an array. Capped, and any copy of the key is masked.
export function providerErrorMessage(body: string, apiKey?: string): string {
  let msg = "";
  try {
    const parsed = JSON.parse(body) as unknown;
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const err = (first as { error?: unknown } | null)?.error;
    if (typeof err === "string") msg = err;
    else if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
      msg = (err as { message: string }).message;
    } else if (typeof (first as { message?: unknown } | null)?.message === "string") {
      msg = (first as { message: string }).message;
    }
  } catch {
    msg = body;
  }
  msg = msg.replace(/\s+/g, " ").trim().slice(0, 300);
  if (apiKey && apiKey.length >= 6) msg = msg.split(apiKey).join("[key]");
  return msg;
}

// Maps a provider failure to a message staff can act on. The provider's own
// response body can name keys, models or account details, so it is logged on
// the server and never shown to staff.
export function friendlyProviderError(label: string, status: number, body: string, apiKey?: string): ProviderHttpError {
  const providerMessage = providerErrorMessage(body, apiKey);
  console.error(`${label} API error (${status}): ${providerMessage}`);
  let message: string;
  if (status === 401 || status === 403) message = `${label} rejected the AI key. Ask the Super Admin to check it in AI engines.`;
  else if (status === 404) message = `${label} doesn't know this model or address. Ask the Super Admin to check it in AI engines.`;
  else if (status === 429) message = `${label} is busy or over its limit. Wait a minute and try again.`;
  else if (status >= 500) message = `${label} had a problem on its side. Try again in a minute.`;
  else message = `${label} could not complete the request (code ${status}). Try again, or tell an admin if it keeps happening.`;
  return new ProviderHttpError(message, status, providerMessage);
}

// Stops a stuck call before the page's own time limit does, so staff see a
// clear message instead of a blank failure, and retries do not pile up.
export const ENGINE_TIMEOUT_MS = 240_000;
const TIMEOUT_MESSAGE = "The AI took too long to answer, so nothing was saved. Wait a minute and generate again.";

async function timedFetch(url: string, init: RequestInit, timeoutMs: number, label: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new AiOutputError(TIMEOUT_MESSAGE, "timeout");
    console.error(`${label} network error:`, e);
    throw new Error(`Couldn't reach ${label}. Check the engine's address, or try again in a minute.`);
  }
}

export function extractJson(raw: string): unknown {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) throw new AiOutputError("No JSON object found in the model's response.", "bad_json");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new AiOutputError("The model's response was not valid JSON.", "bad_json");
  }
}

export type EngineRequest = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function settingsFor(config: EngineConfig, purpose: CallOptions["purpose"]) {
  const extra = normalizeExtra(config.extra);
  const scoring = purpose === "scoring";
  return {
    extra,
    temperature: scoring ? extra.scoring_temperature ?? extra.temperature : extra.temperature,
    reasoningEffort: scoring ? extra.scoring_reasoning_effort ?? extra.reasoning_effort : extra.reasoning_effort,
  };
}

// Gemini model ids are sometimes copied with the "models/" prefix.
function geminiModel(model: string): string {
  return model.trim().replace(/^models\//, "");
}

export function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, "")}/chat/completions`;
}

// Builds the HTTP request for one engine call. Pure: no network.
export function buildEngineRequest(
  config: EngineConfig,
  apiKey: string,
  system: string,
  user: string,
  options: CallOptions = {}
): EngineRequest {
  const { extra, temperature, reasoningEffort } = settingsFor(config, options.purpose);

  if (config.provider === "anthropic") {
    const body: Record<string, unknown> = {
      model: config.model,
      max_tokens: options.maxTokens ?? CLAUDE_MAX_TOKENS,
      system,
      messages: [{ role: "user", content: user }],
    };
    // claude-sonnet-5 thinks (adaptive) when `thinking` is omitted, and
    // thinking tokens count against max_tokens. The Claude engine asks for
    // JSON of a known size, so its row switches thinking off: the whole output
    // budget goes to the answer. Newer models (e.g. Opus 5.5) reject
    // {type: "disabled"}, so it is a per-engine setting, not a constant.
    if (extra.thinking) body.thinking = { type: extra.thinking };
    if (extra.effort) body.output_config = { effort: extra.effort };
    return {
      url: "https://api.anthropic.com/v1/messages",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body,
    };
  }

  if (config.provider === "google") {
    const generationConfig: Record<string, unknown> = { maxOutputTokens: options.maxTokens ?? OPENAI_COMPAT_MAX_TOKENS };
    if (temperature !== undefined) generationConfig.temperature = temperature;
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel(config.model))}:generateContent`,
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig,
      },
    };
  }

  if (config.provider === "openai") {
    // OpenAI's own API: max_completion_tokens replaces the deprecated
    // max_tokens, and "developer" replaces "system" for current models.
    const body: Record<string, unknown> = {
      model: config.model,
      max_completion_tokens: options.maxTokens ?? OPENAI_COMPAT_MAX_TOKENS,
      messages: [
        { role: "developer", content: system },
        { role: "user", content: user },
      ],
    };
    if (temperature !== undefined) body.temperature = temperature;
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
    return {
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body,
    };
  }

  // OpenAI-compatible services (Sakana Fugu, Kimi, ...): the classic shape
  // most of them accept.
  if (!config.baseUrl) throw new Error(`${config.label} has no base URL. Ask the Super Admin to add one in AI engines.`);
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: options.maxTokens ?? OPENAI_COMPAT_MAX_TOKENS,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (temperature !== undefined) body.temperature = temperature;
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  return {
    url: chatCompletionsUrl(config.baseUrl),
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body,
  };
}

const refusedMessage = (label: string) =>
  `${label} declined to answer this request, so nothing was saved. Try again, or change the job description or notes.`;

const GEMINI_BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "LANGUAGE"]);

// Reads a provider's JSON answer. Throws AiOutputError "cut_off" when the
// provider stopped at the output limit, "refused" when it declined, and
// "no_content" when there is no text.
export function parseEngineResponse(config: EngineConfig, data: unknown): EngineResult {
  const label = config.label;
  const model = config.model;

  if (config.provider === "anthropic") {
    const d = (data || {}) as {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    if (d.stop_reason === "max_tokens" || d.stop_reason === "model_context_window_exceeded") {
      throw new AiOutputError(CUT_OFF_MESSAGE, "cut_off");
    }
    if (d.stop_reason === "refusal") throw new AiOutputError(refusedMessage(label), "refused");
    const text = (d.content || [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("");
    if (!text) throw new AiOutputError(`${label} returned no text content.`, "no_content");
    return { text, usage: { model, inputTokens: d.usage?.input_tokens, outputTokens: d.usage?.output_tokens } };
  }

  if (config.provider === "google") {
    const d = (data || {}) as {
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
      promptFeedback?: { blockReason?: string };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    if (d.promptFeedback?.blockReason) throw new AiOutputError(refusedMessage(label), "refused");
    const cand = d.candidates?.[0];
    if (cand?.finishReason === "MAX_TOKENS") throw new AiOutputError(CUT_OFF_MESSAGE, "cut_off");
    if (cand?.finishReason && GEMINI_BLOCKED.has(cand.finishReason)) throw new AiOutputError(refusedMessage(label), "refused");
    // Thought summaries (thought: true) are not part of the answer.
    const text = (cand?.content?.parts || [])
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    if (!text) throw new AiOutputError(`${label} returned no text content.`, "no_content");
    return {
      text,
      usage: { model, inputTokens: d.usageMetadata?.promptTokenCount, outputTokens: d.usageMetadata?.candidatesTokenCount },
    };
  }

  // openai and openai_compatible share the Chat Completions response.
  const d = (data || {}) as {
    choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = d.choices?.[0];
  if (choice?.finish_reason === "length") throw new AiOutputError(CUT_OFF_MESSAGE, "cut_off");
  if (choice?.finish_reason === "content_filter" || choice?.message?.refusal) {
    throw new AiOutputError(refusedMessage(label), "refused");
  }
  const text = choice?.message?.content;
  if (!text) throw new AiOutputError(`${label} returned no message content.`, "no_content");
  return { text, usage: { model, inputTokens: d.usage?.prompt_tokens, outputTokens: d.usage?.completion_tokens } };
}

// Calls one engine with a system + user message and returns the raw text.
// Throws AiOutputError with code "cut_off" when the provider stopped because
// the output limit was reached, so callers can give a clear message instead of
// parsing half a document.
export async function callEngine(
  config: EngineConfig,
  apiKey: string,
  system: string,
  user: string,
  options: CallOptions = {}
): Promise<EngineResult> {
  const req = buildEngineRequest(config, apiKey, system, user, options);
  const res = await timedFetch(
    req.url,
    { method: "POST", headers: req.headers, body: JSON.stringify(req.body) },
    options.timeoutMs ?? ENGINE_TIMEOUT_MS,
    config.label
  );
  if (!res.ok) throw friendlyProviderError(config.label, res.status, await res.text().catch(() => ""), apiKey);
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new AiOutputError(`${config.label} sent an answer that could not be read.`, "no_content");
  }
  return parseEngineResponse(config, data);
}

// The master prompt for writing cases and questions lives in case-playbook.ts.
export { CASE_DESIGN_PLAYBOOK } from "@/lib/case-playbook";
