import { describe, expect, it, vi } from "vitest";
import { ENGINE_TIMEOUT_MS } from "./ai-engine";
import {
  CHUNK_SIZE,
  chunkCompetencies,
  generateChunk,
  mapWithConcurrency,
  mergeGenerated,
  MIN_RETRY_TIMEOUT_MS,
  PAGE_MAX_DURATION_MS,
  questionTotalFor,
  questionsPerCompetencyFor,
  RETRY_MARGIN_MS,
  retryTimeoutMs,
  POST_GENERATION_RESERVE_MS,
  runChunkedGeneration,
  shapeGenerated,
  type CompetencyForPrompt,
  type GeneratedQuestion,
} from "./generation";

const text = (n: number): GeneratedQuestion[] => Array.from({ length: n }, (_, i) => ({ type: "text", prompt: `Open question ${i}` }));
const mcq = (n: number): GeneratedQuestion[] =>
  Array.from({ length: n }, (_, i) => ({
    type: "mcq",
    prompt: `Choice question ${i}`,
    options: [
      { text: "First response", correct: true },
      { text: "Second response" },
      { text: "Third response" },
      { text: "Fourth response" },
    ],
  }));
const noReport = { droppedQuestions: 0, droppedReasons: [] };

const comp = (code: string): CompetencyForPrompt => ({ code, name: `Name ${code}`, category: "Core", description: null, indicators: [] });

// Raw model output for the given codes: `per` questions each, one MCQ first.
const modelJson = (codes: string[], per: number) =>
  JSON.stringify({
    sections: codes.map((code) => ({
      competencyCode: code,
      questions: [
        { type: "mcq", prompt: "Pick one", options: [
          { text: "Alpha plan", score: 100, rationale: "Best." },
          { text: "Bravo plan", score: 60, failure_type: "near_miss", rationale: "Close." },
          { text: "Charlie plan", score: 20, failure_type: "abdication", rationale: "Weak." },
          { text: "Delta plan", score: 0, failure_type: "rule_breach", rationale: "Wrong." },
        ] },
        ...Array.from({ length: per - 1 }, (_, i) => ({ type: "text", prompt: `Describe situation ${i} for ${code}` })),
      ],
    })),
  });

const usage = { model: "fake", inputTokens: 10, outputTokens: 20 };

describe("test length", () => {
  it("keeps the chosen length when it already gives 3 per competency", () => {
    expect(questionTotalFor("standard", 4)).toBe(14);
    expect(questionTotalFor("short", 3)).toBe(10);
  });
  it("grows to competencies x 3", () => {
    expect(questionTotalFor("standard", 10)).toBe(30);
    expect(questionTotalFor("deep", 12)).toBe(36);
    expect(questionTotalFor("short", 4)).toBe(12);
  });
  it("asks for at least 3 per competency", () => {
    expect(questionsPerCompetencyFor(36, 12)).toBe(3);
    expect(questionsPerCompetencyFor(14, 4)).toBe(4);
    expect(questionsPerCompetencyFor(10, 10)).toBe(3);
  });
});

describe("shapeGenerated minimums", () => {
  it("never trims a competency below 3 items", () => {
    const { assessment, report } = shapeGenerated(
      { sections: [{ competencyCode: "A", questions: [...mcq(1), ...text(5)] }, { competencyCode: "B", questions: [...mcq(1), ...text(2)] }] },
      noReport,
      ["A", "B"],
      4
    );
    expect(assessment.sections.map((s) => s.questions.length)).toEqual([3, 3]);
    expect(report.trimmedQuestions).toBe(3);
  });

  it("keeps the last multiple-choice item when trimming", () => {
    const { assessment } = shapeGenerated(
      { sections: [{ competencyCode: "A", questions: [...text(4), ...mcq(1)] }] },
      noReport,
      ["A"],
      3
    );
    const qs = assessment.sections[0].questions;
    expect(qs).toHaveLength(3);
    expect(qs.some((q) => q.type === "mcq")).toBe(true);
  });

  it("reports competencies with fewer than 3 items, including ones with none", () => {
    const { report } = shapeGenerated(
      { sections: [{ competencyCode: "A", questions: [...mcq(1), ...text(1)] }, { competencyCode: "B", questions: [...mcq(1), ...text(2)] }] },
      noReport,
      ["A", "B", "C"],
      20
    );
    expect(report.shortCompetencies).toEqual([
      { code: "A", count: 2 },
      { code: "C", count: 0 },
    ]);
  });

  it("reports a competency with no multiple-choice item", () => {
    const { report } = shapeGenerated({ sections: [{ competencyCode: "A", questions: text(3) }] }, noReport, ["A"], 20);
    expect(report.noMcqCompetencies).toEqual(["A"]);
    expect(report.shortCompetencies).toEqual([]);
  });

  it("orders sections as requested", () => {
    const { assessment } = shapeGenerated(
      { sections: [{ competencyCode: "B", questions: mcq(3) }, { competencyCode: "A", questions: mcq(3) }] },
      noReport,
      ["A", "B"],
      20
    );
    expect(assessment.sections.map((s) => s.competencyCode)).toEqual(["A", "B"]);
  });
});

