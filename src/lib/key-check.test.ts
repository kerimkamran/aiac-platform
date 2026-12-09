import { describe, expect, it } from "vitest";
import { keyCheckSummaryFor, keyCheckVerdict, keyPositions, questionHash, requiresKeyCheck, type KeyReview } from "@/lib/key-check";
import { publishChecks } from "@/lib/publish-checks";

const options = [
  { text: "A", score: 60 },
  { text: "B", score: 100, correct: true },
  { text: "C", score: 10 },
  { text: "D", score: 20 },
];
const hash = questionHash("Case", options.map((o) => o.text));
const r = (best: number, h = hash, id = Math.random().toString()): KeyReview => ({ reviewer_id: id, best_index: best, worst_index: null, question_hash: h });

describe("question hash", () => {
  it("ignores whitespace and changes with the wording", () => {
    expect(questionHash(" Case \n", ["A", "B"])).toBe(questionHash("Case", ["A ", "B"]));
    expect(questionHash("Case", ["A", "B"])).not.toBe(questionHash("Case", ["A", "C"]));
  });
});

describe("key check verdict", () => {
  it("finds the key and the runner-up", () => {
    expect(keyPositions(options)).toEqual({ keyBest: 1, runnerUp: 0 });
  });
  it("is pending below three current reviews; old wording does not count", () => {
    const v = keyCheckVerdict(options, [r(1), r(1), r(1, "old")], hash);
    expect(v).toMatchObject({ status: "pending", reviewers: 2, outdated: 1 });
  });
  it("accepts when the key leads and 80% chose best or runner-up", () => {
    expect(keyCheckVerdict(options, [r(1), r(1), r(0), r(1), r(0)], hash).status).toBe("accepted");
  });
  it("rejects when another option ties or leads, or too many chose weak options", () => {
    expect(keyCheckVerdict(options, [r(1), r(0), r(0)], hash).status).toBe("rejected");
    expect(keyCheckVerdict(options, [r(1), r(1), r(2), r(3), r(1)], hash).status).toBe("rejected");
  });
  it("summarises a test and feeds the publish checklist", () => {
    const qs = [{ id: "q1", question_type: "mcq", prompt: "Case", options }, { id: "q2", question_type: "text", prompt: "Tell", options: null }];
    const reviews = [r(1), r(1), r(1)].map((x) => ({ ...x, question_id: "q1" }));
    const summary = keyCheckSummaryFor(qs, reviews);
    expect(summary).toEqual({ total: 1, accepted: 1, rejected: 0, pending: 0 });
    const pending = keyCheckSummaryFor(qs, []);
    const checks = publishChecks({ sections: [], keyCheck: { summary: pending, required: true } });
    const kc = checks.find((c) => c.label.startsWith("Expert key check"))!;
    expect(kc).toMatchObject({ ok: false, blocking: true });
    expect(publishChecks({ sections: [], keyCheck: { summary: pending, required: false } }).find((c) => c.label.startsWith("Expert key check"))?.blocking).toBe(false);
  });
  it("reads the Super Admin setting", () => {
    expect(requiresKeyCheck({ require_key_check: true })).toBe(true);
    expect(requiresKeyCheck(null)).toBe(false);
  });
});
