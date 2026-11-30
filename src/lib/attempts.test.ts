import { describe, expect, it } from "vitest";
import {
  attemptNumber,
  describeAssignResult,
  classifyBulkAssign,
  emptyAssignResult,
  isFinishedStatus,
  isOpenStatus,
  nextAttemptNo,
  openAttempt,
  planAssignment,
  redactEmails,
  sortAttempts,
} from "./attempts";

describe("attempt numbers", () => {
  it("treats rows from before migration 0029 as attempt 1", () => {
    expect(attemptNumber({})).toBe(1);
    expect(attemptNumber({ attempt_no: null })).toBe(1);
    expect(attemptNumber({ attempt_no: 0 })).toBe(1);
    expect(attemptNumber({ attempt_no: 3 })).toBe(3);
  });

  it("the next attempt is one more than the highest", () => {
    expect(nextAttemptNo([])).toBe(1);
    expect(nextAttemptNo([{ attempt_no: 1 }])).toBe(2);
    expect(nextAttemptNo([{ attempt_no: 2 }, { attempt_no: 1 }, { attempt_no: null }])).toBe(3);
  });

  it("sorts newest first, by number then by invitation date", () => {
    const rows = [
      { id: "a", status: "reviewed", attempt_no: 1, invited_at: "2026-01-01" },
      { id: "c", status: "invited", attempt_no: 3, invited_at: "2026-03-01" },
      { id: "b", status: "submitted", attempt_no: 2, invited_at: "2026-02-01" },
    ];
    expect(sortAttempts(rows).map((r) => r.id)).toEqual(["c", "b", "a"]);
    const noNumbers = [
      { id: "old", status: "reviewed", invited_at: "2026-01-01" },
      { id: "new", status: "invited", invited_at: "2026-05-01" },
    ];
    expect(sortAttempts(noNumbers)[0].id).toBe("new");
  });

  it("knows open and finished statuses", () => {
    expect(isOpenStatus("invited")).toBe(true);
    expect(isOpenStatus("in_progress")).toBe(true);
    expect(isOpenStatus("reviewed")).toBe(false);
    expect(isFinishedStatus("submitted")).toBe(true);
    expect(isFinishedStatus("scored")).toBe(true);
    expect(isFinishedStatus("reviewed")).toBe(true);
    expect(isFinishedStatus("invited")).toBe(false);
    expect(isFinishedStatus(null)).toBe(false);
  });

  it("finds the open attempt", () => {
    expect(openAttempt([{ id: "a", status: "reviewed", attempt_no: 1 }, { id: "b", status: "in_progress", attempt_no: 2 }])?.id).toBe("b");
    expect(openAttempt([{ id: "a", status: "reviewed" }])).toBeNull();
  });
});

describe("planAssignment", () => {
  it("inserts the first attempt", () => {
    expect(planAssignment([], false)).toEqual({ action: "insert" });
    expect(planAssignment([], true)).toEqual({ action: "insert" });
  });

  it("re-sends an open attempt, even when a new attempt was asked for", () => {
    const rows = [{ id: "x", status: "invited" }];
    expect(planAssignment(rows, false)).toEqual({ action: "resend", attemptId: "x", status: "invited" });
    expect(planAssignment(rows, true)).toEqual({ action: "resend", attemptId: "x", status: "invited" });
    expect(planAssignment([{ id: "old", status: "reviewed", attempt_no: 1 }, { id: "y", status: "in_progress", attempt_no: 2 }], false)).toMatchObject({
      action: "resend",
      attemptId: "y",
    });
  });

  it("never opens a new attempt unless asked", () => {
    expect(planAssignment([{ id: "f", status: "reviewed" }], false)).toEqual({ action: "finished", attemptId: "f", status: "reviewed" });
    expect(planAssignment([{ id: "f", status: "scored" }], true)).toEqual({ action: "new_attempt", previousId: "f", previousStatus: "scored" });
  });

  it("reports the latest finished attempt", () => {
    const rows = [
      { id: "one", status: "reviewed", attempt_no: 1 },
      { id: "two", status: "submitted", attempt_no: 2 },
    ];
    expect(planAssignment(rows, false)).toMatchObject({ action: "finished", attemptId: "two", status: "submitted" });
  });
});