describe("chunking and merge", () => {
  it("splits into chunks of at most 3", () => {
    const chunks = chunkCompetencies(Array.from({ length: 10 }, (_, i) => i));
    expect(chunks.map((c) => c.length)).toEqual([3, 3, 3, 1]);
    expect(CHUNK_SIZE).toBe(3);
  });

  it("runs at most `limit` at once and keeps the order", async () => {
    let running = 0;
    let peak = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (n === 3) throw new Error("boom");
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(results.map((r) => (r.status === "fulfilled" ? r.value : "x"))).toEqual([10, 20, "x", 40, 50]);
  });

  it("merges sections and dropped counts", () => {
    const merged = mergeGenerated([
      { assessment: { sections: [{ competencyCode: "A", questions: mcq(3) }] }, report: { droppedQuestions: 1, droppedReasons: ["r1"] } },
      { assessment: { sections: [{ competencyCode: "B", questions: mcq(3) }] }, report: { droppedQuestions: 2, droppedReasons: ["r2"] } },
    ]);
    expect(merged.assessment.sections.map((s) => s.competencyCode)).toEqual(["A", "B"]);
    expect(merged.report).toEqual({ droppedQuestions: 3, droppedReasons: ["r1", "r2"] });
  });

  it("generates 12 competencies in 4 calls and gives each at least 3 items", async () => {
    const comps = Array.from({ length: 12 }, (_, i) => comp(`C${i + 1}`));
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => ({ text: modelJson(chunk.map((c) => c.code), 4), usage }));
    const result = await runChunkedGeneration(call, comps, questionTotalFor("standard", 12));
    expect(call).toHaveBeenCalledTimes(4);
    expect(call.mock.calls.every(([chunk]) => chunk.length <= 3)).toBe(true);
    expect(result.assessment.sections).toHaveLength(12);
    expect(result.assessment.sections.every((s) => s.questions.length === 3 && s.questions.some((q) => q.type === "mcq"))).toBe(true);
    expect(result.usage.outputTokens).toBe(80);
  });

  it("retries a short chunk once and keeps the better answer", async () => {
    let n = 0;
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => {
      n++;
      return { text: modelJson(chunk.map((c) => c.code), n === 1 ? 2 : 3), usage };
    });
    const out = await generateChunk(call, [comp("A")]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(out.assessment.sections[0].questions).toHaveLength(3);
  });

  it("retries a failed chunk once", async () => {
    let n = 0;
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => {
      n++;
      if (n === 1) throw new Error("timeout");
      return { text: modelJson(chunk.map((c) => c.code), 3), usage };
    });
    const out = await generateChunk(call, [comp("A")]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(out.report.shortCompetencies).toEqual([]);
  });

  it("does not retry when no retry fits in the page limit", async () => {
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => ({ text: modelJson(chunk.map((c) => c.code), 2), usage }));
    await generateChunk(call, [comp("A")], () => null);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("gives a retry only the time left before the page limit", () => {
    expect(retryTimeoutMs(0)).toBe(ENGINE_TIMEOUT_MS);
    // After a first call that timed out at 240 s: 45 s minus the margin is left.
    const late = retryTimeoutMs(200_000);
    expect(late).not.toBeNull();
    expect(200_000 + late! + RETRY_MARGIN_MS).toBeLessThan(PAGE_MAX_DURATION_MS);
    expect(retryTimeoutMs(PAGE_MAX_DURATION_MS - RETRY_MARGIN_MS - MIN_RETRY_TIMEOUT_MS + 1)).toBeNull();
    expect(retryTimeoutMs(ENGINE_TIMEOUT_MS)).toBeNull();
    for (let elapsed = 0; elapsed <= PAGE_MAX_DURATION_MS; elapsed += 5_000) {
      const t = retryTimeoutMs(elapsed);
      if (t !== null) expect(elapsed + t + RETRY_MARGIN_MS).toBeLessThan(PAGE_MAX_DURATION_MS);
    }
  });

  it("passes the reduced timeout to the retry call", async () => {
    let clock = 0;
    const call = vi.fn(async (chunk: CompetencyForPrompt[], opts?: { timeoutMs?: number }) => {
      void opts;
      clock += 100_000;
      return { text: modelJson(chunk.map((c) => c.code), 2), usage };
    });
    await runChunkedGeneration(call, [comp("A")], 3, () => clock);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[0][1]).toBeUndefined();
    expect(call.mock.calls[1][1]).toEqual({ timeoutMs: retryTimeoutMs(100_000) });
    expect(100_000 + call.mock.calls[1][1]!.timeoutMs! + RETRY_MARGIN_MS).toBeLessThan(PAGE_MAX_DURATION_MS);
  });

  it("keeps the reserve for saving free of retries", () => {
    for (let elapsed = 0; elapsed <= PAGE_MAX_DURATION_MS; elapsed += 5_000) {
      const t = retryTimeoutMs(elapsed, POST_GENERATION_RESERVE_MS);
      if (t !== null) expect(elapsed + t + POST_GENERATION_RESERVE_MS + RETRY_MARGIN_MS).toBeLessThan(PAGE_MAX_DURATION_MS);
    }
    expect(retryTimeoutMs(100_000, POST_GENERATION_RESERVE_MS)).toBe(retryTimeoutMs(100_000)! - POST_GENERATION_RESERVE_MS);
  });

  it("counts time spent before generation (startedAt) and the reserve", async () => {
    let clock = 50_000;
    const call = vi.fn(async (chunk: CompetencyForPrompt[], opts?: { timeoutMs?: number }) => {
      void opts;
      clock += 100_000;
      return { text: modelJson(chunk.map((c) => c.code), 2), usage };
    });
    const elapsedSeen: number[] = [];
    const reserves: number[] = [];
    await runChunkedGeneration(call, [comp("A")], 3, () => clock, "single", async (_a, ctx) => {
      elapsedSeen.push(ctx.elapsedMs());
      reserves.push(ctx.reserveMs);
      return null;
    }, { startedAt: 0, reserveMs: POST_GENERATION_RESERVE_MS });
    // The retry started 150 s into the request, not 100 s into generation.
    expect(call.mock.calls[1][1]).toEqual({ timeoutMs: retryTimeoutMs(150_000, POST_GENERATION_RESERVE_MS) });
    expect(elapsedSeen[0]).toBe(clock);
    expect(reserves[0]).toBe(POST_GENERATION_RESERVE_MS);
  });

  it("skips the retry when the first call used up the time", async () => {
    let clock = 0;
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => {
      clock += ENGINE_TIMEOUT_MS;
      return { text: modelJson(chunk.map((c) => c.code), 2), usage };
    });
    await runChunkedGeneration(call, [comp("A")], 3, () => clock);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps an empty section and reports a competency whose chunk failed", async () => {
    const call = vi.fn(async (chunk: CompetencyForPrompt[]) => {
      if (chunk.some((c) => c.code === "D")) throw new Error("provider down");
      return { text: modelJson(chunk.map((c) => c.code), 3), usage };
    });
    const result = await runChunkedGeneration(call, ["A", "B", "C", "D"].map(comp), 12);
    expect(result.assessment.sections.map((s) => [s.competencyCode, s.questions.length])).toEqual([
      ["A", 3],
      ["B", 3],
      ["C", 3],
      ["D", 0],
    ]);
    expect(result.report.shortCompetencies).toEqual([{ code: "D", count: 0 }]);
  });

  it("throws the engine error when every chunk fails", async () => {
    const call = vi.fn(async () => {
      throw new Error("The AI took too long to answer");
    });
    await expect(runChunkedGeneration(call, [comp("A")], 10)).rejects.toThrow(/too long/);
  });
});
