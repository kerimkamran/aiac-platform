import { describe, expect, it } from "vitest";
import { canReleaseResult, candidateReportReady, isMailErrorCode, isReleaseOutcome, mailErrorCode, releaseOutcome, releaseOutcomeMessage } from "./result-release";
import { en } from "@/i18n/en";
import { az } from "@/i18n/az";
import { ru } from "@/i18n/ru";

describe("candidate report gate", () => {
  it("is open only when reviewed AND released", () => {
    expect(candidateReportReady({ status: "reviewed", feedback_released_at: "2026-12-01T10:00:00Z" })).toBe(true);
    expect(candidateReportReady({ status: "reviewed", feedback_released_at: null })).toBe(false);
    expect(candidateReportReady({ status: "scored", feedback_released_at: "2026-12-01T10:00:00Z" })).toBe(false);
    expect(candidateReportReady({ status: "submitted", feedback_released_at: null })).toBe(false);
    expect(candidateReportReady(null)).toBe(false);
  });
});

describe("who can release", () => {
  it("is HR, org and system admins only", () => {
    for (const r of ["hr_admin", "org_admin", "system_admin"]) expect(canReleaseResult(r)).toBe(true);
    for (const r of ["recruiter", "hiring_manager", "candidate", null, undefined, ""]) expect(canReleaseResult(r)).toBe(false);
  });
});

describe("release outcome", () => {
  it("never reports a send that did not happen", () => {
    expect(releaseOutcome({ emailConfigured: true, emailError: null })).toBe("sent");
    expect(releaseOutcome({ emailConfigured: false, emailError: null })).toBe("in_app_only");
    expect(releaseOutcome({ emailConfigured: false, emailError: "Email is not set up yet." })).toBe("in_app_only");
    expect(releaseOutcome({ emailConfigured: true, emailError: "connection refused" })).toBe("email_failed");
  });

  it("accepts only known outcomes from the URL", () => {
    expect(isReleaseOutcome("sent")).toBe(true);
    expect(isReleaseOutcome("email_failed")).toBe(true);
    expect(isReleaseOutcome("1")).toBe(false);
    expect(isReleaseOutcome(undefined)).toBe(false);
  });

  it("says exactly what happened, in English", () => {
    const w = en.staff.report;
    expect(releaseOutcomeMessage("sent", w)).toBe("Released. Email sent.");
    expect(releaseOutcomeMessage("in_app_only", w)).toBe("Released. In-app notice only: email is not set up (SMTP).");
    expect(releaseOutcomeMessage("email_failed", w, "connection refused")).toBe("Released, but the email failed: connection refused");
    expect(releaseOutcomeMessage("sent", w, null, "rpc down")).toContain("rpc down");
  });

  it.each([["az", az], ["ru", ru]] as const)("has every message in %s", (_lang, d) => {
    const w = d.staff.report;
    for (const k of ["releasedSent", "releasedInAppOnly", "releasedEmailFailed", "releasedNoticeFailed"] as const) {
      expect(w[k]).toBeTruthy();
      expect(w[k]).not.toBe(en.staff.report[k]);
    }
    expect(releaseOutcomeMessage("email_failed", w, "boom")).toContain("boom");
    expect(d.candidate.detail.pdfPending).not.toBe(en.candidate.detail.pdfPending);
  });

  it("uses the agreed candidate wording before release", () => {
    expect(en.candidate.detail.pdfPending).toBe("Your full report will be available here once HR releases it.");
  });
});

describe("mail error codes (Batch 34: no address in the URL)", () => {
  it("turns mail-server text into a short code", () => {
    expect(mailErrorCode("the candidate has no email address")).toBe("no_address");
    expect(mailErrorCode("connect ECONNREFUSED 10.0.0.1:587")).toBe("connection");
    expect(mailErrorCode("Invalid login: 535 5.7.3 Authentication unsuccessful")).toBe("auth");
    expect(mailErrorCode("550 5.1.1 <aysel@example.az>: Recipient address rejected")).toBe("rejected");
    expect(mailErrorCode("something odd")).toBe("other");
  });

  it("codes never carry the address", () => {
    for (const raw of ["550 <a@b.az> rejected", "boom a@b.az", "auth failed for a@b.az"]) {
      expect(mailErrorCode(raw)).not.toContain("@");
      expect(isMailErrorCode(mailErrorCode(raw))).toBe(true);
    }
    expect(isMailErrorCode("aysel@example.az")).toBe(false);
  });
});