describe("describeAssignResult", () => {
  const sent = (patch = {}) => emptyAssignResult("assigned", { attemptId: "a", notice: "sent", email: "sent", ...patch });

  it("is green only when an email really went out", () => {
    expect(describeAssignResult(sent(), "Aysel").tone).toBe("good");
    expect(describeAssignResult(sent({ email: "not_configured", setPassword: "sent" }), "Aysel").tone).toBe("good");
    const inApp = describeAssignResult(sent({ email: "not_configured" }), "Aysel");
    expect(inApp.tone).toBe("warning");
    expect(inApp.message).toMatch(/not set up/);
  });

  it("says a re-send is a re-send, with the new deadline", () => {
    const d = describeAssignResult(emptyAssignResult("resent", { notice: "sent", email: "sent", dueUpdated: true }), "Aysel");
    expect(d.tone).toBe("good");
    expect(d.label).toBe("Sent again");
    expect(d.message).toMatch(/already had this test open/);
    expect(d.message).toMatch(/new deadline/);
  });

  it("is amber for an already finished test, names the status and offers a new attempt", () => {
    const d = describeAssignResult(emptyAssignResult("already_finished", { attemptId: "f", status: "reviewed" }), "Aysel");
    expect(d.tone).toBe("warning");
    expect(d.message).toMatch(/Reviewed/);
    expect(d.message).toMatch(/Nothing was sent/);
    expect(d.canStartNewAttempt).toBe(true);
  });

  it("is red when an email failed, and hides the address", () => {
    const d = describeAssignResult(sent({ email: "failed", emailError: "550 <aysel@example.az>: Recipient address rejected" }), "Aysel");
    expect(d.tone).toBe("critical");
    expect(d.message).not.toContain("aysel@example.az");
    expect(d.message).toContain("[address]");
    expect(describeAssignResult(sent({ notice: "failed", noticeError: "rpc down" }), "Aysel").tone).toBe("critical");
    expect(describeAssignResult(sent({ email: "no_address" }), "Aysel").tone).toBe("critical");
  });

  it("is red when nothing was done", () => {
    const d = describeAssignResult(emptyAssignResult("failed", { error: "permission denied" }), "Aysel");
    expect(d.tone).toBe("critical");
    expect(d.message).toContain("permission denied");
  });

  it("names the new attempt number", () => {
    const d = describeAssignResult(emptyAssignResult("new_attempt", { attemptNo: 3, notice: "sent", email: "sent" }), "Aysel");
    expect(d.message).toMatch(/Attempt 3/);
  });

  it("redacts addresses", () => {
    expect(redactEmails("to a.b@c.az failed")).toBe("to [address] failed");
    expect(redactEmails(null)).toBe("");
  });
});

describe("classifyBulkAssign", () => {
  it("counts only a test that was not added as failed", () => {
    expect(classifyBulkAssign(emptyAssignResult("failed", { error: "boom" }), "A").kind).toBe("failed");
  });

  it("tallies an email or notice problem apart from failures", () => {
    const emailFailed = emptyAssignResult("assigned", { attemptId: "a", notice: "sent", email: "failed", emailError: "smtp down" });
    expect(classifyBulkAssign(emailFailed, "A").kind).toBe("delivery_problem");
    const noticeFailed = emptyAssignResult("assigned", { attemptId: "a", notice: "failed", email: "sent" });
    expect(classifyBulkAssign(noticeFailed, "A").kind).toBe("delivery_problem");
  });

  it("keeps finished, in-app only, resent and sent apart", () => {
    expect(classifyBulkAssign(emptyAssignResult("already_finished", { status: "scored" }), "A").kind).toBe("finished");
    expect(classifyBulkAssign(emptyAssignResult("assigned", { notice: "sent", email: "not_configured" }), "A").kind).toBe("in_app_only");
    expect(classifyBulkAssign(emptyAssignResult("resent", { notice: "sent", email: "sent" }), "A").kind).toBe("resent");
    expect(classifyBulkAssign(emptyAssignResult("assigned", { notice: "sent", email: "sent" }), "A").kind).toBe("sent");
  });
});
