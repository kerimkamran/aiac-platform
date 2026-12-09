import { createClient } from "@/lib/supabase/server";
import { loadAiPolicy } from "@/lib/ai-policy";
import type { EngineKey } from "@/lib/ai-engine";
import { PageHeader } from "@/components/ui";
import { NewAssessmentForm, type CatalogCompetency, type CatalogEngine } from "./NewAssessmentForm";
import type { FamilyLink, JobFamily } from "./types";
import { byPriority } from "@/lib/competency-admin";

export const maxDuration = 300;

export default async function NewAssessmentPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user?.id || "").maybeSingle();
  const role = profile?.role ?? "";

  const [policy, { data: used }, { data: competencies }, { data: engines }, { data: families }, { data: links }, strategyRes] = await Promise.all([
    loadAiPolicy(supabase),
    supabase.rpc("ai_runs_this_month"),
    // "*" so this works before and after 0041 adds priority and active.
    supabase.from("competencies").select("*").order("category").order("name"),
    supabase.rpc("engine_policy_for_staff"),
    // Job families group the Functional competencies (UAT U8). Both are
    // empty until HR sets them up in Settings; the wizard then shows a plain
    // alphabetical list with a search box.
    supabase.from("job_families").select("id, name, sort_order").eq("active", true).order("sort_order").order("name"),
    supabase.from("competency_job_families").select("competency_id, job_family_id"),
    // Company strategy (Batch 48); an error before 0041 means none.
    supabase.from("org_strategy").select("strategy").eq("id", 1).maybeSingle(),
  ]);
  const hasStrategy = !strategyRes.error && typeof strategyRes.data?.strategy === "string" && strategyRes.data.strategy.trim().length > 0;

  const jobFamilies: JobFamily[] = (families || []).map((f) => ({ id: f.id, name: f.name, sortOrder: f.sort_order ?? 0 }));
  const familyLinks: FamilyLink[] = (links || []).map((l) => ({ competencyId: l.competency_id, familyId: l.job_family_id }));

  const usedCount = typeof used === "number" ? used : 0;
  const roleAllowed = policy.allowedRoles.includes(role);
  const canUseAi = policy.enabled && roleAllowed && usedCount < policy.monthlyQuota;

  const catalogEngines: CatalogEngine[] = ((engines || []) as { key: EngineKey; display_name: string; enabled: boolean; configured: boolean; allow_context: boolean }[]).map((e) => ({
    key: e.key,
    displayName: e.display_name,
    enabled: e.enabled,
    configured: e.configured,
    allowContext: e.allow_context,
  }));

  // Removed competencies are hidden; the rest follow the HR team's priority.
  const catalogCompetencies: CatalogCompetency[] = ((competencies || []) as { id: string; code: string; name: string; category: string; description: string | null; priority?: number | null; sort_order?: number | null; active?: boolean | null }[])
    .filter((c) => c.active !== false)
    .sort(byPriority)
    .map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      category: c.category,
      description: c.description,
      priority: c.priority ?? 2,
    }));

  return (
    <div className="p-6 lg:p-10 max-w-5xl">
      <PageHeader
        title="New test"
        subtitle="Four short steps: a test for one position, or a general test of chosen competencies. You review every question before the test is published."
      />
      <NewAssessmentForm
        competencies={catalogCompetencies}
        engines={catalogEngines}
        defaultEngine={policy.defaultEngine}
        canUseAi={canUseAi}
        aiDisabledReason={
          !policy.enabled
            ? "AI generation is switched off in AI Governance."
            : !roleAllowed
              ? "Your role isn't allowed to generate AI drafts. You can still create empty drafts and ask an HR admin for generated ones."
              : usedCount >= policy.monthlyQuota
                ? "The monthly AI quota is used up. You can still create empty drafts."
                : !catalogEngines.some((e) => e.enabled && e.configured)
                  ? "No AI engine is set up yet. Ask the Super Admin to add one in AI engines. You can still create empty drafts."
                  : null
        }
        quota={{ used: usedCount, total: policy.monthlyQuota }}
        jobFamilies={jobFamilies}
        familyLinks={familyLinks}
        hasStrategy={hasStrategy}
      />
    </div>
  );
}
