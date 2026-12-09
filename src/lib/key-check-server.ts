import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { keyCheckSummaryFor, requiresKeyCheck, type KeyCheckSummary, type KeyReview } from "@/lib/key-check";

type Q = { id?: string; question_type: string; prompt?: string | null; options: { text: string; correct?: unknown; score?: unknown }[] | null };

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
  const [{ data, error }, { data: settings }] = await Promise.all([
    supabase.from("key_reviews").select("question_id, reviewer_id, best_index, worst_index, question_hash").eq("assessment_id", assessmentId),
    supabase.from("app_settings").select("value").eq("key", "quality").maybeSingle(),
  ]);
  if (error) return null;
  return {
    summary: keyCheckSummaryFor(questions, (data || []) as (KeyReview & { question_id: string })[]),
    required: requiresKeyCheck(settings?.value),
  };
}
