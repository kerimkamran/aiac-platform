import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, Icon } from "@/components/ui";
import { requireRole, STAFF_ROLES } from "@/lib/authz";
import { PublishChecklist } from "../PublishChecklist";
import { publishAssessment } from "../../actions";
import { publishChecks, type CheckQuestion } from "@/lib/publish-checks";
import { flaggedCount } from "@/lib/critic";
import { loadKeyCheck } from "@/lib/key-check-server";
import { disputedCount } from "@/lib/judges";
import { casesById, flatPrompt } from "@/lib/case-files";
import { RATING_VALUES, responseFormatOf } from "@/lib/response-format";
import { en } from "@/i18n/en";

/** Read-only "exactly what the candidate sees" preview of an assessment,
 *  for builders to sanity-check before publishing. No timer, no proctoring,
 *  nothing is saved -- selecting options does nothing here. */
export default async function AssessmentPreviewPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRole(...STAFF_ROLES);
  const { id } = await params;
  const supabase = await createClient();

  const { data: assessment } = await supabase
    .from("assessments")
    .select("id, title, description, time_limit_minutes, status, generated_by")
    .eq("id", id)
    .single();
  if (!assessment) notFound();

  const { data: sections } = await supabase
    .from("assessment_sections")
    .select("id, title, sequence, competency_id, target_score, questions(*)")
    .eq("assessment_id", id)
    .order("sequence");

  type Q = {
    id: string;
    question_type: string;
    prompt: string;
    options: { key: string; text: string }[] | null;
    sequence: number;
    response_format?: string | null;
    case_file_id?: string | null;
    case_update?: string | null;
  };
  // Shared cases (Batch 46): shown in front of each linked question, as the
  // candidate reads them.
  const { data: caseRows } = await supabase.from("case_files").select("id, title, body").eq("assessment_id", id);
  const cases = casesById(caseRows as never);
  // The candidate's own instructions for the newer formats (English preview).
  const exam = en.candidate.exam;

  const checks = publishChecks({
    sections: (sections || []).map((s) => ({
      target_score: s.target_score,
      title: s.title,
      competency_id: s.competency_id,
      questions: (s.questions || []) as unknown as CheckQuestion[],
    })),
    keyCheck: (await loadKeyCheck(supabase, id, (sections || []).flatMap((s) => (s.questions || []) as unknown as Parameters<typeof loadKeyCheck>[2]))) ?? undefined,
  });

  const flagged = flaggedCount((sections || []).flatMap((s) => (s.questions || []) as { quality?: unknown }[]));

  return (
    <div className="p-6 lg:p-10 max-w-3xl mx-auto">
      <div className="flex items-center justify-between gap-4 mb-5">
        <Link
          href={`/staff/builder/${id}`}
          className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground font-medium"
        >
          <Icon name="arrowLeft" className="w-4 h-4" />
          Back to builder
        </Link>
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-accent-dark bg-accent-soft px-3 py-1.5 rounded-full">
          <Icon name="eye" className="w-3.5 h-3.5" />
          Candidate preview — nothing is saved
        </span>
      </div>

      <Card className="p-8 mb-5">
        <p className="text-sm font-semibold text-muted mb-2">Ready to begin</p>
        <h1 className="text-xl font-bold text-foreground mb-2">{assessment.title}</h1>
        {assessment.description && <p className="text-sm text-muted mb-4">{assessment.description}</p>}
        <span className="inline-flex items-center gap-1.5 text-xs text-muted font-semibold">
          <Icon name="timer" className="w-3.5 h-3.5" />
          {assessment.time_limit_minutes} minutes once started
        </span>
      </Card>

      {(sections || []).map((s, si) => {
        const qs = ((s.questions || []) as unknown as Q[]).sort((a, b) => a.sequence - b.sequence);
        return (
          <Card key={s.id} className="p-6 mb-5">
            <p className="text-sm font-semibold text-muted mb-4">
              Section {si + 1} · {s.title}
            </p>
            <div className="space-y-6">
              {qs.map((q, qi) => (
                <div key={q.id}>
                  <p className="text-sm text-foreground mb-3 whitespace-pre-line">
                    <span className="text-muted font-semibold mr-1.5">{qi + 1}.</span>
                    {flatPrompt(q, cases)}
                  </p>
                  {q.question_type === "mcq" && q.options ? (
                    <div className="space-y-2">
                      {responseFormatOf(q.response_format) === "rate_all" && (
                        <p className="text-xs text-muted">{exam.formatRateAll}</p>
                      )}
                      {responseFormatOf(q.response_format) === "best_worst" && (
                        <p className="text-xs text-muted">{exam.formatBestWorst}</p>
                      )}
                      {q.options.map((o) => (
                        <div
                          key={o.key}
                          className="border border-line rounded-xl px-4 py-3 text-sm text-muted"
                        >
                          <div className="flex items-start gap-3">
                            <span className="font-bold shrink-0">{o.key}</span>
                            <span>{o.text}</span>
                          </div>
                          {responseFormatOf(q.response_format) === "rate_all" && (
                            <p className="mt-2 pl-6 text-xs">
                              {RATING_VALUES.map((n) => `${n} ${exam[`rating${n}`]}`).join("  ·  ")}
                            </p>
                          )}
                          {responseFormatOf(q.response_format) === "best_worst" && (
                            <p className="mt-2 pl-6 text-xs">
                              {exam.mostEffective} · {exam.leastEffective}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="border border-dashed border-line rounded-xl px-4 py-6 text-xs text-muted">
                      Free-text answer box appears here
                    </div>
                  )}
                </div>
              ))}
              {qs.length === 0 && <p className="text-sm text-muted">No questions in this section yet.</p>}
            </div>
          </Card>
        );
      })}
      {(sections || []).length === 0 && (
        <Card className="p-8 text-center text-sm text-muted">No sections yet — add some in the builder first.</Card>
      )}

      {assessment.status !== "published" && (
        <Card className="p-6 mb-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm font-bold text-foreground">Ready to publish?</p>
            <p className="text-xs text-muted mt-0.5">Check the same list the builder uses before candidates can see this.</p>
          </div>
          <PublishChecklist title={assessment.title} checks={checks} aiDraft={!!assessment.generated_by} flagged={flagged} disputed={disputedCount((sections || []).flatMap((s) => (s.questions || []) as { quality?: unknown }[]))} action={publishAssessment.bind(null, id)} />
        </Card>
      )}
    </div>
  );
}
