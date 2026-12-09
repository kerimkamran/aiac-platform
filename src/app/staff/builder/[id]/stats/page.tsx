import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, Icon, PageHeader } from "@/components/ui";
import { Callout } from "@/components/ui/Callout";
import { requireRole, STAFF_ROLES } from "@/lib/authz";
import {
  computeItemStats,
  flagLabel,
  FIRM_ANSWERS,
  FINISHED_STATUSES,
  MIN_ANSWERS,
  type ItemStat,
  type StatsAttempt,
  type StatsQuestion,
  type StatsResponse,
} from "@/lib/item-stats";
import { RESPONSE_FORMAT_LABELS } from "@/lib/response-format";
import { exposureState, retireAfterOf } from "@/lib/exposure";

// Item statistics for one test (Batch 40). Staff only: the page checks the
// role, and every read goes through the signed-in user's session, so the
// staff-only RLS on questions and candidate_responses applies. Nothing here
// is shown to candidates.

const PAGE = 1000;
const ID_CHUNK = 100;

type Db = Awaited<ReturnType<typeof createClient>>;

// A read that fails part-way means the figures would be wrong, so the page
// shows an error instead of partial figures.
type Loaded<T> = { rows: T[]; failed: boolean };

// All answers of the given attempts, in pages (PostgREST returns at most
// 1000 rows per request) and in chunks of attempt ids (URL length).
async function loadResponses(supabase: Db, attemptIds: string[]): Promise<Loaded<StatsResponse>> {
  const rows: StatsResponse[] = [];
  for (let i = 0; i < attemptIds.length; i += ID_CHUNK) {
    const ids = attemptIds.slice(i, i + ID_CHUNK);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("candidate_responses")
        .select("candidate_assessment_id, question_id, score, selected_option")
        .in("candidate_assessment_id", ids)
        .order("id")
        .range(from, from + PAGE - 1);
      if (error || !data) return { rows, failed: true };
      rows.push(...(data as StatsResponse[]));
      if (data.length < PAGE) break;
    }
  }
  return { rows, failed: false };
}

