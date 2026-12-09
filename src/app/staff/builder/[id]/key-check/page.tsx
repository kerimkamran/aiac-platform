import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, Icon, PageHeader } from "@/components/ui";
import { Callout } from "@/components/ui/Callout";
import { Radio, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { requireStaff } from "@/lib/authz";
import { FAILURE_TYPE_LABELS, isFailureType, type KeyOption } from "@/lib/answer-key";
import {
  MIN_KEY_REVIEWERS,
  TOP_TWO_SHARE,
  keyCheckVerdict,
  questionHash,
  summarizeKeyChecks,
  type KeyCheckVerdict,
  type KeyReview,
} from "@/lib/key-check";
import { submitKeyReview, withdrawKeyReview } from "./actions";
import { casesById, flatPrompt } from "@/lib/case-files";
import { addGoldExample } from "@/app/admin/expert-agent/actions";
import { canManageEngines } from "@/lib/engine-rules";

// Expert key check (Batch 42, quality standard section 9). Each staff expert
// answers every multiple-choice item blind: the key, scores and rationales
// stay hidden until they submit their own picks. Then they see the key and
// the panel's tally. Staff only (requireStaff; key_reviews and questions are
// staff-only in RLS).

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "added", variant: "success" },
];

const letter = (i: number) => String.fromCharCode(65 + i);

function VerdictLine({ v }: { v: KeyCheckVerdict }) {
  if (v.status === "accepted") {
    return (
      <p className="text-sm font-semibold text-good">
        Key accepted by {v.reviewers} expert{v.reviewers === 1 ? "" : "s"} ({Math.round((v.topTwoShare ?? 0) * 100)}% chose the best or runner-up).
      </p>
    );
  }
  if (v.status === "rejected") {
    return (
      <p className="text-sm font-semibold text-critical">
        Key not accepted: {v.keyBest !== null && v.bestVotes.some((n, i) => i !== v.keyBest && n >= v.bestVotes[v.keyBest!]) ? "another option got as many or more votes" : `only ${Math.round((v.topTwoShare ?? 0) * 100)}% chose the best or runner-up`}. Rewrite or regenerate the item.
      </p>
    );
  }
  return (
    <p className="text-sm text-muted">
      {v.reviewers} of {MIN_KEY_REVIEWERS} expert answers so far{v.outdated > 0 ? ` (${v.outdated} older answer${v.outdated === 1 ? "" : "s"} no longer count: the item was edited)` : ""}.
    </p>
  );
}

