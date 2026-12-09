// A timer per section (Batch 45). Pure logic for the exam screen.
//
// A timed section's clock starts when the candidate first opens one of its
// questions; the start is recorded on the server (start_section, 0038), so a
// reload or a cleared browser cannot restart it. When the time is over the
// section is locked on the screen: its answers are kept but can no longer
// change, and the screen moves on to the next open question. The test's
// overall deadline is unchanged and still enforced on the server.

export type SectionTimer = { limitMs: number; startedAtMs: number | null };

export function sectionDeadline(t: SectionTimer | undefined): number | null {
  return t && t.startedAtMs !== null ? t.startedAtMs + t.limitMs : null;
}

export function isSectionLocked(t: SectionTimer | undefined, nowMs: number | null): boolean {
  const end = sectionDeadline(t);
  return end !== null && nowMs !== null && nowMs >= end;
}

export function sectionSecondsLeft(t: SectionTimer | undefined, nowMs: number | null): number | null {
  const end = sectionDeadline(t);
  if (end === null || nowMs === null) return null;
  return Math.max(0, Math.round((end - nowMs) / 1000));
}

/** The first step after `from` whose section is not locked, or null. */
export function nextOpenStep(steps: { sectionId: string }[], from: number, locked: (sectionId: string) => boolean): number | null {
  for (let i = from + 1; i < steps.length; i++) if (!locked(steps[i].sectionId)) return i;
  return null;
}

/** Timers from the server rows; sections without a limit are left out. */
export function timersFromRows(rows: { section_id: string; time_limit_minutes: number | null; started_at: string | null }[]): Record<string, SectionTimer> {
  const out: Record<string, SectionTimer> = {};
  for (const r of rows) {
    if (!r.time_limit_minutes || r.time_limit_minutes <= 0) continue;
    const started = r.started_at ? Date.parse(r.started_at) : NaN;
    out[r.section_id] = { limitMs: r.time_limit_minutes * 60_000, startedAtMs: Number.isFinite(started) ? started : null };
  }
  return out;
}
