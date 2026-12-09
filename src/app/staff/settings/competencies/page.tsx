import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getSessionProfile } from "@/lib/authz";
import { PageHeader, Card } from "@/components/ui";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { buttonClass } from "@/components/ui/Button";
import {
  COMPETENCY_CATEGORIES,
  INDICATOR_LEVELS,
  MAX_STRATEGY_CHARS,
  PRIORITIES,
  PRIORITY_LABELS,
  byPriority,
  priorityOf,
} from "@/lib/competency-admin";
import {
  createCompetency,
  deleteCompetency,
  moveCompetency,
  saveStrategy,
  setCompetencyActive,
  setCompetencyPriority,
  updateCompetency,
} from "./actions";
import StrategyPrioritiser from "./StrategyPrioritiser";

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "saved", variant: "success" },
];

const EDITOR_ROLES = ["hr_admin", "org_admin", "system_admin"];

const inputClass =
  "bg-surface border border-line-control rounded-xl px-3.5 py-2 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent";
const labelClass = "block text-xs font-semibold text-muted mb-1.5";

type Comp = {
  id: string;
  code: string;
  name: string;
  category: string;
  description: string | null;
  priority?: number | null;
  sort_order?: number | null;
  active?: boolean | null;
};
type Indicator = { competency_id: string; level: string; indicator_text: string };

const PRIORITY_STYLE: Record<number, string> = {
  1: "bg-accent/15 text-accent-dark",
  2: "bg-line/60 text-muted",
  3: "bg-line/40 text-muted",
};

function CompetencyFields({ c, indicators }: { c?: Comp; indicators?: Indicator[] }) {
  const id = c?.id ?? "new";
  const lines = (level: string) => (indicators || []).filter((i) => i.level === level).map((i) => i.indicator_text).join("\n");
  return (
    <>
      <div className="grid sm:grid-cols-[1fr_12rem] gap-3">
        <div>
          <label htmlFor={`name-${id}`} className={labelClass}>Name</label>
          <input id={`name-${id}`} name="name" defaultValue={c?.name} maxLength={120} required placeholder="For example: Strategic thinking" className={`w-full ${inputClass}`} />
        </div>
        <div>
          <label htmlFor={`code-${id}`} className={labelClass}>Code {c ? "" : "(optional)"}</label>
          <input id={`code-${id}`} name="code" defaultValue={c?.code} maxLength={40} required={!!c} placeholder="Made from the name" className={`w-full ${inputClass} font-mono`} />
        </div>
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`cat-${id}`} className={labelClass}>Category</label>
          <select id={`cat-${id}`} name="category" defaultValue={c?.category ?? "Core"} className={`w-full ${inputClass}`}>
            {COMPETENCY_CATEGORIES.map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`prio-${id}`} className={labelClass}>Priority</label>
          <select id={`prio-${id}`} name="priority" defaultValue={String(priorityOf(c?.priority))} className={`w-full ${inputClass}`}>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>{PRIORITY_LABELS[p]}{p === 1 ? " (strategic)" : ""}</option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor={`desc-${id}`} className={labelClass}>Description</label>
        <textarea id={`desc-${id}`} name="description" defaultValue={c?.description ?? ""} maxLength={2000} rows={2} className={`w-full ${inputClass}`} placeholder="What this competency means at the company." />
      </div>
      <div className="grid md:grid-cols-3 gap-3">
        {INDICATOR_LEVELS.map((level) => (
          <div key={level}>
            <label htmlFor={`ind-${level}-${id}`} className={labelClass}>{level} indicators (one per line)</label>
            <textarea id={`ind-${level}-${id}`} name={`ind_${level}`} defaultValue={lines(level)} rows={4} className={`w-full ${inputClass}`} />
          </div>
        ))}
      </div>
    </>
  );
}

