import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { goldExamplesOf, type AgentVersion, type GoldExample } from "@/lib/expert-agent";

export type ActiveAgent = { version: number; additions: string; gold: GoldExample[] };

function rowToVersion(r: Record<string, unknown>): AgentVersion {
  return {
    id: String(r.id),
    version: Number(r.version),
    standard_additions: typeof r.standard_additions === "string" ? r.standard_additions : "",
    gold_examples: goldExamplesOf(r.gold_examples),
    note: typeof r.note === "string" ? r.note : "",
    active: r.active === true,
    created_at: typeof r.created_at === "string" ? r.created_at : "",
  };
}

/** The active version, or null (none saved yet, or migration 0037 not run). */
export async function loadActiveAgent(client: SupabaseClient): Promise<ActiveAgent | null> {
  try {
    const { data, error } = await client.from("expert_agent_versions").select("*").eq("active", true).maybeSingle();
    if (error || !data) return null;
    const v = rowToVersion(data as Record<string, unknown>);
    return { version: v.version, additions: v.standard_additions, gold: v.gold_examples };
  } catch {
    return null;
  }
}

/** Every version, newest first. `missing` when the table is not there yet. */
export async function loadAgentVersions(client: SupabaseClient): Promise<{ versions: AgentVersion[]; missing: boolean }> {
  const { data, error } = await client.from("expert_agent_versions").select("*").order("version", { ascending: false }).limit(50);
  if (error) return { versions: [], missing: true };
  return { versions: (data || []).map((r) => rowToVersion(r as Record<string, unknown>)), missing: false };
}

/**
 * Saves a new active version built from the current one (service role only;
 * the caller checks the Super Admin role). Returns the new version number.
 */
export async function saveAgentVersion(
  admin: SupabaseClient,
  userId: string,
  change: (current: { additions: string; gold: GoldExample[] }) => { additions: string; gold: GoldExample[]; note: string }
): Promise<number> {
  const { versions, missing } = await loadAgentVersions(admin);
  if (missing) throw new Error("The Expert Agent needs database migration 0037. Run it in Supabase first.");
  const active = versions.find((v) => v.active);
  const next = change({ additions: active?.standard_additions ?? "", gold: active?.gold_examples ?? [] });
  const number = (versions[0]?.version ?? 0) + 1;
  const { error: offError } = await admin.from("expert_agent_versions").update({ active: false }).eq("active", true);
  if (offError) throw new Error(offError.message);
  const { error } = await admin.from("expert_agent_versions").insert({
    version: number,
    standard_additions: next.additions,
    gold_examples: next.gold,
    note: next.note.slice(0, 300),
    active: true,
    created_by: userId,
  });
  if (error) {
    // Put the previous version back so there is always one active.
    if (active) await admin.from("expert_agent_versions").update({ active: true }).eq("id", active.id);
    throw new Error(error.message);
  }
  return number;
}

/** Makes an older version active again (rollback). */
export async function activateAgentVersion(admin: SupabaseClient, id: string): Promise<void> {
  const { data: target, error: readError } = await admin.from("expert_agent_versions").select("id").eq("id", id).maybeSingle();
  if (readError || !target) throw new Error("That version no longer exists.");
  const { data: current } = await admin.from("expert_agent_versions").select("id").eq("active", true).maybeSingle();
  const { error: offError } = await admin.from("expert_agent_versions").update({ active: false }).eq("active", true);
  if (offError) throw new Error(offError.message);
  const { error } = await admin.from("expert_agent_versions").update({ active: true }).eq("id", id);
  if (error) {
    if (current) await admin.from("expert_agent_versions").update({ active: true }).eq("id", (current as { id: string }).id);
    throw new Error(error.message);
  }
}
