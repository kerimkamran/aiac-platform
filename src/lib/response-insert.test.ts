import { describe, expect, it, vi } from "vitest";
import { insertScoredResponse, isMissingScoredWithColumn } from "./response-insert";

function fakeDb(errors: ({ code?: string; message?: string } | null)[]) {
  const rows: Record<string, unknown>[] = [];
  const insert = vi.fn(async (row: Record<string, unknown>) => {
    rows.push(row);
    return { error: errors.shift() ?? null };
  });
  return { db: { from: () => ({ insert }) }, rows, insert };
}

describe("insertScoredResponse", () => {
  it("inserts once when the column exists", async () => {
    const { db, insert } = fakeDb([null]);
    const { error } = await insertScoredResponse(db, { question_id: "q", score: 50, scored_with: "answer_key" });
    expect(error).toBeNull();
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it("retries without scored_with when 0031 is not applied (42703)", async () => {
    const { db, rows } = fakeDb([{ code: "42703", message: 'column "scored_with" of relation "candidate_responses" does not exist' }, null]);
    const { error } = await insertScoredResponse(db, { question_id: "q", score: 50, scored_with: "answer_key" });
    expect(error).toBeNull();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ question_id: "q", score: 50 });
  });

  it("also retries on the PostgREST schema-cache error", async () => {
    const { db, rows } = fakeDb([{ code: "PGRST204", message: "Could not find the 'scored_with' column" }, null]);
    await insertScoredResponse(db, { question_id: "q", scored_with: "heuristic" });
    expect(rows[1]).toEqual({ question_id: "q" });
  });

  it("does not retry other errors", async () => {
    const { db, insert } = fakeDb([{ code: "23505", message: "duplicate key" }]);
    const { error } = await insertScoredResponse(db, { question_id: "q", scored_with: "answer_key" });
    expect(error?.code).toBe("23505");
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it("only treats a missing scored_with column as the deploy-order case", () => {
    expect(isMissingScoredWithColumn({ code: "42703", message: 'column "other" does not exist' })).toBe(false);
    expect(isMissingScoredWithColumn(null)).toBe(false);
  });
});
