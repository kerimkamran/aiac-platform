import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getSessionProfile } from "@/lib/authz";
import { PageHeader, Card } from "@/components/ui";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { buttonClass } from "@/components/ui/Button";
import { createJobFamily, renameJobFamily, saveJobFamilyCompetencies, setJobFamilyActive } from "./actions";

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "saved", variant: "success" },
];

const EDITOR_ROLES = ["hr_admin", "org_admin", "system_admin"];

const inputClass =
  "bg-surface border border-line-control rounded-xl px-3.5 py-2 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent";

export default async function JobFamiliesPage({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string }> }) {
  await searchParams;
  const me = await getSessionProfile();
  if (!me || me.status !== "active" || !EDITOR_ROLES.includes(me.role)) {
    redirect("/staff?error=" + encodeURIComponent("Only HR admins, org admins and the super admin can manage job families."));
  }

  const supabase = await createClient();
  const [{ data: families }, { data: links }, { data: functional }] = await Promise.all([
    supabase.from("job_families").select("id, name, sort_order, active").order("sort_order").order("name"),
    supabase.from("competency_job_families").select("competency_id, job_family_id"),
    supabase.from("competencies").select("id, code, name").eq("category", "Functional").order("name"),
  ]);

  const comps = functional || [];
  const linkSet = new Set((links || []).map((l) => `${l.job_family_id}:${l.competency_id}`));

  return (
    <div className="p-6 lg:p-10 max-w-4xl">
      <Link href="/staff/settings" className="text-sm text-muted hover:text-foreground font-medium">
        Back to settings
      </Link>
      <PageHeader
        title="Job families"
        subtitle="Group the Functional competencies by job family. New test then shows them under these headings. Competencies you don't tick anywhere appear under Other."
      />
      <ToastFromParams specs={TOAST_SPECS} />

      <Card className="p-6 mb-6">
        <form action={createJobFamily} className="flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-[14rem]">
            <label htmlFor="new-family" className="block text-xs font-semibold text-muted mb-1.5">
              New job family
            </label>
            <input id="new-family" name="name" maxLength={80} required placeholder="For example: Network engineering" className={`w-full ${inputClass}`} />
          </div>
          <button type="submit" className={buttonClass({ size: "md" })}>
            Add
          </button>
        </form>
      </Card>

      {(families || []).length === 0 && <p className="text-sm text-muted">No job families yet. Until you add some, New test lists Functional competencies alphabetically.</p>}

      <div className="space-y-6">
        {(families || []).map((f) => {
          const count = comps.filter((c) => linkSet.has(`${f.id}:${c.id}`)).length;
          return (
            <Card key={f.id} className={`p-6 space-y-4 ${f.active ? "" : "opacity-75"}`}>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <form action={renameJobFamily.bind(null, f.id)} className="flex flex-wrap items-end gap-3 flex-1">
                  <div className="flex-1 min-w-[12rem]">
                    <label htmlFor={`name-${f.id}`} className="block text-xs font-semibold text-muted mb-1.5">
                      Name {f.active ? "" : "(switched off)"}
                    </label>
                    <input id={`name-${f.id}`} name="name" defaultValue={f.name} maxLength={80} required className={`w-full ${inputClass}`} />
                  </div>
                  <button type="submit" className={buttonClass({ variant: "secondary", size: "md" })}>
                    Rename
                  </button>
                </form>
                <form action={setJobFamilyActive.bind(null, f.id, !f.active)}>
                  <button type="submit" className={buttonClass({ variant: "ghost", size: "md" })}>
                    {f.active ? "Switch off" : "Switch on"}
                  </button>
                </form>
              </div>

              <form action={saveJobFamilyCompetencies.bind(null, f.id)} className="space-y-3">
                <p className="text-xs font-semibold text-muted">
                  Functional competencies in this family ({count} of {comps.length})
                </p>
                {comps.length === 0 ? (
                  <p className="text-sm text-muted">There are no Functional competencies yet.</p>
                ) : (
                  <div className="grid sm:grid-cols-2 gap-2">
                    {comps.map((c) => (
                      <label key={c.id} className="flex items-start gap-2.5 text-sm rounded-xl border border-line bg-surface px-3 py-2 cursor-pointer">
                        <input
                          type="checkbox"
                          name="competency_id"
                          value={c.id}
                          defaultChecked={linkSet.has(`${f.id}:${c.id}`)}
                          className="mt-0.5 w-4 h-4 accent-[color:var(--brand)]"
                        />
                        <span className="text-foreground">{c.name}</span>
                      </label>
                    ))}
                  </div>
                )}
                <button type="submit" className={buttonClass({ size: "md" })}>
                  Save competencies
                </button>
              </form>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
