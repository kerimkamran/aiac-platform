import { describe, expect, it } from "vitest";
import { missingColumnIn, writeWithOptionalColumns, OPTIONAL_COLUMNS, type DbError } from "./optional-columns";

describe("missingColumnIn", () => {
  it("finds the column in a Postgres 42703 message", () => {
    expect(missingColumnIn({ code: "42703", message: 'column "difficulty" of relation "assessments" does not exist' }, ["difficulty", "time_limit_manual"])).toBe("difficulty");
  });
  it("finds the column in a PostgREST schema-cache message", () => {
    expect(
      missingColumnIn({ code: "PGRST204", message: "Could not find the 'response_format' column of 'questions' in the schema cache" }, OPTIONAL_COLUMNS.questions)
    ).toBe("response_format");
  });
  it("finds a select error by wording", () => {
    expect(missingColumnIn({ message: "column assessments.difficulty does not exist" }, ["difficulty"])).toBe("difficulty");
  });
  it("ignores other errors that mention the column", () => {
    expect(missingColumnIn({ code: "23514", message: 'new row violates check constraint "questions_quality_check"' }, ["quality"])).toBeNull();
    expect(missingColumnIn(null, ["quality"])).toBeNull();
  });
  it("matches whole names only", () => {
    expect(missingColumnIn({ code: "42703", message: 'column "quality_note" does not exist' }, ["quality"])).toBeNull();
  });
});

describe("writeWithOptionalColumns", () => {
  function fakeWrite(missing: string[]) {
    const calls: Record<string, unknown>[][] = [];
    const run = async (values: Record<string, unknown> | Record<string, unknown>[]) => {
      const rows = Array.isArray(values) ? values : [values];
      calls.push(rows);
      const bad = missing.find((c) => rows.some((r) => c in r));
      const error: DbError = bad ? { code: "PGRST204", message: `Could not find the '${bad}' column of 'x' in the schema cache` } : null;
      return { error };
    };
    return { run, calls };
  }

  it("strips each missing column in turn and keeps the rest", async () => {
    const { run, calls } = fakeWrite(["response_format", "quality"]);
    const rows = [{ prompt: "a", response_format: "rate_all", quality: { x: 1 } }];
    const result = await writeWithOptionalColumns(rows, OPTIONAL_COLUMNS.questions, run);
    expect(result.error).toBeNull();
    expect(result.droppedColumns.sort()).toEqual(["quality", "response_format"]);
    expect(calls.at(-1)).toEqual([{ prompt: "a" }]);
  });

  it("strips difficulty from a single assessment row (code before 0032)", async () => {
    const { run, calls } = fakeWrite(["difficulty"]);
    const result = await writeWithOptionalColumns({ title: "t", difficulty: null }, OPTIONAL_COLUMNS.assessments, run);
    expect(result.error).toBeNull();
    expect(calls.at(-1)).toEqual([{ title: "t" }]);
  });

  it("returns a non-column error unchanged after one try", async () => {
    let n = 0;
    const result = await writeWithOptionalColumns({ title: "t" }, OPTIONAL_COLUMNS.assessments, async () => {
      n++;
      return { error: { code: "42501", message: "permission denied" } as DbError };
    });
    expect(n).toBe(1);
    expect(result.error?.message).toBe("permission denied");
    expect(result.droppedColumns).toEqual([]);
  });
});
