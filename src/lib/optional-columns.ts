// Writes must not depend on deploy order. Columns added by recent migrations
// (assessments.difficulty 0032, questions.response_format 0033,
// questions.quality 0034, assessments.time_limit_manual 0035) may not exist
// yet when the code ships. A write that fails because one of them is missing
// is retried without that column, so AI work is never lost to a missing column.

export type DbError = { code?: string; message?: string } | null | undefined;

// The optional columns per table.
export const OPTIONAL_COLUMNS = {
  assessments: ["difficulty", "time_limit_manual", "follow_ups", "test_type"],
  questions: ["response_format", "quality"],
} as const;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The column from `candidates` that the error says is missing, or null.
 * Recognises Postgres 42703 ("column ... does not exist") and PostgREST
 * PGRST204 ("Could not find the 'x' column ... in the schema cache"), by code
 * or by wording. Any other error (a check constraint, RLS) returns null.
 */
export function missingColumnIn(error: DbError, candidates: readonly string[]): string | null {
  if (!error) return null;
  const message = error.message ?? "";
  const looksMissing =
    error.code === "42703" || error.code === "PGRST204" || /does not exist|could not find|schema cache/i.test(message);
  if (!looksMissing) return null;
  for (const col of candidates) {
    if (new RegExp(`(^|[^a-z0-9_])${escapeRe(col)}([^a-z0-9_]|$)`, "i").test(message)) return col;
  }
  return null;
}

function hasColumn(values: Record<string, unknown> | Record<string, unknown>[], col: string): boolean {
  return Array.isArray(values) ? values.some((r) => col in r) : col in values;
}

function withoutColumn<V extends Record<string, unknown> | Record<string, unknown>[]>(values: V, col: string): V {
  const strip = (r: Record<string, unknown>) => {
    const rest = { ...r };
    delete rest[col];
    return rest;
  };
  return (Array.isArray(values) ? values.map(strip) : strip(values)) as V;
}

/**
 * Runs a write; while it fails because one of the optional columns present in
 * the values is missing, strips that column and runs it again. Returns the
 * last result and the columns that were dropped.
 */
export async function writeWithOptionalColumns<V extends Record<string, unknown> | Record<string, unknown>[], R extends { error: DbError }>(
  values: V,
  optional: readonly string[],
  run: (values: V) => PromiseLike<R>
): Promise<R & { droppedColumns: string[] }> {
  let current = values;
  const dropped: string[] = [];
  let result = await run(current);
  for (let i = 0; i < optional.length && result.error; i++) {
    const col = missingColumnIn(result.error, optional.filter((c) => hasColumn(current, c) && !dropped.includes(c)));
    if (!col) break;
    dropped.push(col);
    current = withoutColumn(current, col);
    result = await run(current);
  }
  return Object.assign(result, { droppedColumns: dropped });
}
