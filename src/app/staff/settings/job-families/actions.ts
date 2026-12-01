"use server";

import { createClient } from "@/lib/supabase/server";
import { logAudit, requireRole } from "@/lib/authz";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

// Job families group the Functional competencies in the new-test wizard
// (UAT U8). HR admins, org admins and the super admin manage them; RLS in
// 0026_job_families.sql enforces the same roles.
const EDITOR_ROLES = ["hr_admin", "org_admin", "system_admin"];
const PAGE = "/staff/settings/job-families";

function back(params: Record<string, string>): never {
  redirect(`${PAGE}?${new URLSearchParams(params).toString()}`);
}

function cleanName(raw: FormDataEntryValue | null): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function done() {
  revalidatePath(PAGE);
  revalidatePath("/staff/builder/new");
}

export async function createJobFamily(formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const name = cleanName(formData.get("name"));
  if (!name) back({ error: "Type a name for the job family." });

  const { data: last } = await supabase.from("job_families").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
  const { data, error } = await supabase
    .from("job_families")
    .insert({ name, sort_order: (last?.sort_order ?? 0) + 10 })
    .select("id")
    .single();
  if (error || !data) back({ error: error?.code === "23505" ? "A job family with that name already exists." : "Couldn't add the job family." });

  await logAudit({ module: "competencies", action: "job_family_created", targetType: "job_family", targetId: data.id, details: { name } });
  done();
  back({ saved: `Added ${name}.` });
}

export async function renameJobFamily(familyId: string, formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const name = cleanName(formData.get("name"));
  if (!name) back({ error: "A job family needs a name." });

  const { error } = await supabase.from("job_families").update({ name }).eq("id", familyId);
  if (error) back({ error: error.code === "23505" ? "A job family with that name already exists." : "Couldn't rename the job family." });

  await logAudit({ module: "competencies", action: "job_family_renamed", targetType: "job_family", targetId: familyId, details: { name } });
  done();
  back({ saved: `Renamed to ${name}.` });
}

export async function setJobFamilyActive(familyId: string, active: boolean) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const { error } = await supabase.from("job_families").update({ active }).eq("id", familyId);
  if (error) back({ error: "Couldn't change the job family." });

  await logAudit({ module: "competencies", action: active ? "job_family_reactivated" : "job_family_deactivated", targetType: "job_family", targetId: familyId });
  done();
  back({ saved: active ? "Job family switched on." : "Job family switched off. It no longer shows in New test." });
}

// Replaces the family's Functional competencies with the ticked ones.
export async function saveJobFamilyCompetencies(familyId: string, formData: FormData) {
  await requireRole(...EDITOR_ROLES);
  const supabase = await createClient();
  const ticked = [...new Set(formData.getAll("competency_id").map(String).filter(Boolean))];

  // Only Functional competencies can be mapped.
  const { data: functional } = await supabase.from("competencies").select("id").eq("category", "Functional");
  const allowed = new Set((functional || []).map((c) => c.id as string));
  const ids = ticked.filter((id) => allowed.has(id));

  const { data: existing } = await supabase.from("competency_job_families").select("competency_id").eq("job_family_id", familyId);
  const current = new Set((existing || []).map((r) => r.competency_id as string));
  const toAdd = ids.filter((id) => !current.has(id));
  const toRemove = [...current].filter((id) => !ids.includes(id));

  if (toRemove.length > 0) {
    const { error } = await supabase.from("competency_job_families").delete().eq("job_family_id", familyId).in("competency_id", toRemove);
    if (error) back({ error: "Couldn't save the competencies for this job family." });
  }
  if (toAdd.length > 0) {
    const { error } = await supabase.from("competency_job_families").insert(toAdd.map((competency_id) => ({ competency_id, job_family_id: familyId })));
    if (error) back({ error: "Couldn't save the competencies for this job family." });
  }

  await logAudit({
    module: "competencies",
    action: "job_family_mapping_updated",
    targetType: "job_family",
    targetId: familyId,
    details: { added: toAdd.length, removed: toRemove.length, total: ids.length },
  });
  done();
  back({ saved: "Competencies saved." });
}
