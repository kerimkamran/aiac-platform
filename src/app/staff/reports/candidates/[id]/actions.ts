"use server";

import { deadlineFromDate } from "@/lib/deadline";
import { DECISION_OPTIONS, normalizePurpose } from "@/lib/purpose";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireRole, STAFF_ROLES, getSessionProfile, logAudit, logAuditOrThrow } from "@/lib/authz";
import { SCORE_ADMIN_ROLES, canChangeScore, checkScoreChange } from "@/lib/score-change";
import { clampExtra } from "@/lib/exam-time";
import { createAdminClient } from "@/lib/supabase/admin";
import { recomputeTotals } from "@/lib/score-attempt";
import { emailConfigured, pickLang, resultPath, resultReadyEmail, resultReadyNotice, sendEmail } from "@/lib/email";
import { canReleaseResult, mailErrorCode, releaseOutcome } from "@/lib/result-release";

export async function submitReview(candidateAssessmentId: string, formData: FormData) {
  await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const decision = String(formData.get("decision") || "");
  const comment = String(formData.get("comment") || "");
  const back = `/staff/reports/candidates/${candidateAssessmentId}`;

  const { data: target } = await supabase
    .from("candidate_assessments")
    .select("status, candidate_id, assessments(purpose)")
    .eq("id", candidateAssessmentId)
    .maybeSingle();
  if (!target) redirect("/staff/reports/candidates?error=" + encodeURIComponent("That assessment was not found."));
  const purpose = normalizePurpose((target!.assessments as unknown as { purpose: string | null } | null)?.purpose);
  const allowedDecisions = DECISION_OPTIONS[purpose].map((o) => o.v);

  // Nobody decides on their own assessment.
  if (target.candidate_id === user!.id) {
    redirect(`${back}?error=` + encodeURIComponent("This is your own assessment. Another reviewer needs to decide."));
  }
  // A decision needs a submitted assessment. Deciding earlier would lock the
  // candidate out of a test they have not taken yet.
  if (!["submitted", "scored", "reviewed"].includes(target.status)) {
    redirect(`${back}?error=` + encodeURIComponent("The candidate hasn't submitted yet, so a decision can't be recorded."));
  }
  if (!allowedDecisions.includes(decision)) {
    redirect(`${back}?error=` + encodeURIComponent("Choose one of the decisions offered for this assessment."));
  }
  // A negative decision always carries a short reason (plan F6).
  const negative = ["reject", "not_yet_ready"].includes(decision);
  if (negative && comment.trim().length < 3) {
    redirect(`${back}?error=` + encodeURIComponent("Add a short reason before recording this decision."));
  }

  // STF-B-12: two reviewers can otherwise decide at once with neither knowing.
  // A second reviewer whose page loaded before the first one decided had no
  // way to see that -- surface it instead of quietly layering on a second
  // decision. `force` is set once the reviewer has seen that banner and
  // chosen to add their decision anyway; `loaded_at` is the page's own
  // render time, sent back unchanged by the form.
  const loadedAtMs = Number(formData.get("loaded_at"));
  const force = formData.get("force") === "1";
  if (!force && Number.isFinite(loadedAtMs)) {
    const { data: raceReview } = await supabase
      .from("candidate_reviews")
      .select("decision, created_at, reviewer:profiles!candidate_reviews_reviewer_id_fkey(full_name)")
      .eq("candidate_assessment_id", candidateAssessmentId)
      .neq("reviewer_id", user!.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (raceReview && new Date(raceReview.created_at as string).getTime() > loadedAtMs) {
      const reviewerName = (raceReview.reviewer as unknown as { full_name: string } | null)?.full_name || "Another reviewer";
      redirect(
        `${back}?conflictBy=${encodeURIComponent(reviewerName)}&conflictAs=${encodeURIComponent(raceReview.decision)}` +
          `&conflictDecision=${encodeURIComponent(decision)}&conflictComment=${encodeURIComponent(comment)}`
      );
    }
  }

  // A double click sends the same decision twice; the second is ignored (STF-B-08).
  const { data: latest } = await supabase
    .from("candidate_reviews")
    .select("decision, comment, created_at")
    .eq("candidate_assessment_id", candidateAssessmentId)
    .eq("reviewer_id", user!.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const repeat =
    latest && latest.decision === decision && (latest.comment || "") === comment && Date.now() - new Date(latest.created_at as string).getTime() < 15_000;

  if (!repeat) {
    const { error: insertError } = await supabase.from("candidate_reviews").insert({
      candidate_assessment_id: candidateAssessmentId,
      reviewer_id: user!.id,
      decision,
      comment,
    });
    if (insertError) redirect(`${back}?error=` + encodeURIComponent("The decision was not saved: " + insertError.message));

    const { error: statusError } = await supabase
      .from("candidate_assessments")
      .update({ status: "reviewed" })
      .eq("id", candidateAssessmentId);
    if (statusError) redirect(`${back}?error=` + encodeURIComponent("The decision was saved, but the status did not change: " + statusError.message));
  }

  revalidatePath(`/staff/reports/candidates/${candidateAssessmentId}`);
  // Land back on the page with a clear "saved" message and a way to the next
  // candidate waiting for a decision.
  redirect(`${back}?decided=${decision}`);
}

export async function requestManagerSignoff(candidateAssessmentId: string) {
  await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: ca } = await supabase
    .from("candidate_assessments")
    .select("id, assessments(title), candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, manager_id)")
    .eq("id", candidateAssessmentId)
    .single();

  const candidate = ca?.candidate as unknown as { full_name: string; manager_id: string | null } | null;
  const assessment = ca?.assessments as unknown as { title: string } | null;
  if (!candidate?.manager_id) {
    revalidatePath(`/staff/reports/candidates/${candidateAssessmentId}`);
    return;
  }

  await supabase.from("promotion_signoffs").insert({
    candidate_assessment_id: candidateAssessmentId,
    requested_by: user!.id,
    manager_id: candidate.manager_id,
    status: "pending",
  });

  await supabase.from("notifications").insert({
    user_id: candidate.manager_id,
    title: "Promotion sign-off requested",
    body: `Your input is requested on ${candidate.full_name}'s promotion review for "${assessment?.title || "an assessment"}".`,
    link: `/candidate/signoffs`,
  });

  revalidatePath(`/staff/reports/candidates/${candidateAssessmentId}`);
}

// Deleting a recording destroys evidence, so it is an admin act (Batch 32):
// hr_admin, org_admin or system_admin only. The file path is read from the
// recording row of this attempt, never taken from the form, and the deletion
// is recorded in the audit log before anything is removed.
export async function deleteProctoringRecording(candidateAssessmentId: string, recordingId: string) {
  const profile = await requireRole(...SCORE_ADMIN_ROLES);
  const supabase = await createClient();
  const back = `/staff/reports/candidates/${candidateAssessmentId}`;
  const fail = (m: string): never => redirect(`${back}?error=` + encodeURIComponent(m));

  const { data: rec } = await supabase
    .from("proctoring_recordings")
    .select("id, storage_path, deleted_at")
    .eq("id", recordingId)
    .eq("candidate_assessment_id", candidateAssessmentId)
    .maybeSingle();
  if (!rec || rec.deleted_at) fail("That recording was not found for this attempt.");
  const storagePath = (rec!.storage_path as string | null) ?? null;

  try {
    await logAuditOrThrow({
      module: "reports",
      action: "proctoring_recording_deleted",
      targetType: "proctoring_recording",
      targetId: recordingId,
      details: { candidate_assessment_id: candidateAssessmentId, recording_id: recordingId, storage_path: storagePath, role: profile.role },
    });
  } catch {
    fail("The recording was not deleted because the deletion could not be recorded in the audit log. Try again.");
  }

  if (storagePath) {
    const { error: storageError } = await supabase.storage.from("proctoring").remove([storagePath]);
    if (storageError) fail("The recording file could not be deleted: " + storageError.message);
  }
  const { error } = await supabase
    .from("proctoring_recordings")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", recordingId)
    .eq("candidate_assessment_id", candidateAssessmentId);
  if (error) fail("The recording was not marked as deleted: " + error.message);

  revalidatePath(back);
}

// Releases the developmental feedback view to the candidate (Phase 2).
// Admin-only: this is a deliberate, auditable act -- candidates always see
// their scores once reviewed, but the growth-framed feedback narrative only
// appears after an admin decides the process is complete.
// Release the result to the candidate and tell them (Batch 33, UAT U6).
// One click: sets feedback_released_at (which unlocks the full report), sends
// an in-app notice and the "Your result is ready" email in the test's
// language, then tells the admin exactly what happened. The message never
// says what was decided. Admins only (hr_admin, org_admin, system_admin,
// matching is_admin_role() and the database trigger from 0028). Pressing it
// again after a release sends the notice again without changing the date.
export async function releaseFeedback(candidateAssessmentId: string) {
  const back = `/staff/reports/candidates/${candidateAssessmentId}`;
  const profile = await getSessionProfile();
  if (!profile) redirect("/login");
  if (profile.status !== "active" || !canReleaseResult(profile.role)) {
    redirect(`${back}?error=` + encodeURIComponent("Only an HR admin can release a result."));
  }
  const supabase = await createClient();

  const { data: ca, error: loadError } = await supabase
    .from("candidate_assessments")
    .select(
      "status, candidate_id, feedback_released_at, candidate:profiles!candidate_assessments_candidate_id_fkey(full_name, email), assessments(title, content_language)"
    )
    .eq("id", candidateAssessmentId)
    .maybeSingle();
  if (loadError) console.error("[release] could not load attempt", candidateAssessmentId, loadError);
  if (!ca) redirect(`${back}?error=` + encodeURIComponent("This result could not be found."));
  if (ca!.status !== "reviewed") {
    redirect(`${back}?error=` + encodeURIComponent("Record a decision before releasing the result."));
  }

  const firstRelease = !ca!.feedback_released_at;
  if (firstRelease) {
    const { error } = await supabase
      .from("candidate_assessments")
      .update({ feedback_released_at: new Date().toISOString() })
      .eq("id", candidateAssessmentId);
    if (error) redirect(`${back}?error=` + encodeURIComponent("The result was not released: " + error.message));
  }

  const candidate = ca!.candidate as unknown as { full_name: string | null; email: string | null } | null;
  const test = ca!.assessments as unknown as { title: string | null; content_language: string | null } | null;
  const lang = pickLang(test?.content_language);
  const title = test?.title || "Vantage";

  const notice = resultReadyNotice({ lang, title });
  const { error: noticeErr } = await supabase.rpc("notify_user", {
    p_user_id: ca!.candidate_id,
    p_title: notice.title,
    p_body: notice.body,
    p_link: resultPath(candidateAssessmentId),
  });
  const noticeError = noticeErr ? noticeErr.message : null;

  const configured = emailConfigured();
  let emailError: string | null = null;
  if (configured) {
    if (!candidate?.email) {
      emailError = "the candidate has no email address";
    } else {
      emailError = await sendEmail({
        to: candidate.email,
        ...resultReadyEmail({ lang, name: candidate.full_name || "", title, id: candidateAssessmentId }),
      });
    }
  }
  const outcome = releaseOutcome({ emailConfigured: configured, emailError });
  // The full mail-server text can quote the candidate's address: it goes to
  // the server log and the audit log, and only a short code goes in the URL.
  const mailCode = emailError ? mailErrorCode(emailError) : null;
  if (emailError) console.error(`[release] result email for attempt ${candidateAssessmentId} failed (${mailCode}): ${emailError}`);

  await logAudit({
    module: "reports",
    action: firstRelease ? "feedback_released" : "result_notice_resent",
    targetId: candidateAssessmentId,
    targetUserId: ca!.candidate_id,
    details: {
      candidate_assessment_id: candidateAssessmentId,
      email: outcome,
      email_error: emailError,
      email_error_code: mailCode,
      email_language: lang,
      in_app_notice: noticeError ? "failed" : "sent",
      in_app_error: noticeError,
    },
  });

  revalidatePath(back);
  const qs = new URLSearchParams({ released: outcome });
  if (mailCode) qs.set("mailCode", mailCode);
  if (noticeError) qs.set("noticeError", noticeError.slice(0, 300));
  redirect(`${back}?${qs.toString()}#release`);
}

// Extra time for one candidate (Clear Horizon D4, migration 0018). Staff only;
// the database trigger enforces the same rule. Quietly does nothing if the
// migration has not been applied yet.
export async function setExtraTime(candidateAssessmentId: string, formData: FormData) {
  await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const minutes = clampExtra(Number(formData.get("extra_minutes")));
  await supabase
    .from("candidate_assessments")
    .update({ extra_minutes: minutes })
    .eq("id", candidateAssessmentId)
    .in("status", ["invited", "in_progress"]);
  revalidatePath(`/staff/reports/candidates/${candidateAssessmentId}`);
}

// Move or clear one candidate's deadline (CAN-X-01). The candidate page tells
// people to ask HR for more time; this is the control behind that sentence.
export async function setDeadline(candidateAssessmentId: string, formData: FormData) {
  await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const back = `/staff/reports/candidates/${candidateAssessmentId}`;
  const result = deadlineFromDate(String(formData.get("due_date") || ""));
  if (!result.ok) redirect(`${back}?error=` + encodeURIComponent(result.error));
  const { error } = await supabase
    .from("candidate_assessments")
    .update({ due_at: result.iso })
    .eq("id", candidateAssessmentId)
    .in("status", ["invited", "in_progress"]);
  if (error) redirect(`${back}?error=` + encodeURIComponent(error.message));
  await logAudit({
    module: "reports",
    action: "deadline_changed",
    targetId: candidateAssessmentId,
    details: { candidate_assessment_id: candidateAssessmentId, due_at: result.iso },
  });
  revalidatePath(back);
}

// A reviewer confirms (agree) or corrects (change) the score for one answer.
// Confirming clears the "needs review" flag. A change keeps the AI's score in
// ai_score, saves the reason, adds a row to response_score_changes (0028) and
// recalculates the candidate's totals. Written with the server key because
// candidates' score rows are not writable by users.
//
// Batch 32 (UAT U4): a multiple-choice score is set by the answer key; only
// hr_admin, org_admin and system_admin may change it (checkScoreChange). Every
// change and every confirmation is written to the audit log first; if that
// write fails, nothing is changed.
export async function reviewAnswer(candidateAssessmentId: string, responseId: string, formData: FormData) {
  const profile = await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const back = `/staff/reports/candidates/${candidateAssessmentId}`;
  const fail = (m: string): never => redirect(`${back}?error=` + encodeURIComponent(m));

  const { data: target } = await supabase
    .from("candidate_assessments")
    .select("status, candidate_id")
    .eq("id", candidateAssessmentId)
    .maybeSingle();
  if (!target) fail("That assessment was not found.");
  if (target!.candidate_id === profile.id) fail("This is your own assessment. Another reviewer needs to review it.");
  if (!["scored", "reviewed"].includes(target!.status)) fail("This assessment is not ready for review yet.");

  const admin = createAdminClient();
  if (!admin) fail("Reviewing answers needs the server key to be set up. Ask your administrator.");
  const db = admin!;

  const { data: rowData } = await db
    .from("candidate_responses")
    .select("id, score, ai_score, questions(question_type)")
    .eq("id", responseId)
    .eq("candidate_assessment_id", candidateAssessmentId)
    .maybeSingle();
  if (!rowData) fail("That answer was not found.");
  const row = rowData as unknown as { id: string; score: number | null; ai_score: number | null; questions: { question_type: string } | null };
  const questionType = row.questions?.question_type ?? null;
  const from = row.score === null ? null : Number(row.score);
  const auditBase = {
    module: "reports",
    targetType: "candidate_response",
    targetId: responseId,
    targetUserId: target!.candidate_id as string,
  };
  const recordOrFail = async (action: string, details: Record<string, unknown>) => {
    try {
      await logAuditOrThrow({ ...auditBase, action, details });
    } catch {
      fail("Nothing was saved because the change could not be recorded in the audit log. Try again.");
    }
  };

  const mode = String(formData.get("mode") || "agree");
  const now = new Date().toISOString();
  if (mode === "change") {
    const check = checkScoreChange({ role: profile.role, questionType, score: formData.get("score"), note: formData.get("note") });
    if (!check.ok) {
      if (!canChangeScore(profile.role, questionType)) {
        await logAudit({
          ...auditBase,
          action: "answer_score_changed",
          result: "denied",
          details: { response_id: responseId, candidate_assessment_id: candidateAssessmentId, question_type: questionType, role: profile.role },
        });
      }
      fail(check.error);
    }
    const ok = check as Extract<typeof check, { ok: true }>;
    if (from !== null && ok.score === Math.round(from)) fail("That is already the score. Use Agree to confirm it.");

    const details = {
      response_id: responseId,
      candidate_assessment_id: candidateAssessmentId,
      question_type: questionType,
      from,
      to: ok.score,
      note: ok.note,
    };
    await recordOrFail("answer_score_changed", details);

    const { error: historyError } = await db.from("response_score_changes").insert({
      response_id: responseId,
      candidate_assessment_id: candidateAssessmentId,
      changed_by: profile.id,
      from_score: from,
      to_score: ok.score,
      note: ok.note,
    });
    if (historyError) {
      await logAudit({ ...auditBase, action: "answer_score_changed", result: "error", details: { ...details, stage: "history" } });
      fail("The score was not changed: its history could not be saved. Has migration 0028 been run?");
    }

    const { error } = await db
      .from("candidate_responses")
      .update({
        ai_score: row.ai_score ?? from,
        score: ok.score,
        reviewer_note: ok.note,
        reviewed_by: profile.id,
        reviewed_at: now,
        needs_review: false,
      })
      .eq("id", responseId);
    if (error) {
      await logAudit({ ...auditBase, action: "answer_score_changed", result: "error", details: { ...details, stage: "score" } });
      fail("The score was not saved. Has migration 0023 been run?");
    }
    const totals = await recomputeTotals(db, candidateAssessmentId);
    if (!totals.ok) fail(totals.error || "The totals could not be updated.");
  } else {
    await recordOrFail("answer_score_confirmed", {
      response_id: responseId,
      candidate_assessment_id: candidateAssessmentId,
      question_type: questionType,
      score: from,
    });
    const { error } = await db
      .from("candidate_responses")
      .update({ reviewed_by: profile.id, reviewed_at: now, needs_review: false })
      .eq("id", responseId);
    if (error) fail("The confirmation was not saved. Has migration 0023 been run?");
  }

  revalidatePath(back);
  // F5: land on the next answer still to check, in the page's own order.
  const { data: remaining } = await db
    .from("candidate_responses")
    .select("id, reviewed_at")
    .eq("candidate_assessment_id", candidateAssessmentId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  const next = (remaining || []).find((r) => !(r as { reviewed_at: string | null }).reviewed_at) as { id: string } | undefined;
  const message = mode === "change" ? "Score changed and totals updated." : "Score confirmed.";
  redirect(
    `${back}?added=` +
      encodeURIComponent(next ? `${message} Next answer below.` : `${message} All answers are checked.`) +
      (next ? `#answer-${next.id}` : "#decision")
  );
}

// Live integrity flags (Batch 31): the events of one attempt and its status,
// for the Integrity panel's 15-second refresh while the test is running.
// Read with the staff member's own session, so RLS (is_staff) applies.
export async function getIntegrityEvents(candidateAssessmentId: string): Promise<{
  status: string | null;
  rows: { id: string; kind: string; occurred_at: string; duration_ms: number | null; question_index: number | null }[];
}> {
  await requireRole(...STAFF_ROLES);
  const supabase = await createClient();
  const [{ data: ca }, { data: rows }] = await Promise.all([
    supabase.from("candidate_assessments").select("status").eq("id", candidateAssessmentId).maybeSingle(),
    supabase
      .from("integrity_events")
      .select("id, kind, occurred_at, duration_ms, question_index")
      .eq("candidate_assessment_id", candidateAssessmentId)
      .order("occurred_at", { ascending: true })
      .limit(300),
  ]);
  return { status: (ca?.status as string | undefined) ?? null, rows: rows ?? [] };
}
