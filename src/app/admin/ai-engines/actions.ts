"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getSessionProfile, logAudit, type SessionProfile } from "@/lib/authz";
import { canManageEngines, engineDbErrorMessage, engineKeyFromName, isEngineKey, validateEngineForm, type EngineFormFields } from "@/lib/engine-rules";
import { loadEngineConfig } from "@/lib/engine-config";
import { AiOutputError, ProviderHttpError, callEngine } from "@/lib/ai-engine";

// AI engines and their keys are managed by the Super Admin only (owner
// decision 6). Each action checks the role itself: the /admin layout only runs
// when a page renders, not when an action is posted. The database checks the
// role again (migration 0030). Audit entries never include a key.

const PAGE = "/admin/ai-engines";

async function requireSuperAdmin(): Promise<SessionProfile> {
  const profile = await getSessionProfile();
  if (!profile || !canManageEngines(profile.role, profile.status)) {
    if (profile) await logAudit({ module: "ai", action: "engine_change", result: "denied" });
    throw new Error("Not authorized");
  }
  return profile;
}

function back(kind: "error" | "done", message: string): never {
  redirect(`${PAGE}?${kind}=${encodeURIComponent(message)}`);
}

function refresh() {
  revalidatePath(PAGE);
  revalidatePath("/admin/ai-governance");
  revalidatePath("/staff/builder/new");
  revalidatePath("/staff/settings");
}

function fields(fd: FormData): EngineFormFields {
  const s = (k: string) => String(fd.get(k) ?? "");
  return {
    name: s("name"),
    provider: s("provider"),
    model: s("model"),
    baseUrl: s("base_url"),
    enabled: fd.get("enabled") === "on",
    allowContext: fd.get("allow_context") === "on",
    temperature: s("temperature"),
    reasoningEffort: s("reasoning_effort"),
    thinkingOff: fd.get("thinking_off") === "on",
  };
}

export async function addEngine(formData: FormData) {
  await requireSuperAdmin();
  const checked = validateEngineForm(fields(formData));
  if (!checked.ok) back("error", checked.error);
  const v = checked.value;
  const apiKey = String(formData.get("api_key") ?? "").trim();

  const supabase = await createClient();
  const { data: existing } = await supabase.from("generation_engines").select("key");
  const key = engineKeyFromName(v.name, (existing || []).map((r) => r.key as string));

  const { error } = await supabase.rpc("add_engine", {
    p_key: key,
    p_display_name: v.name,
    p_provider: v.provider,
    p_model: v.model,
    p_base_url: v.baseUrl,
    p_enabled: v.enabled,
    p_allow_context: v.allowContext,
    p_extra: v.extra,
    p_api_key: apiKey || null,
  });
  if (error) back("error", engineDbErrorMessage(error.message));

  await logAudit({
    module: "ai",
    action: "engine_added",
    targetType: "generation_engine",
    targetId: key,
    details: { name: v.name, provider: v.provider, model: v.model, base_url: v.baseUrl, enabled: v.enabled && !!apiKey, allow_context: v.allowContext, key_set: !!apiKey, extra: v.extra },
  });
  refresh();
  back("done", apiKey ? `${v.name} was added.` : `${v.name} was added. Add its API key to switch it on.`);
}

export async function updateEngine(engineKey: string, formData: FormData) {
  const admin = await requireSuperAdmin();
  if (!isEngineKey(engineKey)) back("error", "That engine no longer exists.");
  const supabase = await createClient();
  const { data: row } = await supabase
    .from("generation_engines")
    .select("key, display_name, provider, model, base_url, enabled, allow_context, extra, api_key_secret_id, removed_at")
    .eq("key", engineKey)
    .maybeSingle();
  if (!row || row.removed_at) back("error", "That engine no longer exists.");

  const checked = validateEngineForm(fields(formData), row!.extra);
  if (!checked.ok) back("error", checked.error);
  const v = checked.value;
  // An engine with no key can't be switched on.
  const enabled = v.enabled && !!row!.api_key_secret_id;

  const { error } = await supabase
    .from("generation_engines")
    .update({
      display_name: v.name,
      provider: v.provider,
      model: v.model,
      base_url: v.baseUrl,
      enabled,
      allow_context: v.allowContext,
      extra: v.extra,
      updated_by: admin.id,
      updated_at: new Date().toISOString(),
    })
    .eq("key", engineKey);
  if (error) back("error", engineDbErrorMessage(error.message));

  const before = { name: row!.display_name, provider: row!.provider, model: row!.model, base_url: row!.base_url, enabled: row!.enabled, allow_context: row!.allow_context, extra: row!.extra };
  const after = { name: v.name, provider: v.provider, model: v.model, base_url: v.baseUrl, enabled, allow_context: v.allowContext, extra: v.extra };
  await logAudit({ module: "ai", action: "engine_updated", targetType: "generation_engine", targetId: engineKey, details: { before, after } });
  refresh();
  back("done", v.enabled && !enabled ? `${v.name} was saved. Add an API key to switch it on.` : `${v.name} was saved.`);
}