// Every finished attempt of the test, in pages of 1000.
async function loadAttempts(supabase: Db, assessmentId: string): Promise<Loaded<StatsAttempt>> {
  const rows: StatsAttempt[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("candidate_assessments")
      .select("id, candidate_id, attempt_no, status")
      .eq("assessment_id", assessmentId)
      .in("status", [...FINISHED_STATUSES])
      .order("id")
      .range(from, from + PAGE - 1);
    if (error || !data) return { rows, failed: true };
    rows.push(...(data as StatsAttempt[]));
    if (data.length < PAGE) break;
  }
  return { rows, failed: false };
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const two = (n: number | null) => (n === null ? "—" : n.toFixed(2).replace(/^(-?)0\./, "$1."));
const snippet = (s: string) => (s.length > 160 ? `${s.slice(0, 157).trimEnd()}…` : s);

function formatLabel(s: ItemStat): string {
  return s.format === "open" ? "Open answer" : RESPONSE_FORMAT_LABELS[s.format];
}

export default async function ItemStatsPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRole(...STAFF_ROLES);
  const { id } = await params;
  const supabase = await createClient();

  const { data: assessment } = await supabase.from("assessments").select("id, title, status").eq("id", id).maybeSingle();
  if (!assessment) notFound();

  const [{ data: sections, error: sectionsError }, attemptsRead, { count: startedCount }, { data: qualitySettings }] = await Promise.all([
    supabase
      .from("assessment_sections")
      .select("id, title, sequence, questions(*)")
      .eq("assessment_id", id)
      .order("sequence"),
    loadAttempts(supabase, id),
    supabase.from("candidate_assessments").select("id", { count: "exact", head: true }).eq("assessment_id", id).neq("status", "invited"),
    supabase.from("app_settings").select("value").eq("key", "quality").maybeSingle(),
  ]);
  const retireAfter = retireAfterOf(qualitySettings?.value);
  const seenBy = startedCount ?? 0;
  const exposure = exposureState(seenBy, retireAfter);
  const responsesRead = sectionsError || attemptsRead.failed ? null : await loadResponses(supabase, attemptsRead.rows.map((a) => a.id));

  if (!responsesRead || responsesRead.failed) {
    return (
      <div className="p-6 lg:p-10 max-w-6xl">
        <Link href={`/staff/builder/${id}`} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground mb-5 font-medium">
          <Icon name="arrowLeft" className="w-4 h-4" />
          Back to the test
        </Link>
        <PageHeader title="Item statistics" subtitle={assessment.title} />
        <Callout tone="critical" title="The statistics couldn't be loaded">
          Some of the questions or answers couldn&apos;t be read, so no figures are shown rather than incomplete ones. Reload the page to try again.
        </Callout>
      </div>
    );
  }

  type Q = StatsQuestion & { prompt: string; sequence: number };
  const sectionList = (sections || []).map((s) => ({
    id: s.id as string,
    title: s.title as string,
    questions: ((s.questions || []) as unknown as Q[]).slice().sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)),
  }));
  const questions = sectionList.flatMap((s) => s.questions);
  const attempts = attemptsRead.rows;
  const responses = responsesRead.rows;
  const stats = computeItemStats({ questions, attempts, responses });
  const byId = new Map(stats.items.map((s) => [s.questionId, s]));
  const flaggedItems = stats.items.filter((s) => s.flags.length > 0).length;
  // Numbered through the whole test, as in the builder.
  const numberOf = new Map(questions.map((q, i) => [q.id, i + 1]));

  return (
    <div className="p-6 lg:p-10 max-w-6xl">
      <Link href={`/staff/builder/${id}`} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground mb-5 font-medium">
        <Icon name="arrowLeft" className="w-4 h-4" />
        Back to the test
      </Link>

      <PageHeader
        title="Item statistics"
        subtitle={`${assessment.title} · ${stats.attempts} finished attempt${stats.attempts === 1 ? "" : "s"} (each person's latest)`}
      />

      <p className={`text-sm mb-4 ${exposure === "fresh" ? "text-muted" : "font-semibold text-foreground"}`}>
        Seen by {seenBy} candidate{seenBy === 1 ? "" : "s"} (retirement limit {retireAfter}).
        {exposure === "over"
          ? " Over the limit: make a parallel version from the test page and archive this one."
          : exposure === "near"
            ? " Close to the limit: prepare a parallel version."
            : ""}
      </p>

      {!stats.enough ? (
        <Callout tone="info" title="Not enough answers yet" className="mb-6">
          The figures below are shown for interest only. Flags appear once {MIN_ANSWERS} people have finished the test, and the figures firm up at{" "}
          {FIRM_ANSWERS} or more.
        </Callout>
      ) : !stats.firm ? (
        <Callout tone="info" className="mb-6">
          Early figures: they firm up at {FIRM_ANSWERS} or more finished attempts.
        </Callout>
      ) : null}

      {stats.enough && (
        <p className="text-sm text-muted mb-6">
          {flaggedItems === 0 ? "No question is flagged." : `${flaggedItems} question${flaggedItems === 1 ? " is" : "s are"} flagged for a closer look.`}
        </p>
      )}

      <Card className="p-5 mb-6">
        <p className="text-sm font-bold text-foreground mb-2">How to read this</p>
        <ul className="text-sm text-muted space-y-1 list-disc pl-5">
          <li>
            <span className="font-semibold text-foreground">Difficulty</span> is the average score divided by 100. Higher is easier. Aim for .30 to .85.
          </li>
          <li>
            <span className="font-semibold text-foreground">Discrimination</span> compares each person&apos;s score on the question with their score on
            the rest of the test. At least .20 means stronger candidates do better on it.
          </li>
          <li>
            <span className="font-semibold text-foreground">Options</span>: every option should be chosen by at least 5% of people. For best and worst,
            an option counts when it is picked as either.
          </li>
          <li>Only finished attempts count, one per person (their latest). Questions without a score yet are left out.</li>
        </ul>
      </Card>

      {questions.length === 0 ? (
        <Card className="p-8 text-sm text-muted">This test has no questions.</Card>
      ) : (
        sectionList.map((section) => (
          <section key={section.id} className="mb-8">
            <h2 className="text-base font-bold text-foreground mb-3">{section.title}</h2>
            <div className="space-y-3">
              {section.questions.map((q) => {
                const s = byId.get(q.id)!;
                return (
                  <Card key={q.id} className="p-5">
                    <div className="flex flex-wrap items-start gap-3">
                      <p className="text-sm text-foreground min-w-0 flex-1">
                        <span className="font-semibold">Q{numberOf.get(q.id)}.</span> {snippet(q.prompt || "")}
                      </p>
                      <span className="text-xs font-semibold text-muted bg-surface-sunken rounded-full px-2.5 py-1">{formatLabel(s)}</span>
                    </div>

                    <dl className="mt-3 grid grid-cols-3 gap-3 max-w-md text-sm">
                      <div>
                        <dt className="text-xs text-muted">Answers</dt>
                        <dd className="font-semibold text-foreground tabular-nums">{s.answers}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted">Difficulty</dt>
                        <dd className="font-semibold text-foreground tabular-nums">{two(s.difficulty)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted">Discrimination</dt>
                        <dd className="font-semibold text-foreground tabular-nums">{two(s.discrimination)}</dd>
                      </div>
                    </dl>

                    {s.options && s.options.length > 0 && (
                      <table className="mt-3 text-sm">
                        <caption className="sr-only">Option choices</caption>
                        <thead>
                          <tr className="text-xs text-muted text-left">
                            <th scope="col" className="pr-6 font-semibold">Option</th>
                            {s.format === "best_worst" ? (
                              <>
                                <th scope="col" className="pr-6 font-semibold">Picked as best</th>
                                <th scope="col" className="pr-6 font-semibold">Picked as worst</th>
                              </>
                            ) : (
                              <th scope="col" className="pr-6 font-semibold">Chosen</th>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {s.options.map((o) => (
                            <tr key={o.key}>
                              <td className="pr-6 font-semibold">{o.key}</td>
                              {s.format === "best_worst" ? (
                                <>
                                  <td className="pr-6 tabular-nums">{s.picked ? pct(o.bestShare ?? 0) : "—"}</td>
                                  <td className="pr-6 tabular-nums">{s.picked ? pct(o.worstShare ?? 0) : "—"}</td>
                                </>
                              ) : (
                                <td className="pr-6 tabular-nums">{s.picked ? pct(o.share) : "—"}</td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}

                    {s.flags.length > 0 && (
                      <ul className="mt-3 flex flex-wrap gap-2">
                        {s.flags.map((f) => (
                          <li key={f.kind} className="inline-flex items-center gap-1.5 text-xs font-semibold text-warning bg-warning-soft rounded-full px-2.5 py-1">
                            <Icon name="alertTriangle" className="w-3.5 h-3.5" />
                            {flagLabel(f)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                );
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
