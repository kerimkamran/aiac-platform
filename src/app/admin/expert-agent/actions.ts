"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { getSessionProfile, logAudit, type SessionProfile } from "@/lib/authz";
import { canManageEngines } from "@/lib/engine-rules";
import { activateAgentVersion, saveAgentVersion } from "@/lib/expert-agent-server";
import { MAX_ADDITIONS, addGold, removeGold, type GoldExample } from "@/lib/expert-agent";
import { MAX_RETIRE_AFTER, MIN_RETIRE_AFTER } from "@/lib/exposure";
import { isLevelKey } from "@/lib/levels";
import { casesById, flatPrompt } from "@/lib/case-files";
import type { KeyOption } from "@/lib/answer-key";

// The Expert Agent is managed by the Super Admin only (quality standard
// section 8). Every action checks the role itself; writes go through the
// service role after that check (migration 0037 gives authenticated users
// read access only).

const PAGE = "/admin/expert-agent";

async function requireSuperAdmin(): Promise<SessionProfile> {
  const profile = await getSessionProfile();
  if (!profile || !canManageEngines(profile.role, profile.status)) {
    if (profile) await logAudit({ module: "ai", action: "expert_agent_change", result: "denied" });
    throw new Error("Not authorized");
  }
  return profile;
}

function back(kind: "error" | "done", message: string, to = PAGE): never {
  redirect(`${to}?${kind}=${encodeURIComponent(message)}`);
}

function adminOrFail() {
  const admin = createAdminClient();
  if (!admin) back("error", "The server key is missing, so settings can't be saved.");
  return admin!;
}

export async function saveStandard(formData: FormData) {
  const profile = await requireSuperAdmin();
  const additions = String(formData.get("standard_additions") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  if (additions.length > MAX_ADDITIONS) back("error", `The house standard is longer than ${MAX_ADDITIONS.toLocaleString()} characters.`);
  let version = 0;
  try {
    version = await saveAgentVersion(adminOrFail(), profile.id, (cur) => ({ additions, gold: cur.gold, note: note || "House standard changed" }));
  } catch (e) {
    back("error", e instanceof Error ? e.message : "Couldn't save.");
  }
  await logAudit({ module: "ai", action: "expert_agent_change", details: { version, change: "standard", chars: additions.length } });
  revalidatePath(PAGE);
  back("done", `Saved as version ${version}.`);
}

export async function removeGoldExample(questionId: string) {
  const profile = await requireSuperAdmin();
  let version = 0;
  try {
    version = await saveAgentVersion(adminOrFail(), profile.id, (cur) => ({ additions: cur.additions, gold: removeGold(cur.gold, questionId), note: "Gold example removed" }));
  } catch (e) {
    back("error", e instanceof Error ? e.message : "Couldn't save.");
  }
  await logAudit({ module: "ai", action: "expert_agent_change", details: { version, change: "gold_removed", questionId } });
  revalidatePath(PAGE);
  back("done", `Removed. Saved as version ${version}.`);
}

export async function activateVersion(id: string) {
  await requireSuperAdmin();
  try {
    await activateAgentVersion(adminOrFail(), id);
  } catch (e) {
    back("error", e instanceof Error ? e.message : "Couldn't switch version.");
  }
  await logAudit({ module: "ai", action: "expert_agent_change", details: { change: "rollback", id } });
  revalidatePath(PAGE);
  back("done", "That version is active again.");
}

export async function setRequireKeyCheck(formData: FormData) {
  await requireSuperAdmin();
  const on = formData.get("require_key_check") === "on";
  const admin = adminOrFail();
  const { data } = await admin.from("app_settings").select("value").eq("key", "quality").maybeSingle();
  const value = { ...((data?.value as Record<string, unknown> | null) ?? {}), require_key_check: on };
  const { error } = await admin.from("app_settings").upsert({ key: "quality", value }, { onConflict: "key" });
  if (error) back("error", error.message);
  await logAudit({ module: "settings", action: "quality_require_key_check", details: { on } });
  revalidatePath(PAGE);
  back("done", on ? "Publishing now needs every key accepted by the experts." : "The expert key check is a warning only now.");
}

export async function setRetireAfter(formData: FormData) {
  await requireSuperAdmin();
  const n = Number(formData.get("retire_after"));
  if (!Number.isInteger(n) || n < MIN_RETIRE_AFTER || n > MAX_RETIRE_AFTER) {
    back("error", `Enter a whole number from ${MIN_RETIRE_AFTER} to ${MAX_RETIRE_AFTER}.`);
  }
  const admin = adminOrFail();
  const { data } = await admin.from("app_settings").select("value").eq("key", "quality").maybeSingle();
  const value = { ...((data?.value as Record<string, unknown> | null) ?? {}), retire_after: n };
  const { error } = await admin.from("app_settings").upsert({ key: "quality", value }, { onConflict: "key" });
  if (error) back("error", error.message);
  await logAudit({ module: "settings", action: "quality_retire_after", details: { retire_after: n } });
  revalidatePath(PAGE);
  back("done", `Tests are flagged for a parallel version after ${n} candidates.`);
}

// Adds an item the experts accepted as a gold example. Called from the key
// check page; the question is read with the caller's own session.
export async function addGoldExample(assessmentId: string, questionId: string) {
  const profile = await requireSuperAdmin();
  const supabase = await createClient();
  const to = `/staff/builder/${assessmentId}/key-check`;
  const { data: q } = await supabase
    .from("questions")
    .select("*, assessment_sections!inner(assessment_id, title, assessments!inner(target_level))")
    .eq("id", questionId)
    .eq("assessment_sections.assessment_id", assessmentId)
    .maybeSingle();
  if (!q || q.question_type !== "mcq") back("error", "That question isn't part of this test.", to);
  const { data: caseRows } = await supabase.from("case_files").select("id, title, body").eq("assessment_id", assessmentId);
  const sec = (q as unknown as { assessment_sections: { title: string; assessments: { target_level: string | null } } }).assessment_sections;
  const example: GoldExample = {
    question_id: questionId,
    level: isLevelKey(sec?.assessments?.target_level) ? sec.assessments.target_level : null,
    competency: sec?.title ?? "",
    // A gold example carries its whole case (Batch 46).
    prompt: flatPrompt(q as { prompt: string; case_file_id?: string | null; case_update?: string | null }, casesById(caseRows as never)),
    options: ((q!.options || []) as KeyOption[]).map((o) => ({
      text: o.text,
      score: typeof o.score === "number" ? o.score : o.correct ? 100 : 0,
      ...(o.failure_type ? { failure_type: o.failure_type } : {}),
      ...(o.rationale ? { rationale: o.rationale } : {}),
    })),
    added_at: new Date().toISOString(),
  };
  let version = 0;
  try {
    version = await saveAgentVersion(adminOrFail(), profile.id, (cur) => ({ additions: cur.additions, gold: addGold(cur.gold, example), note: "Gold example added" }));
  } catch (e) {
    back("error", e instanceof Error ? e.message : "Couldn't save.", to);
  }
  await logAudit({ module: "ai", action: "expert_agent_change", details: { version, change: "gold_added", questionId } });
  revalidatePath(PAGE);
  revalidatePath(to);
  redirect(`${to}?added=` + encodeURIComponent(`Added as a gold example (Expert Agent version ${version}).`) + `#q-${questionId}`);
}