export default async function KeyCheckPage({ params }: { params: Promise<{ id: string }> }) {
  const profile = await requireStaff();
  const { id } = await params;
  const supabase = await createClient();

  const { data: assessment } = await supabase.from("assessments").select("id, title, status").eq("id", id).maybeSingle();
  if (!assessment) notFound();

  const [{ data: sections }, reviewsRead, { data: caseRows }] = await Promise.all([
    supabase.from("assessment_sections").select("id, title, sequence, questions(*)").eq("assessment_id", id).order("sequence"),
    supabase.from("key_reviews").select("question_id, reviewer_id, best_index, worst_index, comment, question_hash").eq("assessment_id", id),
    supabase.from("case_files").select("id, title, body").eq("assessment_id", id),
  ]);
  const cases = casesById(caseRows as never);
  const missingTable = !!reviewsRead.error;
  const reviews = (reviewsRead.data || []) as (KeyReview & { question_id: string })[];

  type Q = { id: string; prompt: string; options: KeyOption[] | null; question_type: string; sequence: number | null; case_file_id?: string | null; case_update?: string | null };
  const items = (sections || []).flatMap((s) =>
    ((s.questions || []) as unknown as Q[])
      .filter((q) => q.question_type === "mcq" && (q.options?.length ?? 0) >= 2)
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
      // A linked question is shown and hashed with its case and stage update.
      .map((q) => ({ q: { ...q, prompt: flatPrompt(q, cases) }, sectionTitle: s.title as string }))
  );
  const rows = items.map(({ q, sectionTitle }) => {
    const options = q.options || [];
    const hash = questionHash(q.prompt || "", options.map((o) => o.text));
    const forQ = reviews.filter((r) => r.question_id === q.id);
    const mine = forQ.find((r) => r.reviewer_id === profile.id && r.question_hash === hash) ?? null;
    return { q, options, sectionTitle, mine, verdict: keyCheckVerdict(options, forQ, hash), comments: forQ.filter((r) => r.question_hash === hash && r.comment) };
  });
  const summary = summarizeKeyChecks(rows.map((r) => r.verdict));
  const todo = rows.filter((r) => !r.mine).length;

  return (
    <div className="p-6 lg:p-10 max-w-4xl">
      <Link href={`/staff/builder/${id}`} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground mb-5 font-medium">
        <Icon name="arrowLeft" className="w-4 h-4" />
        Back to the test
      </Link>
      <PageHeader title="Expert key check" subtitle={assessment.title} />
      <ToastFromParams specs={TOAST_SPECS} />

      {missingTable ? (
        <Callout tone="critical" title="Not set up yet" className="mb-6">
          The expert key check needs database migration 0036. Ask the Super Admin to run it, then reload this page.
        </Callout>
      ) : (
        <Card className="p-5 mb-6">
          <p className="text-sm text-foreground">
            Answer each question as an expert, <span className="font-semibold">before</span> you see the key. Pick the most effective option and,
            if you can, the least effective one. Your answer is saved under your name and the key is then shown.
          </p>
          <p className="text-sm text-muted mt-2">
            A key is accepted when at least {MIN_KEY_REVIEWERS} experts have answered the current wording, the keyed option gets the most votes, and
            at least {Math.round(TOP_TWO_SHARE * 100)}% chose the keyed best or the runner-up. Editing a question resets its answers.
          </p>
          <p className="text-sm text-foreground mt-3 font-semibold">
            {summary.accepted} accepted · {summary.rejected} not accepted · {summary.pending} waiting for answers · {todo} for you to answer
          </p>
        </Card>
      )}

      {rows.length === 0 ? (
        <Card className="p-8 text-sm text-muted">This test has no multiple-choice questions.</Card>
      ) : (
        <div className="space-y-4">
          {rows.map(({ q, options, sectionTitle, mine, verdict, comments }, i) => (
            <Card key={q.id} className="p-5" id={`q-${q.id}`}>
              <p className="text-xs text-muted mb-1">
                Q{i + 1} · {sectionTitle}
              </p>
              <p className="text-sm text-foreground whitespace-pre-line">{q.prompt}</p>

              {!mine && !missingTable ? (
                <form action={submitKeyReview.bind(null, id, q.id)} className="mt-4 space-y-4">
                  <fieldset>
                    <legend className="text-sm font-semibold text-foreground mb-1">Most effective</legend>
                    {options.map((o, oi) => (
                      <Radio key={oi} name="best" value={oi} required label={`${letter(oi)}. ${o.text}`} />
                    ))}
                  </fieldset>
                  <fieldset>
                    <legend className="text-sm font-semibold text-foreground mb-1">Least effective (optional)</legend>
                    {options.map((o, oi) => (
                      <Radio key={oi} name="worst" value={oi} label={letter(oi)} />
                    ))}
                  </fieldset>
                  <label className="block">
                    <span className="text-sm font-semibold text-foreground">Comment (optional)</span>
                    <Textarea name="comment" rows={2} maxLength={1000} placeholder="Why, or what makes the item unclear" className="mt-1" />
                  </label>
                  <SubmitButton pendingLabel="Saving…">Save my answer and show the key</SubmitButton>
                </form>
              ) : (
                <div className="mt-4 space-y-3">
                  <ul className="space-y-2">
                    {options.map((o, oi) => {
                      const isKey = verdict.keyBest === oi;
                      return (
                        <li key={oi} className={`rounded-lg border px-3 py-2 text-sm ${isKey ? "border-good bg-good-soft" : "border-line"}`}>
                          <p className="text-foreground">
                            <span className="font-semibold">{letter(oi)}.</span> {o.text}
                          </p>
                          <p className="text-xs text-muted mt-0.5">
                            Score {typeof o.score === "number" ? o.score : o.correct ? 100 : 0}
                            {isFailureType(o.failure_type) ? ` · ${FAILURE_TYPE_LABELS[o.failure_type]}` : ""}
                            {" · "}
                            {verdict.bestVotes[oi] ?? 0} expert{verdict.bestVotes[oi] === 1 ? "" : "s"} chose it as best
                            {mine?.best_index === oi ? " · your pick" : ""}
                            {mine?.worst_index === oi ? " · your least effective" : ""}
                          </p>
                          {o.rationale && <p className="text-xs text-muted mt-0.5">{o.rationale}</p>}
                        </li>
                      );
                    })}
                  </ul>
                  <VerdictLine v={verdict} />
                  {comments.length > 0 && (
                    <ul className="text-xs text-muted space-y-1">
                      {comments.map((c, ci) => (
                        <li key={ci}>“{c.comment}”</li>
                      ))}
                    </ul>
                  )}
                  {verdict.status === "accepted" && canManageEngines(profile.role, profile.status) && (
                    <form action={addGoldExample.bind(null, id, q.id)}>
                      <SubmitButton variant="secondary" size="sm" pendingLabel="Adding…">
                        Add as a gold example for the Expert Agent
                      </SubmitButton>
                    </form>
                  )}
                  {mine && (
                    <form action={withdrawKeyReview.bind(null, id, q.id)}>
                      <SubmitButton variant="secondary" size="sm" pendingLabel="Removing…">
                        Remove my answer
                      </SubmitButton>
                    </form>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
