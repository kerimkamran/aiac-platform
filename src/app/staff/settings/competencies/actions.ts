"use server";

import { createClient } from "@/lib/supabase/server";
import { getSessionProfile, logAudit, requireRole } from "@/lib/authz";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  INDICATOR_LEVELS,
  MAX_STRATEGY_CHARS,
  byPriority,
  cleanCode,
  codeFromName,
  isCategory,
  parseIndicatorLines,
  priorityOf,
  reorder,
} from "@/lib/competency-admin";

// Competency catalogue and company strategy (Batch 48). HR admins, org
// admins and the super admin manage them; RLS in 0041 enforces the same.
const EDITOR_ROLES = ["hr_admin", "org_admin", "system_admin"];
const PAGE = "/staff/settings/competencies";
const NEEDS_MIGRATION = "Run database migration 0041 first, then try again.";

function back(params: Record<string, string>, hash = ""): never {
  redirect(`${PAGE}?${new URLSearchParams(params).toString()}${hash}`);
}

function text(raw: FormDataEntryValue | null, max: number): string {
  return String(raw ?? "").replace(/[ \t]+/g, " ").trim().slice(0, max);
}

function done() {
  revalidatePath(PAGE);
  revalidatePath("/staff/builder/new");
  revalidatePath("/staff/settings/job-families");
}

function missingColumn(err: { code?: string; message?: string } | null): boolean {
  return !!err && (err.code === "42703" || err.code === "PGRST204" || err.code === "42P01" || err.code === "PGRST205" || /column|relation/i.test(err.message ?? ""));
}

type Db = Awaited<ReturnType<typeof createClient>>;

async function replaceIndicators(supabase: Db, competencyId: string, formData: FormData): Promise<number> {
  const rows = INDICATOR_LEVELS.flatMap((level) =>
    parseIndicatorLines(String(formData.get(`ind_${level}`) ?? "")).map((indicator_text) => ({ competency_id: competencyId, level, indicator_text }))
  );
  const { error: delErr } = await supabase.from("competency_indicators").delete().eq("competency_id", competencyId);
  if (delErr) throw new Error("indicators");
  if (rows.length) {
    const { error } = await supabase.from("competency_indicators").insert(rows);
    if (error) throw new Error("indicators");
  }
  return rows.length;
}

export async function createCompetency(formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const name = text(formData.get("name"), 120);
  const category = String(formData.get("category") ?? "");
  if (name.length < 2) back({ error: "Type a name for the competency." });
  if (!isCategory(category)) back({ error: "Choose a category." });
  const description = text(formData.get("description"), 2000) || null;
  const priority = priorityOf(formData.get("priority"));

  const { data: existing } = await supabase.from("competencies").select("code");
  const typed = cleanCode(String(formData.get("code") ?? ""));
  const taken = (existing || []).map((c) => c.code as string);
  const code = typed.length >= 2 && !taken.map((t) => t.toUpperCase()).includes(typed) ? typed : codeFromName(name, taken);

  const { data, error } = await supabase
    .from("competencies")
    .insert({ code, name, category, description, priority, sort_order: 1000 })
    .select("id")
    .single();
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  if (error || !data) back({ error: error?.code === "23505" ? "A competency with that name or code already exists." : error?.code === "42501" ? "Only admins can add competencies." : "Couldn't add the competency." });

  let indicators = 0;
  try {
    indicators = await replaceIndicators(supabase, data!.id, formData);
  } catch {
    back({ error: `Added ${name}, but its indicators couldn't be saved. Open it and save them again.` });
  }

  await logAudit({ module: "competencies", action: "competency_created", targetType: "competency", targetId: data!.id, details: { name, code, category, priority, indicators } });
  done();
  back({ saved: `Added ${name}.` }, `#c-${data!.id}`);
}

export async function updateCompetency(competencyId: string, formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const name = text(formData.get("name"), 120);
  const category = String(formData.get("category") ?? "");
  if (name.length < 2) back({ error: "A competency needs a name." });
  if (!isCategory(category)) back({ error: "Choose a category." });
  const code = cleanCode(String(formData.get("code") ?? ""));
  if (code.length < 2) back({ error: "A competency needs a code of at least 2 letters." });

  const { error } = await supabase
    .from("competencies")
    .update({
      name,
      code,
      category,
      description: text(formData.get("description"), 2000) || null,
      priority: priorityOf(formData.get("priority")),
      updated_at: new Date().toISOString(),
    })
    .eq("id", competencyId);
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  if (error) back({ error: error.code === "23505" ? "Another competency already has that name or code." : error.code === "42501" ? "Only admins can edit competencies." : "Couldn't save the competency." });

  let indicators = 0;
  try {
    indicators = await replaceIndicators(supabase, competencyId, formData);
  } catch {
    back({ error: "The competency was saved, but its indicators couldn't be. Try again." });
  }

  await logAudit({ module: "competencies", action: "competency_updated", targetType: "competency", targetId: competencyId, details: { name, code, category, indicators } });
  done();
  back({ saved: `Saved ${name}.` }, `#c-${competencyId}`);
}