export async function rotateEngineKey(engineKey: string, formData: FormData) {
  await requireSuperAdmin();
  if (!isEngineKey(engineKey)) back("error", "That engine no longer exists.");
  const apiKey = String(formData.get("api_key") ?? "").trim();
  if (!apiKey) back("error", "Paste the new API key first.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_engine_api_key", { p_engine_key: engineKey, p_new_key: apiKey });
  if (error) back("error", engineDbErrorMessage(error.message));
  await logAudit({ module: "ai", action: "engine_key_set", targetType: "generation_engine", targetId: engineKey, details: { key_set: true } });
  refresh();
  back("done", "The new key was saved. Use Test connection to check it.");
}

export async function clearEngineKey(engineKey: string) {
  const admin = await requireSuperAdmin();
  if (!isEngineKey(engineKey)) back("error", "That engine no longer exists.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("clear_engine_api_key", { p_engine_key: engineKey });
  if (error) back("error", engineDbErrorMessage(error.message));
  await supabase
    .from("generation_engines")
    .update({ enabled: false, updated_by: admin.id, updated_at: new Date().toISOString() })
    .eq("key", engineKey);
  await logAudit({ module: "ai", action: "engine_key_cleared", targetType: "generation_engine", targetId: engineKey, details: { enabled: false } });
  refresh();
  back("done", "The key was removed and the engine switched off.");
}

export async function removeEngine(engineKey: string) {
  await requireSuperAdmin();
  if (!isEngineKey(engineKey)) back("error", "That engine no longer exists.");
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("delete_engine", { p_key: engineKey });
  if (error) back("error", engineDbErrorMessage(error.message));
  await logAudit({ module: "ai", action: "engine_removed", targetType: "generation_engine", targetId: engineKey, details: { outcome: data } });
  refresh();
  back(
    "done",
    data === "removed"
      ? "The engine was removed. Tests made with it keep their history; their open answers are now scored by the fallback check."
      : "The engine was removed."
  );
}

export async function setDefaultEngine(engineKey: string) {
  const admin = await requireSuperAdmin();
  if (!isEngineKey(engineKey)) back("error", "That engine no longer exists.");
  const supabase = await createClient();
  const { data: row } = await supabase
    .from("generation_engines")
    .select("display_name, enabled, api_key_secret_id, removed_at")
    .eq("key", engineKey)
    .maybeSingle();
  if (!row || row.removed_at) back("error", "That engine no longer exists.");
  if (!row!.enabled || !row!.api_key_secret_id) back("error", "Switch the engine on and add its key before making it the default.");

  const { data: current } = await supabase.from("app_settings").select("value").eq("key", "ai").maybeSingle();
  const value = { ...((current?.value as Record<string, unknown>) || {}), model: engineKey };
  const { error } = await supabase.from("app_settings").upsert({ key: "ai", value, updated_by: admin.id, updated_at: new Date().toISOString() });
  if (error) back("error", "The default engine couldn't be saved. Try again.");
  await logAudit({
    module: "ai",
    action: "engine_default_set",
    targetType: "generation_engine",
    targetId: engineKey,
    details: { from: (current?.value as { model?: unknown } | null)?.model ?? "claude", to: engineKey },
  });
  refresh();
  back("done", `${row!.display_name} is now the default engine.`);
}

export type TestResult = { ok: boolean; message: string };

// Sends one tiny prompt and reports the plain outcome. The Super Admin sees
// the provider's own error text here (with any copy of the key masked); staff
// elsewhere only see the friendly message.
export async function testEngineConnection(engineKey: string): Promise<TestResult> {
  try {
    await requireSuperAdmin();
  } catch {
    return { ok: false, message: "Only the Super Admin can test engines." };
  }
  if (!isEngineKey(engineKey)) return { ok: false, message: "That engine no longer exists." };
  const service = createAdminClient();
  if (!service) return { ok: false, message: "The server isn't set up to read engine keys." };
  const loaded = await loadEngineConfig(service, engineKey, { requireEnabled: false });
  if (!loaded) return { ok: false, message: "This engine has no API key yet. Add one first." };

  const started = Date.now();
  let result: TestResult;
  try {
    await callEngine(loaded.config, loaded.apiKey, "You are a connection check. Reply with the single word OK.", "Reply with OK.", {
      maxTokens: 256,
      timeoutMs: 30_000,
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    result = { ok: true, message: `Works (model answered in ${seconds} s).` };
  } catch (e) {
    if (e instanceof ProviderHttpError) {
      result = { ok: false, message: `${loaded.config.label} said (code ${e.status}): ${e.providerMessage || e.message}` };
    } else if (e instanceof AiOutputError && e.code === "cut_off") {
      // The model answered but used the tiny budget thinking; the key and model work.
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      result = { ok: true, message: `Works (model answered in ${seconds} s, but used the short test budget up).` };
    } else {
      result = { ok: false, message: e instanceof Error ? e.message : "The test failed." };
    }
  }
  await logAudit({
    module: "ai",
    action: "engine_tested",
    targetType: "generation_engine",
    targetId: engineKey,
    details: { ok: result.ok },
    result: result.ok ? "success" : "error",
  });
  return result;
}
