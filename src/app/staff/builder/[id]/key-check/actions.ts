"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { requireStaff } from "@/lib/authz";
import { questionHash } from "@/lib/key-check";
import { casesById, flatPrompt } from "@/lib/case-files";
import type { KeyOption } from "@/lib/answer-key";

// Saves the signed-in expert's blind answer for one multiple-choice item
// (Batch 42). The hash is worked out here from the stored question, never
// taken from the form, so a review always describes the wording it was
// given for.
export async function submitKeyReview(assessmentId: string, questionId: string, formData: FormData) {
  const profile = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}/key-check`;
  const fail = (message: string): never => redirect(`${back}?error=` + encodeURIComponent(message));

  const { data: question } = await supabase
    .from("questions")
    .select("*, assessment_sections!inner(assessment_id)")
    .eq("id", questionId)
    .eq("assessment_sections.assessment_id", assessmentId)
    .maybeSingle();
  if (!question || question.question_type !== "mcq") fail("That question isn't part of this test.");
  const options = ((question!.options || []) as KeyOption[]).map((o) => o.text);
  const { data: caseRows } = await supabase.from("case_files").select("id, title, body").eq("assessment_id", assessmentId);
  const cases = casesById(caseRows as never);

  const toIndex = (v: FormDataEntryValue | null): number | null => {
    const n = typeof v === "string" && v !== "" ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 0 && n < options.length ? n : null;
  };
  const best = toIndex(formData.get("best"));
  const worst = toIndex(formData.get("worst"));
  if (best === null) fail("Choose the most effective option.");
  if (worst !== null && worst === best) fail("The least effective option must be a different one.");
  const comment = String(formData.get("comment") ?? "").trim().slice(0, 1000);

  const { error } = await supabase.from("key_reviews").upsert(
    {
      question_id: questionId,
      assessment_id: assessmentId,
      reviewer_id: profile.id,
      best_index: best,
      worst_index: worst,
      comment,
      question_hash: questionHash(flatPrompt(question as { prompt: string; case_file_id?: string | null; case_update?: string | null }, cases), options),
    },
    { onConflict: "question_id,reviewer_id" }
  );
  if (error) {
    fail(
      /key_reviews/.test(error.message) && /(does not exist|schema cache)/.test(error.message)
        ? "The expert key check needs database migration 0036. Ask the Super Admin to run it."
        : error.message
    );
  }
  revalidatePath(back);
  redirect(`${back}?added=` + encodeURIComponent("Answer saved. The key is now shown for this question.") + `#q-${questionId}`);
}

// Removes the signed-in expert's own answer so they can answer again.
export async function withdrawKeyReview(assessmentId: string, questionId: string) {
  const profile = await requireStaff();
  const supabase = await createClient();
  const back = `/staff/builder/${assessmentId}/key-check`;
  const { error } = await supabase.from("key_reviews").delete().eq("question_id", questionId).eq("reviewer_id", profile.id);
  if (error) redirect(`${back}?error=` + encodeURIComponent(error.message));
  revalidatePath(back);
  redirect(`${back}#q-${questionId}`);
}
