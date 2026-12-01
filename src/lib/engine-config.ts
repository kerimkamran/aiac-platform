import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isEngineProvider, normalizeExtra, type EngineConfig } from "@/lib/ai-engine";
import { scoringEngineCandidates, type ScoringEngineSource } from "@/lib/engine-rules";

// Loads one engine's settings and its decrypted key together, on the server,
// with the service-role client. generation_engines is readable only by the
// Super Admin and the key functions are service-role only (migrations 0022,
// 0030), so callers check first that the person may use AI.
//
// `requireEnabled: false` is for the Super Admin's "Test connection", which
// must work before an engine is switched on.

export type EngineRow = {
  key: string;
  display_name: string;
  provider: string;
  model: string;
  base_url: string | null;
  extra: unknown;
  enabled: boolean;
  removed_at: string | null;
};

export function engineConfigFromRow(row: EngineRow): EngineConfig | null {
  if (!isEngineProvider(row.provider) || !row.model) return null;
  return {
    key: row.key,
    provider: row.provider,
    model: row.model,
    baseUrl: row.base_url,
    label: row.display_name || row.key,
    extra: normalizeExtra(row.extra),
  };
}

export type LoadedEngine = { config: EngineConfig; apiKey: string };

export type ScoringEngineChoice = {
  loaded: LoadedEngine | null;
  source: ScoringEngineSource;
};

// Picks the engine that scores a test's open answers. When the test's engine
// was switched off or removed, the current default enabled engine is used
// before falling back to the heuristic scorer.
export async function pickScoringEngine(admin: SupabaseClient, testEngine: string | null | undefined): Promise<ScoringEngineChoice> {
  const { data } = await admin.from("app_settings").select("value").eq("key", "ai").maybeSingle();
  const model = (data?.value as { model?: unknown } | null)?.model;
  const defaultEngine = typeof model === "string" ? model : "claude";
  const keys = scoringEngineCandidates(testEngine, defaultEngine);
  for (const key of keys) {
    const loaded = await loadEngineConfig(admin, key);
    if (loaded) return { loaded, source: key === (testEngine || "").trim() ? "test" : "default" };
  }
  return { loaded: null, source: "none" };
}

export async function loadEngineConfig(
  admin: SupabaseClient,
  engineKey: string,
  opts: { requireEnabled?: boolean } = {}
): Promise<LoadedEngine | null> {
  const requireEnabled = opts.requireEnabled ?? true;
  const [{ data: row }, { data: key }] = await Promise.all([
    admin
      .from("generation_engines")
      .select("key, display_name, provider, model, base_url, extra, enabled, removed_at")
      .eq("key", engineKey)
      .maybeSingle(),
    admin.rpc(requireEnabled ? "get_engine_api_key_for_scoring" : "get_engine_api_key_for_test", { p_engine_key: engineKey }),
  ]);
  if (!row) return null;
  const r = row as EngineRow;
  if (r.removed_at || (requireEnabled && !r.enabled)) return null;
  const config = engineConfigFromRow(r);
  const apiKey = typeof key === "string" && key ? key : null;
  if (!config || !apiKey) return null;
  return { config, apiKey };
}