export default async function CompetenciesPage({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string; show?: string }> }) {
  const { show } = await searchParams;
  const me = await getSessionProfile();
  if (!me || me.status !== "active" || !EDITOR_ROLES.includes(me.role)) {
    redirect("/staff?error=" + encodeURIComponent("Only HR admins, org admins and the super admin can manage competencies."));
  }

  const supabase = await createClient();
  const [{ data: compRows }, { data: indRows }, strategyRes] = await Promise.all([
    supabase.from("competencies").select("*"),
    supabase.from("competency_indicators").select("competency_id, level, indicator_text").order("id"),
    supabase.from("org_strategy").select("strategy, updated_at").eq("id", 1).maybeSingle(),
  ]);
  const migrated = !strategyRes.error;
  const strategy = (strategyRes.data?.strategy as string | undefined) ?? "";
  const all = ((compRows || []) as Comp[]).sort(byPriority);
  const active = all.filter((c) => c.active !== false);
  const removed = all.filter((c) => c.active === false);
  const indicators = (indRows || []) as Indicator[];
  const showRemoved = show === "removed";

  return (
    <div className="p-6 lg:p-10 max-w-5xl">
      <Link href="/staff/settings" className="text-sm text-muted hover:text-foreground font-medium">
        Back to settings
      </Link>
      <PageHeader
        title="Competencies and strategy"
        subtitle="The competency list New test chooses from, with each one's indicators and priority, and the company strategy the AI focuses on."
      />
      <ToastFromParams specs={TOAST_SPECS} />

      {!migrated && (
        <Card className="p-4 mb-6 bg-warning-soft border-warning/40">
          <p className="text-sm text-foreground">Database migration 0041 hasn&apos;t been run yet. Until it is, priorities, removing and the strategy can&apos;t be saved.</p>
        </Card>
      )}

      <Card className="p-6 mb-6 space-y-4" id="strategy">
        <div>
          <p className="text-sm font-bold text-foreground">Company strategy</p>
          <p className="text-xs text-muted">
            The AI sets cases in the situations this strategy creates, and uses it to choose and rank competencies when asked. Write goals, changes and trade-offs, not slogans. Never put confidential numbers here.
          </p>
        </div>
        <form action={saveStrategy} className="space-y-3">
          <textarea
            name="strategy"
            defaultValue={strategy}
            maxLength={MAX_STRATEGY_CHARS}
            rows={7}
            className={`w-full ${inputClass}`}
            placeholder="For example: Grow digital services revenue while keeping network quality the best in the country; move customer care to self-service; build leaders who decide with data and take ownership across units."
          />
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className={buttonClass({ size: "md" })}>Save strategy</button>
            <span className="text-xs text-muted">Up to {MAX_STRATEGY_CHARS} characters.</span>
          </div>
        </form>
        <StrategyPrioritiser competencies={active.map((c) => ({ id: c.id, name: c.name, category: c.category }))} hasStrategy={strategy.trim().length > 0} />
      </Card>

      <Card className="p-6 mb-6">
        <details>
          <summary className="text-sm font-bold text-foreground cursor-pointer">Add a competency</summary>
          <form action={createCompetency} className="space-y-3 mt-4">
            <CompetencyFields />
            <button type="submit" className={buttonClass({ size: "md" })}>Add competency</button>
          </form>
        </details>
      </Card>

      {COMPETENCY_CATEGORIES.map((cat) => {
        const list = active.filter((c) => c.category === cat);
        return (
          <section key={cat} className="mb-8">
            <h2 className="text-sm font-bold text-foreground mb-3">
              {cat} <span className="text-muted font-normal">({list.length})</span>
            </h2>
            {list.length === 0 && <p className="text-sm text-muted">None yet.</p>}
            <div className="space-y-2">
              {list.map((c) => {
                const p = priorityOf(c.priority);
                const mine = indicators.filter((i) => i.competency_id === c.id);
                return (
                  <Card key={c.id} id={`c-${c.id}`} className="p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-xs font-bold rounded-full px-2 py-0.5 ${PRIORITY_STYLE[p]}`}>{PRIORITY_LABELS[p]}</span>
                      <span className="text-sm font-semibold text-foreground flex-1 min-w-[10rem]">{c.name}</span>
                      <span className="text-xs text-muted font-mono">{c.code}</span>
                      <span className="text-xs text-muted">{mine.length} indicators</span>
                      <form action={moveCompetency.bind(null, c.id, "up")}>
                        <button type="submit" aria-label={`Move ${c.name} up`} className={buttonClass({ variant: "ghost", size: "sm" })}>↑</button>
                      </form>
                      <form action={moveCompetency.bind(null, c.id, "down")}>
                        <button type="submit" aria-label={`Move ${c.name} down`} className={buttonClass({ variant: "ghost", size: "sm" })}>↓</button>
                      </form>
                      {p !== 1 && (
                        <form action={setCompetencyPriority.bind(null, c.id, 1)}>
                          <button type="submit" className={buttonClass({ variant: "ghost", size: "sm" })}>Make High</button>
                        </form>
                      )}
                    </div>
                    <details className="mt-2">
                      <summary className="text-xs font-semibold text-accent-dark cursor-pointer">Edit</summary>
                      <form action={updateCompetency.bind(null, c.id)} className="space-y-3 mt-3">
                        <CompetencyFields c={c} indicators={mine} />
                        <div className="flex flex-wrap gap-2">
                          <button type="submit" className={buttonClass({ size: "md" })}>Save</button>
                        </div>
                      </form>
                      <div className="flex flex-wrap gap-2 mt-3 pt-3 border-t border-line">
                        <form action={setCompetencyActive.bind(null, c.id, false)}>
                          <button type="submit" className={buttonClass({ variant: "secondary", size: "sm" })}>Remove from New test</button>
                        </form>
                        <form action={deleteCompetency.bind(null, c.id)}>
                          <button type="submit" className={buttonClass({ variant: "ghost", size: "sm" })}>Delete for good (only if no test uses it)</button>
                        </form>
                      </div>
                    </details>
                  </Card>
                );
              })}
            </div>
          </section>
        );
      })}

      {removed.length > 0 && (
        <section className="mb-8">
          <Link href={showRemoved ? "/staff/settings/competencies" : "/staff/settings/competencies?show=removed"} className="text-sm font-semibold text-accent-dark">
            {showRemoved ? "Hide removed competencies" : `Show removed competencies (${removed.length})`}
          </Link>
          {showRemoved && (
            <div className="space-y-2 mt-3">
              {removed.map((c) => (
                <Card key={c.id} className="p-4 flex flex-wrap items-center gap-3 opacity-80">
                  <span className="text-sm text-foreground flex-1">{c.name} <span className="text-xs text-muted">({c.category})</span></span>
                  <form action={setCompetencyActive.bind(null, c.id, true)}>
                    <button type="submit" className={buttonClass({ variant: "secondary", size: "sm" })}>Restore</button>
                  </form>
                </Card>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
