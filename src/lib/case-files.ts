// Shared case files (Batch 46). Pure helpers shared by the builder actions,
// the expert key check and the gold examples.

export type CaseText = { title: string; body: string };

/**
 * A linked question's full text as a reader meets it: the case, its stage
 * update, then the question. A standalone question is returned unchanged.
 */
export function flatPrompt(
  q: { prompt: string; case_file_id?: string | null; case_update?: string | null },
  cases: Map<string, CaseText>
): string {
  const c = q.case_file_id ? cases.get(q.case_file_id) : undefined;
  if (!c) return q.prompt;
  return [c.title ? `${c.title}\n\n${c.body}` : c.body, q.case_update, q.prompt].filter(Boolean).join("\n\n");
}

export function casesById(rows: ({ id: string } & CaseText)[] | null | undefined): Map<string, CaseText> {
  return new Map((rows || []).map((c) => [c.id, { title: c.title ?? "", body: c.body }]));
}
