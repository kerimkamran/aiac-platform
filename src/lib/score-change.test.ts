import { describe, expect, it } from "vitest";
import { MIN_REASON_LENGTH, canChangeScore, checkScoreChange, isAutoScored, isScoreAdmin, mcqRationale } from "./score-change";
import { PDF_COPY } from "./pdf-copy";

const REASON = "The question had two correct options.";

describe("who may change a score (UAT U4)", () => {
  it("treats only multiple choice as auto-scored", () => {
    expect(isAutoScored("mcq")).toBe(true);
    expect(isAutoScored("text")).toBe(false);
    expect(isAutoScored(null)).toBe(false);
  });

  it("knows the admin roles", () => {
    for (const r of ["hr_admin", "org_admin", "system_admin"]) expect(isScoreAdmin(r)).toBe(true);
    for (const r of ["recruiter", "hiring_manager", "candidate", "", null]) expect(isScoreAdmin(r)).toBe(false);
  });

  it("locks multiple-choice scores for recruiters and hiring managers", () => {
    expect(canChangeScore("recruiter", "mcq")).toBe(false);
    expect(canChangeScore("hiring_manager", "mcq")).toBe(false);
  });

  it("lets admin roles change a multiple-choice score", () => {
    expect(canChangeScore("hr_admin", "mcq")).toBe(true);
    expect(canChangeScore("org_admin", "mcq")).toBe(true);
    expect(canChangeScore("system_admin", "mcq")).toBe(true);
  });

  it("keeps open answers editable by every staff role", () => {
    for (const r of ["recruiter", "hiring_manager", "hr_admin", "org_admin", "system_admin"]) {
      expect(canChangeScore(r, "text")).toBe(true);
    }
  });

  it("never lets a candidate or an unknown role change a score", () => {
    expect(canChangeScore("candidate", "text")).toBe(false);
    expect(canChangeScore(null, "text")).toBe(false);
    expect(canChangeScore("auditor", "mcq")).toBe(false);
  });
});

describe("checkScoreChange", () => {
  it("refuses a recruiter on multiple choice with a clear message", () => {
    const r = checkScoreChange({ role: "recruiter", questionType: "mcq", score: "100", note: REASON });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/answer key/);
  });

  it("accepts an admin change with a reason and rounds the score", () => {
    expect(checkScoreChange({ role: "hr_admin", questionType: "mcq", score: "66.6", note: `  ${REASON}  ` })).toEqual({
      ok: true,
      score: 67,
      note: REASON,
    });
  });

  it("requires a reason of the minimum length", () => {
    const short = "x".repeat(MIN_REASON_LENGTH - 1);
    expect(checkScoreChange({ role: "hr_admin", questionType: "mcq", score: 50, note: short }).ok).toBe(false);
    expect(checkScoreChange({ role: "recruiter", questionType: "text", score: 50, note: "   " }).ok).toBe(false);
    expect(checkScoreChange({ role: "recruiter", questionType: "text", score: 50, note: "x".repeat(MIN_REASON_LENGTH) }).ok).toBe(true);
  });

  it("rejects scores outside 0-100 and empty input", () => {
    for (const score of ["-1", "101", "", null, "abc"]) {
      expect(checkScoreChange({ role: "recruiter", questionType: "text", score, note: REASON }).ok).toBe(false);
    }
    expect(checkScoreChange({ role: "recruiter", questionType: "text", score: "0", note: REASON }).ok).toBe(true);
  });
});

describe("multiple-choice rationale", () => {
  it("never names the correct option", () => {
    const wrong = mcqRationale("B", false);
    expect(wrong).toBe("Selected option B; scored against the answer key.");
    expect(wrong).not.toMatch(/correct answer is/i);
    expect(mcqRationale("C", true)).toBe("Selected option C; matches the answer key.");
    expect(mcqRationale(null, false)).toBe("No option selected; scored against the answer key.");
  });
});

describe("PDF wording for a changed score", () => {
  it("labels a reviewer's score, not an AI rationale, in every language", () => {
    for (const lang of ["en", "az", "ru"] as const) {
      const label = PDF_COPY[lang].reviewerScore(80, 0);
      expect(label).toContain("80");
      expect(label).toContain("0");
      expect(label).not.toBe(PDF_COPY[lang].aiRationale(80));
    }
    expect(PDF_COPY.en.reviewerScore(80, 0)).toMatch(/^Reviewer score 80\/100 \(changed from 0\)/);
  });
});