export async function setCompetencyPriority(competencyId: string, priority: number) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const { error } = await supabase.from("competencies").update({ priority: priorityOf(priority), updated_at: new Date().toISOString() }).eq("id", competencyId);
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  if (error) back({ error: "Couldn't change the priority." });
  await logAudit({ module: "competencies", action: "competency_priority_set", targetType: "competency", targetId: competencyId, details: { priority: priorityOf(priority) } });
  done();
  back({ saved: "Priority changed." }, `#c-${competencyId}`);
}

export async function moveCompetency(competencyId: string, dir: "up" | "down") {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const { data, error } = await supabase.from("competencies").select("id, name, category, priority, sort_order");
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  const updates = reorder((data || []) as { id: string; name: string; category: string; priority: number; sort_order: number }[], competencyId, dir);
  for (const u of updates) {
    const { error: upErr } = await supabase.from("competencies").update({ sort_order: u.sort_order }).eq("id", u.id);
    if (upErr) back({ error: "Couldn't change the order." });
  }
  done();
  back({}, `#c-${competencyId}`);
}

// Removing hides a competency from new tests; old tests, questions and
// scores keep it. Deleting for good is only possible when nothing uses it.
export async function setCompetencyActive(competencyId: string, active: boolean) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const { error } = await supabase.from("competencies").update({ active, updated_at: new Date().toISOString() }).eq("id", competencyId);
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  if (error) back({ error: "Couldn't change the competency." });
  await logAudit({ module: "competencies", action: active ? "competency_restored" : "competency_removed", targetType: "competency", targetId: competencyId });
  done();
  back({ saved: active ? "Competency restored. It shows in New test again." : "Competency removed. It no longer shows in New test; old tests and scores keep it." });
}

export async function deleteCompetency(competencyId: string) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const counts = await Promise.all(
    ["questions", "assessment_sections", "candidate_competency_scores"].map((t) =>
      supabase.from(t).select("competency_id", { count: "exact", head: true }).eq("competency_id", competencyId)
    )
  );
  if (counts.some((c) => (c.count ?? 0) > 0)) back({ error: "Tests already use this competency, so it can only be removed (hidden), not deleted." });
  await supabase.from("competency_indicators").delete().eq("competency_id", competencyId);
  await supabase.from("competency_job_families").delete().eq("competency_id", competencyId);
  const { error } = await supabase.from("competencies").delete().eq("id", competencyId);
  if (error) back({ error: error.code === "23503" ? "Something still uses this competency, so it can only be removed (hidden)." : "Couldn't delete the competency." });
  await logAudit({ module: "competencies", action: "competency_deleted", targetType: "competency", targetId: competencyId });
  done();
  back({ saved: "Competency deleted." });
}

export async function saveStrategy(formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const me = await getSessionProfile();
  const supabase = await createClient();
  const strategy = String(formData.get("strategy") ?? "").replace(/\r\n/g, "\n").trim().slice(0, MAX_STRATEGY_CHARS);
  const { error } = await supabase
    .from("org_strategy")
    .upsert({ id: 1, strategy, updated_by: me?.id ?? null, updated_at: new Date().toISOString() }, { onConflict: "id" });
  if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
  if (error) back({ error: "Couldn't save the strategy." });
  await logAudit({ module: "competencies", action: "strategy_saved", targetType: "org_strategy", targetId: "1", details: { chars: strategy.length } });
  done();
  back({ saved: strategy ? "Strategy saved. New tests focus on it." : "Strategy cleared." }, "#strategy");
}

/** Sets High priority on the given competencies (used by "Prioritise for me"). */
export async function applySuggestedPriorities(formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const ids = [...new Set(formData.getAll("competency_id").map(String).filter(Boolean))].slice(0, 30);
  if (!ids.length) back({ error: "Nothing to apply." });
  const { data } = await supabase.from("competencies").select("id, name, category, priority, sort_order").in("id", ids);
  const list = ((data || []) as { id: string; name: string; category: string; priority: number; sort_order: number }[]).sort(byPriority);
  for (const [i, c] of list.entries()) {
    const order = ids.indexOf(c.id);
    const { error } = await supabase.from("competencies").update({ priority: 1, sort_order: (order + 1) * 10, updated_at: new Date().toISOString() }).eq("id", c.id);
    if (missingColumn(error)) back({ error: NEEDS_MIGRATION });
    if (error) back({ error: `Couldn't update ${list[i].name}.` });
  }
  await logAudit({ module: "competencies", action: "strategy_priorities_applied", targetType: "competency", targetId: ids[0], details: { count: ids.length } });
  done();
  back({ saved: `${ids.length} competencies marked High priority.` });
}
