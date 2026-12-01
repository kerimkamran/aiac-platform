import type { SupabaseClient } from "@supabase/supabase-js";
import { attemptNumber } from "@/lib/attempts";

// Attempt number per attempt id (migration 0029). Read on its own, like
// extra-minutes.ts, so a database without the column simply shows no
// "Attempt 2" labels instead of breaking the page.
export async function attemptNumbersFor(supabase: SupabaseClient, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const { data, error } = await supabase.from("candidate_assessments").select("id, attempt_no").in("id", ids);
  if (error) return out;
  for (const r of (data || []) as { id: string; attempt_no: number | null }[]) out.set(r.id, attemptNumber(r));
  return out;
}
