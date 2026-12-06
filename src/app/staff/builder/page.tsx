import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { createAssessment, deleteAssessment, duplicateAssessment, setAssessmentArchived } from "./actions";
import { Card, Icon, PageHeader, StatusBadge } from "@/components/ui";
import { ConfirmSubmitButton } from "@/components/ConfirmSubmitButton";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { LEVELS, isLevelKey } from "@/lib/levels";
import { buttonClass } from "@/components/ui/Button";
import { SubmitButton } from "@/components/ui/SubmitButton";

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "added", variant: "success" },
];

// AI generation can legitimately take 30-90+ seconds; give the underlying
// Server Action room to finish instead of racing an unnecessarily tight default.
export const maxDuration = 120;

const MODE_LABEL: Record<string, string> = {
  default_core: "Default · Core",
  default_leadership: "Default · Leadership",
  default_mix: "Default · Mix",
  generated: "Generated",
};

const ENGINE_LABEL: Record<string, string> = {
  claude: "Claude",
  fugu: "Sakana Fugu",
  kimi: "Kimi",
};

export default async function BuilderListPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; archived?: string; q?: string }>;
}) {
  const { archived: archivedParam, q: queryParam } = await searchParams;
  const showArchived = archivedParam === "1";
  const query = (queryParam || "").trim().toLowerCase();
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user?.id || "").maybeSingle();
  const isAdmin = profile?.role === "hr_admin" || profile?.role === "system_admin";

  const { data: assessments } = await Promise.resolve(
    supabase
      .from("assessments")
      .select(
        "id, title, description, status, time_limit_minutes, created_at, mode, engine, generated_at, purpose, content_language, target_level, vacancy_title, assessment_sections(id), questions:assessment_sections(questions(id)), generator:profiles!assessments_generated_by_fkey(full_name)"
      )
      .order("created_at", { ascending: false })
  );

  const listed = (assessments || []).filter((a) => (showArchived ? a.status === "archived" : a.status !== "archived"));
  const visible = listed.filter((a) => {
    if (query && !`${a.title} ${a.vacancy_title ?? ""}`.toLowerCase().includes(query)) return false;
    return true;
  });
  const archivedTotal = (assessments || []).filter((x) => x.status === "archived").length;

  return (
    <div className="p-6 lg:p-10 max-w-6xl">
      <PageHeader
        title="Assessment Builder"
        subtitle="Each assessment has a job title and a level. Draft it, review every question, then publish."
      />

      <ToastFromParams specs={TOAST_SPECS} />

      <div className="grid lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-3">
          {(() => {
            const archivedCount = archivedTotal;
            if (archivedCount === 0 && !showArchived) return null;
            return (
              <div className="flex justify-end">
                <Link
                  href={showArchived ? "/staff/builder" : "/staff/builder?archived=1"}
                  className="text-xs font-semibold text-muted hover:text-foreground"
                >
                  {showArchived ? "← Back to active assessments" : `Show archived (${archivedCount})`}
                </Link>
              </div>
            );
          })()}
          <form method="get" className="flex flex-wrap gap-2">
            {showArchived && <input type="hidden" name="archived" value="1" />}
            <input
              name="q"
              defaultValue={queryParam || ""}
              placeholder="Search by title or job title"
              aria-label="Search assessments"
              className="flex-1 min-w-[12rem] bg-surface border border-line-control rounded-xl px-3.5 py-2 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <button className="text-sm font-semibold border border-line rounded-xl px-4 py-2 hover:border-accent">Filter</button>
          </form>
          {visible.map((a) => {
            const generator = a.generator as unknown as { full_name: string } | null;
            return (
              <Card key={a.id} className={`relative p-5 group hover:border-accent transition-colors ${isAdmin ? "pr-12" : ""}`}>
                <Link href={`/staff/builder/${a.id}`} className="block">
                  <div className="flex items-center justify-between gap-4 mb-1.5">
                    <p className="font-bold text-foreground truncate">{a.title}</p>
                    <div className="flex items-center gap-2 shrink-0">
                      {a.mode !== "manual" && (
                        <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-accent-soft text-accent-dark ring-1 ring-inset ring-accent/20">
                          {MODE_LABEL[a.mode] || a.mode}
                        </span>
                      )}
                      <StatusBadge status={a.status} />
                    </div>
                  </div>
                  {a.description && <p className="text-xs text-muted line-clamp-1 mb-2.5">{a.description}</p>}
                  <p className="text-xs text-muted flex items-center gap-x-4 gap-y-1 flex-wrap mb-1.5">
                    <span className="font-medium text-foreground">{a.vacancy_title || a.title}</span>
                    {isLevelKey(a.target_level) && <span>{LEVELS[a.target_level].label}</span>}
                    <span className="capitalize">{a.purpose ?? "hiring"}</span>
                    <span>{a.content_language === "az" ? "Azərbaycan dili" : a.content_language === "ru" ? "Русский" : "English"}</span>
                    <span>
                      {(a.questions as unknown as { questions: unknown[] }[]).reduce((n, sec) => n + (sec.questions?.length ?? 0), 0)} questions
                    </span>
                  </p>
                  <p className="text-xs text-muted flex items-center gap-4 flex-wrap">
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="layers" className="w-3.5 h-3.5" />
                      {(a.assessment_sections || []).length} section{(a.assessment_sections || []).length === 1 ? "" : "s"}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="timer" className="w-3.5 h-3.5" />
                      {a.time_limit_minutes} min
                    </span>
                    <span>created {new Date(a.created_at).toLocaleDateString()}</span>
                    {a.mode !== "manual" && generator && (
                      <span className="inline-flex items-center gap-1.5 text-accent-dark">
                        <Icon name="wand" className="w-3.5 h-3.5" />
                        Generated by {generator.full_name} · {new Date(a.generated_at!).toLocaleDateString()} · via{" "}
                        {ENGINE_LABEL[a.engine || ""] || a.engine}
                      </span>
                    )}
                  </p>
                </Link>
                <div className="mt-3 pt-3 border-t border-line flex flex-wrap items-center gap-x-4 gap-y-2">
                  {a.status === "published" && (
                    <Link href={`/staff/invite?test=${a.id}`} className="text-xs font-semibold text-accent-dark hover:underline">
                      Invite or assign
                    </Link>
                  )}
                  {a.status === "draft" && (
                    <Link href={`/staff/builder/${a.id}`} className="text-xs font-semibold text-accent-dark hover:underline">
                      Review and publish to assign
                    </Link>
                  )}
                  <form action={duplicateAssessment.bind(null, a.id)}>
                    <SubmitButton variant="ghost" size="sm" pendingLabel="Copying…">
                      Duplicate
                    </SubmitButton>
                  </form>
                  <form action={setAssessmentArchived.bind(null, a.id, a.status !== "archived")}>
                    <SubmitButton variant="ghost" size="sm" pendingLabel={a.status === "archived" ? "Restoring…" : "Archiving…"}>
                      {a.status === "archived" ? "Restore" : "Archive"}
                    </SubmitButton>
                  </form>
                  {a.status === "draft" && (
                    <span className="text-xs text-muted ml-auto">Still a draft. Candidates can&apos;t see it until you publish.</span>
                  )}
                </div>
                {isAdmin && (
                  <form action={deleteAssessment.bind(null, a.id)} className="absolute top-4 right-4">
                    <ConfirmSubmitButton
                      confirmMessage={`Delete "${a.title}"? This removes all its sections, questions, invitations, and candidate results. This can't be undone.`}
                      icon="trash"
                      label={`Delete "${a.title}"`}
                      className="p-1.5 rounded-lg text-muted hover:text-critical hover:bg-critical-soft transition-colors"
                      compact
                    />
                  </form>
                )}
              </Card>
            );
          })}
          {visible.length === 0 && listed.length > 0 && <p className="text-sm text-muted">No assessments match that search.</p>}
          {(!assessments || assessments.length === 0) && (
            <Card className="p-8 text-center">
              <p className="font-semibold text-foreground">No assessments yet</p>
              <p className="text-sm text-muted mt-1">Start one with New test on the right.</p>
            </Card>
          )}
        </div>

        <div className="space-y-6">
          <Card className="p-6 space-y-4">
            <p className="font-bold text-foreground text-sm flex items-center gap-2">
              <Icon name="plus" className="w-4 h-4 text-accent-dark" />
              New test
            </p>
            <p className="text-xs text-muted">
              Start from a job title and a level. Add the job description or notes if you have them, and the AI drafts questions you review before anything is published.
            </p>
            <Link
              href="/staff/builder/new"
              className={buttonClass({ size: "md", className: "block text-center" })}
            >
              Start a new test
            </Link>
          </Card>

          <details className="group">
            <summary className="cursor-pointer text-xs font-semibold text-muted hover:text-foreground">Create a blank draft instead</summary>
            <Card className="p-6 mt-3">
              <form action={createAssessment} className="space-y-4">
                <input
                  name="title"
                  required
                  placeholder="e.g. Graduate Trainee — Core Assessment"
                  className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
                />
                <textarea
                  name="description"
                  placeholder="What this assessment measures and who it's for…"
                  rows={3}
                  className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
                />
                <div>
                  <label className="text-xs font-semibold text-muted block mb-1.5" htmlFor="blank_time_limit">Time limit (minutes, optional)</label>
                  <input
                    id="blank_time_limit"
                    name="time_limit_minutes"
                    type="number"
                    min={5}
                    max={480}
                    placeholder="Suggested from the questions"
                    className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
                  />
                  <p className="text-xs text-muted mt-1.5">Leave it empty and the limit follows the questions you add. You can change it later.</p>
                </div>
                <button className="w-full border border-line rounded-xl py-2.5 text-sm font-semibold hover:border-accent">Create blank draft</button>
                <p className="text-xs text-muted">Drafts stay private until you publish. You&apos;ll add sections and questions by hand.</p>
              </form>
            </Card>
          </details>
        </div>
      </div>
    </div>
  );
}
