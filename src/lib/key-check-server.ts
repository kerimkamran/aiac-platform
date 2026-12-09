import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { keyCheckSummaryFor, requiresKeyCheck, type KeyCheckSummary, type KeyReview } from "@/lib/key-check";
import { casesById, flatPrompt } from "@/lib/case-files";

type Q = {
  id?: string;
  question_type: string;
  prompt?: string | null;
  options: { text: string; correct?: unknown; score?: unknown }[] | null;
  case_file_id?: string | null;
  case_update?: string | null;
};

/**
 * The expert key check of a test, for the publish checklist and the publish
 * action. Null when the key_reviews table is not there yet (migration 0036
 * not run): the check is then left out, never blocking.
 */
export async function loadKeyCheck(
  supabase: SupabaseClient,
  assessmentId: string,
  questions: Q[]
): Promise<{ summary: KeyCheckSummary; required: boolean } | null> {
  const [{ data, error }, { data: settings }, { data: caseRows }] = await Promise.all([
    supabase.from("key_reviews").select("question_id, reviewer_id, best_index, worst_index, question_hash").eq("assessment_id", assessmentId),
    supabase.from("app_settings").select("value").eq("key", "quality").maybeSingle(),
    supabase.from("case_files").select("id, title, body").eq("assessment_id", assessmentId),
  ]);
  if (error) return null;
  // A linked question is hashed with its case, so a case edit resets its answers.
  const cases = casesById(caseRows as never);
  const withCase = questions.map((q) => ({ ...q, prompt: flatPrompt({ prompt: q.prompt ?? "", case_file_id: q.case_file_id, case_update: q.case_update }, cases) }));
  return {
    summary: keyCheckSummaryFor(withCase, (data || []) as (KeyReview & { question_id: string })[]),
    required: requiresKeyCheck(settings?.value),
  };
}
