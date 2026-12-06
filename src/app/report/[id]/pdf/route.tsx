import { NextResponse } from "next/server";
import { renderToBuffer } from "@react-pdf/renderer";
import { createClient } from "@/lib/supabase/server";
import { CandidateReportDocument, type ReportData } from "@/lib/pdf-report";
import { benchmarkPeerScores, buildExecutiveSummary, computeBenchmark, potentialFromCompetencies, talentBoxFor } from "@/lib/reporting";
import { normalizePurpose } from "@/lib/purpose";
import { readableRationale } from "@/lib/scoring";
import { getT } from "@/i18n/server";
import { pdfLang } from "@/lib/pdf-copy";
import { candidateReportReady } from "@/lib/result-release";
import { describeChoice } from "@/lib/answer-key";
import { describeResponse, responseFormatOf } from "@/lib/response-format";

export const runtime = "nodejs";

// The button is a plain link, so every failure goes back to a page with a
// readable, translated message, never raw JSON (Batch 33, UAT U6b).
function back(req: Request, path: string) {
  return NextResponse.redirect(new URL(path, req.url), 303);
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return back(req, `/login?next=${encodeURIComponent(`/report/${id}/pdf`)}`);

  const { data: viewer } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle();
  const viewerIsCandidateRole = viewer?.role === "candidate";
  const { lang: viewerLang, t: viewerDict } = await getT();
  const staffBack = (msg: string) => back(req, `/staff/reports/candidates/${id}?error=${encodeURIComponent(msg)}`);

  const { data: ca, error: caError } = await supabase
    .from("candidate_assessments")
    .select(
      "id, assessment_id, candidate_id, status, overall_score, submitted_at, tab_switch_count, feedback_released_at, candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, email, department), assessments(title, vacancy_title, purpose)"
    )
    .eq("id", id)
    .single();

  // RLS (candidate own / staff) already scoped the row away if unauthorized.
  if (caError && caError.code !== "PGRST116") {
    console.error("[report pdf] could not load attempt", id, caError);
  }
  if (!ca) {
    if (viewerIsCandidateRole) return back(req, "/candidate/results");
    return back(req, `/staff/reports/candidates?error=${encodeURIComponent(viewerDict.staff.report.pdfFailed)}`);
  }
  // Anyone looking at their own test gets the candidate copy, whatever their role
  // (a staff member taking an internal test is a candidate for that test) (CAN-B-21).
  const isCandidate = viewerIsCandidateRole || ca.candidate_id === user.id;

  // A candidate only gets the report once a person has reviewed it, and that
  // copy leaves out the AI rationale (plan v2, section 9, item 2). Row access
  // alone was not enough to stop an early download.
  // It also waits for HR to release the result (E-09). The result page uses
  // the same helper to decide whether to show the button at all.
  if (isCandidate && !candidateReportReady(ca)) {
    return back(req, `/candidate/results/${id}?pdf=pending`);
  }

  const candidate = ca.candidate as unknown as { full_name: string; email: string; department: string | null } | null;
  const assessment = ca.assessments as unknown as { title: string; vacancy_title: string | null; purpose: string | null } | null;
  const purpose = normalizePurpose(assessment?.purpose);

  // Camera turned off or covered (live integrity events, 0027). Staff only:
  // RLS returns nothing to a candidate, and the copy is reviewer-only anyway.
  const { data: cameraRows } = isCandidate
    ? { data: [] }
    : await supabase
        .from("integrity_event_counts")
        .select("kind, n")
        .eq("candidate_assessment_id", ca.id)
        .in("kind", ["camera_lost", "camera_covered"]);
  const cameraLostCount = ((cameraRows || []) as { n: number }[]).reduce((s, r) => s + (Number(r.n) || 0), 0);

  // Other candidates only: the same person's other attempts are not peers.
  const { data: peerScoresRaw } = await supabase
    .from("candidate_assessments")
    .select("overall_score")
    .eq("assessment_id", ca.assessment_id)
    .neq("candidate_id", ca.candidate_id)
    .not("overall_score", "is", null);
  const peerScores = benchmarkPeerScores(
    ca.overall_score,
    ((peerScoresRaw || []) as { overall_score: number }[]).map((p) => p.overall_score)
  );
  const benchmark = computeBenchmark(ca.overall_score, peerScores);
  const percentile = benchmark.percentile;
  const peerCount = benchmark.peerCount;

  const [{ data: competencyScores }, { data: responses }, { data: reviews }] = await Promise.all([
    supabase
      .from("candidate_competency_scores")
      .select("score, level, competencies(name, category)")
      .eq("candidate_assessment_id", id),
    // The candidate copy carries competency results only (Batch 33): test
    // items are staff-only, so their answers are not read at all.
    isCandidate
      ? Promise.resolve({ data: [] })
      : supabase
          .from("candidate_responses")
          .select("response_text, selected_option, score, ai_rationale, ai_score, reviewer_note, needs_review, questions(*)")
          .eq("candidate_assessment_id", id)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true }),
    supabase
      .from("candidate_reviews")
      .select("decision, comment, created_at, reviewer:profiles!candidate_reviews_reviewer_id_fkey(full_name)")
      .eq("candidate_assessment_id", id)
      .order("created_at", { ascending: false }),
  ]);

  const competencyLines = ((competencyScores || []) as unknown as { score: number; level: string; competencies: { name: string; category: string } | null }[])
    .filter((c) => c.competencies)
    .map((c) => ({ name: c.competencies!.name, category: c.competencies!.category, score: c.score, level: c.level }))
    .sort((a, b) => b.score - a.score);

  let boxLabel: string | null = null;
  if (ca.overall_score !== null && competencyLines.length > 0) {
    const { potential } = potentialFromCompetencies(ca.overall_score, competencyLines);
    boxLabel = talentBoxFor(ca.overall_score, potential).label;
  }

  const executiveSummary =
    ca.overall_score !== null && competencyLines.length > 0
      ? buildExecutiveSummary({
          candidateName: candidate?.full_name || "Candidate",
          overallScore: ca.overall_score,
          competencies: competencyLines,
          benchmark,
          boxLabel,
          purpose,
          words: viewerDict.staff.report,
        })
      : null;

  type QOpt = { key: string; text: string; correct?: boolean; score?: number };
  // Reviewer-only content never goes into a candidate's copy: the talent-matrix
  // placement, the recruiter summary, the integrity note, peer comparison and
  // reviewer comments.
  const reviewerView = !isCandidate;
  const data: ReportData = {
    candidateName: candidate?.full_name || "Candidate",
    candidateEmail: candidate?.email || "",
    assessmentTitle: assessment?.title || "Assessment",
    vacancyTitle: assessment?.vacancy_title || null,
    department: candidate?.department || null,
    overallScore: ca.overall_score,
    percentile: reviewerView ? percentile : null,
    peerAvg: reviewerView ? benchmark.peerAvg : null,
    peerCount: reviewerView ? peerCount : 0,
    boxLabel: reviewerView && boxLabel ? (viewerDict.staff.report.talentBoxes as Record<string, string>)[boxLabel] ?? boxLabel : null,
    executiveSummary: reviewerView ? executiveSummary : null,
    submittedAt: ca.submitted_at,
    tabSwitchCount: reviewerView ? ca.tab_switch_count || 0 : 0,
    cameraLostCount: reviewerView ? cameraLostCount : 0,
    competencies: competencyLines,
    responses: ((responses || []) as unknown as {
      response_text: string | null;
      selected_option: string | null;
      score: number;
      ai_rationale?: string | null;
      ai_score?: number | null;
      reviewer_note?: string | null;
      needs_review?: boolean | null;
      // response_format: 0033, read through questions(*).
      questions?: { prompt: string; question_type: string; options: QOpt[] | null; response_format?: string | null } | null;
    }[]).map((r) => {
      const format = r.questions?.question_type === "mcq" ? responseFormatOf(r.questions.response_format) : "single";
      // A reviewer's change (0023) keeps the machine score in ai_score and
      // the reason in reviewer_note; "agree" sets neither.
      const changed = !isCandidate && r.reviewer_note && r.ai_score !== null && r.ai_score !== undefined;
      return {
        prompt: r.questions?.prompt || "",
        answer:
          format !== "single"
            ? ""
            : r.questions?.question_type === "mcq"
            ? r.questions?.options?.find((o) => o.key === r.selected_option)?.text || r.selected_option || ""
            : r.response_text || r.selected_option || "",
        score: Number(r.score),
        rationale: isCandidate ? "" : readableRationale(r.ai_rationale),
        needsReview: !!r.needs_review,
        changedFrom: changed ? Number(r.ai_score) : null,
        reviewerNote: changed ? r.reviewer_note! : null,
        choice:
          !isCandidate && r.questions?.question_type === "mcq" && format === "single"
            ? describeChoice(r.questions?.options, r.selected_option)
            : null,
        formatAnswer:
          !isCandidate && format !== "single"
            ? { format, lines: describeResponse(format, r.questions?.options, r.selected_option) }
            : null,
      };
    }),
    decisions: !reviewerView ? [] : ((reviews || []) as unknown as { decision: string; comment: string; created_at: string; reviewer: { full_name: string } | null }[]).map(
      (d) => ({ decision: d.decision, comment: d.comment, reviewer: d.reviewer?.full_name || "Reviewer", createdAt: d.created_at })
    ),
    generatedAt: new Date().toISOString(),
    showAiRationale: !isCandidate,
    candidateCopy: isCandidate,
    // The fixed wording follows the language the downloader uses Vantage in.
    lang: pdfLang(viewerLang),
  };

  let buffer: Buffer;
  try {
    buffer = await renderToBuffer(<CandidateReportDocument data={data} />);
  } catch (e) {
    console.error("[report pdf] render failed", id, e);
    return isCandidate ? back(req, `/candidate/results/${id}?pdf=failed`) : staffBack(viewerDict.staff.report.pdfFailed);
  }

  const filename = `${(candidate?.full_name || "candidate").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-report.pdf`;

  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
