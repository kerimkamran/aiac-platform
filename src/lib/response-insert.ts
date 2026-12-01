// Inserting a scored answer must not depend on deploy order. The scored_with
// column comes from migration 0031; if the code ships before the migration is
// applied, the insert fails with "column does not exist" (Postgres 42703, or
// PostgREST PGRST204 when its schema cache lacks the column). The answer is
// then saved again without scored_with, so a submit never fails for that.

type InsertError = { code?: string; message?: string } | null;
type Inserter = {
  from(table: string): { insert(row: Record<string, unknown>): PromiseLike<{ error: InsertError }> };
};

export function isMissingScoredWithColumn(error: InsertError): boolean {
  if (!error) return false;
  if (error.code !== "42703" && error.code !== "PGRST204") return false;
  return !error.message || error.message.includes("scored_with");
}

export async function insertScoredResponse(
  db: Inserter,
  row: Record<string, unknown> & { scored_with?: string }
): Promise<{ error: InsertError }> {
  const { error } = await db.from("candidate_responses").insert(row);
  if (!isMissingScoredWithColumn(error) || !("scored_with" in row)) return { error };
  const rest = { ...row };
  delete rest.scored_with;
  return db.from("candidate_responses").insert(rest);
}
