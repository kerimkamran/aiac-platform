import { describe, expect, it } from "vitest";
import { isSectionLocked, nextOpenStep, sectionSecondsLeft, timersFromRows } from "@/lib/section-timer";

describe("section timers", () => {
  const t = { limitMs: 10 * 60_000, startedAtMs: 1_000_000 };
  it("is open until the limit, then locked", () => {
    expect(isSectionLocked(t, 1_000_000 + 9 * 60_000)).toBe(false);
    expect(isSectionLocked(t, 1_000_000 + 10 * 60_000)).toBe(true);
    expect(isSectionLocked({ ...t, startedAtMs: null }, 9e12)).toBe(false);
    expect(isSectionLocked(undefined, 9e12)).toBe(false);
  });
  it("counts the seconds left", () => {
    expect(sectionSecondsLeft(t, 1_000_000 + 60_000)).toBe(540);
    expect(sectionSecondsLeft(t, 9e12)).toBe(0);
    expect(sectionSecondsLeft(t, null)).toBeNull();
  });
  it("finds the next open question", () => {
    const steps = [{ sectionId: "a" }, { sectionId: "a" }, { sectionId: "b" }, { sectionId: "c" }];
    expect(nextOpenStep(steps, 0, (s) => s === "a")).toBe(2);
    expect(nextOpenStep(steps, 2, () => true)).toBeNull();
  });
  it("reads the server rows", () => {
    const out = timersFromRows([
      { section_id: "a", time_limit_minutes: 5, started_at: "2026-12-09T10:00:00Z" },
      { section_id: "b", time_limit_minutes: 3, started_at: null },
      { section_id: "c", time_limit_minutes: null, started_at: null },
    ]);
    expect(out.a).toEqual({ limitMs: 300_000, startedAtMs: Date.parse("2026-12-09T10:00:00Z") });
    expect(out.b.startedAtMs).toBeNull();
    expect(out.c).toBeUndefined();
  });
});
