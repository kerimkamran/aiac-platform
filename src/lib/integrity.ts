// Live integrity flags (Batch 31, UAT U2/U3). Pure helpers shared by the exam
// screen and the staff report: event kinds, the "left the screen" tracker,
// the covered-camera frame check and the send queue. No DOM or server code
// here, so all of it is unit-tested (integrity.test.ts).
//
// Flags are for a person to review. Nothing here changes a score.

export const INTEGRITY_KINDS = [
  "screen_left",
  "window_blur",
  "camera_lost",
  "camera_covered",
  "camera_restored",
  "fullscreen_exit",
  "paste",
] as const;
export type IntegrityKind = (typeof INTEGRITY_KINDS)[number];

export function isIntegrityKind(v: unknown): v is IntegrityKind {
  return typeof v === "string" && (INTEGRITY_KINDS as readonly string[]).includes(v);
}

// "start" opens a leave (screen_left / window_blur); "end" closes it with its
// duration. Every other kind is a single point event.
export type IntegrityEvent = {
  kind: IntegrityKind;
  phase?: "start" | "end";
  durationMs?: number | null;
  questionIndex?: number | null;
  details?: Record<string, string | number | boolean>;
  // Device time the event happened (the server stamps its own time too).
  at: number;
};

export const CAMERA_PROBLEM_KINDS: IntegrityKind[] = ["camera_lost", "camera_covered"];

/* ------------------------------------------------------------------ */
/* Leaving the screen                                                  */
/* ------------------------------------------------------------------ */

// A window blur is only counted if the page is still visible this long after
// it. Switching tabs fires blur and then visibilitychange; waiting a moment
// means one switch is counted once, as screen_left, not twice.
export const BLUR_CONFIRM_MS = 400;

type LeaveEmit = Pick<IntegrityEvent, "kind" | "phase" | "durationMs">;

/**
 * Turns raw browser signals (blur, focus, hidden, visible) into integrity
 * events. Every method takes the current time and returns what to log.
 * The caller confirms a blur after BLUR_CONFIRM_MS with confirmBlur().
 */
export class LeaveTracker {
  private blurAt: number | null = null;
  private blurLogged = false;
  private hiddenAt: number | null = null;

  /** The window lost focus. Nothing is logged until confirmBlur(). */
  blur(now: number): LeaveEmit[] {
    if (this.hiddenAt === null && this.blurAt === null) this.blurAt = now;
    return [];
  }

  /** Called BLUR_CONFIRM_MS after blur(): logs it if the page is still visible and unfocused. */
  confirmBlur(now: number, pageHidden: boolean): LeaveEmit[] {
    if (this.blurAt === null || this.blurLogged || pageHidden || this.hiddenAt !== null) return [];
    if (now - this.blurAt < BLUR_CONFIRM_MS) return [];
    this.blurLogged = true;
    return [{ kind: "window_blur", phase: "start" }];
  }

  /** The window got focus back. */
  focus(now: number): LeaveEmit[] {
    const out: LeaveEmit[] = [];
    if (this.blurLogged && this.blurAt !== null) {
      out.push({ kind: "window_blur", phase: "end", durationMs: awayMs(this.blurAt, now) });
    }
    this.blurAt = null;
    this.blurLogged = false;
    return out;
  }

  /** The page was hidden (another tab, minimised, screen locked). */
  hidden(now: number): LeaveEmit[] {
    if (this.hiddenAt !== null) return [];
    const out: LeaveEmit[] = [];
    // A blur already logged turns into a screen leave: close it first.
    if (this.blurLogged && this.blurAt !== null) {
      out.push({ kind: "window_blur", phase: "end", durationMs: awayMs(this.blurAt, now) });
    }
    this.blurAt = null;
    this.blurLogged = false;
    this.hiddenAt = now;
    out.push({ kind: "screen_left", phase: "start" });
    return out;
  }

  /** The page is visible again. */
  visible(now: number): LeaveEmit[] {
    if (this.hiddenAt === null) return [];
    const started = this.hiddenAt;
    this.hiddenAt = null;
    return [{ kind: "screen_left", phase: "end", durationMs: awayMs(started, now) }];
  }
}

/** Milliseconds between two times, never negative, capped at 24 hours. */
export function awayMs(from: number, to: number): number {
  return Math.min(86_400_000, Math.max(0, Math.round(to - from)));
}

/* ------------------------------------------------------------------ */
/* Covered camera                                                      */
/* ------------------------------------------------------------------ */

// A covered lens or a closed shutter fires no browser event: the track stays
// "live" and sends black frames. So the exam samples a small frame every few
// seconds and looks for one that is almost black or almost one flat colour.
export const FRAME_SAMPLE_MS = 5_000;
export const COVERED_AFTER_SAMPLES = 2;

/**
 * True when an RGBA pixel buffer is near-black (mean brightness below
 * darkLimit) or near-uniform (brightness spread below flatLimit), i.e. what
 * a covered or blocked camera sends.
 */
export function isFrameBlank(
  rgba: ArrayLike<number>,
  { darkLimit = 16, flatLimit = 4 }: { darkLimit?: number; flatLimit?: number } = {}
): boolean {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return true;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    const y = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    sum += y;
    sumSq += y * y;
  }
  const mean = sum / pixels;
  const sd = Math.sqrt(Math.max(0, sumSq / pixels - mean * mean));
  return mean < darkLimit || sd < flatLimit;
}

/**
 * Counts blank samples in a row. Reports "covered" once the streak reaches
 * COVERED_AFTER_SAMPLES and "uncovered" on the first good frame after that.
 */
export class CoverDetector {
  private streak = 0;
  private covered = false;

  sample(blank: boolean): "covered" | "uncovered" | null {
    if (blank) {
      this.streak += 1;
      if (!this.covered && this.streak >= COVERED_AFTER_SAMPLES) {
        this.covered = true;
        return "covered";
      }
      return null;
    }
    this.streak = 0;
    if (this.covered) {
      this.covered = false;
      return "uncovered";
    }
    return null;
  }

  reset() {
    this.streak = 0;
    this.covered = false;
  }

  get isCovered() {
    return this.covered;
  }
}

/* ------------------------------------------------------------------ */
/* Send queue                                                          */
/* ------------------------------------------------------------------ */

export const QUEUE_LIMIT = 300;

/**
 * Holds events until the server has them. Sends one at a time, in order, so
 * an "end" never overtakes its "start". A send that fails (offline, server
 * down) stops the flush and keeps the event for the next try. Never throws.
 *
 * flush() resolves "empty" (everything sent), "failed" (a send failed; retry
 * later) or "busy" (another flush is already running and will also send any
 * event pushed meanwhile, so this call is neither a success nor a failure).
 */
export type FlushResult = "empty" | "failed" | "busy";

export class IntegrityQueue {
  private items: IntegrityEvent[] = [];
  private flushing = false;

  constructor(private readonly send: (e: IntegrityEvent) => Promise<boolean>) {}

  push(e: IntegrityEvent) {
    if (this.items.length >= QUEUE_LIMIT) return;
    this.items.push(e);
  }

  get size() {
    return this.items.length;
  }

  /** Sends what is queued. */
  async flush(): Promise<FlushResult> {
    if (this.flushing) return "busy";
    this.flushing = true;
    try {
      while (this.items.length > 0) {
        let ok = false;
        try {
          ok = await this.send(this.items[0]);
        } catch {
          ok = false;
        }
        if (!ok) return "failed";
        this.items.shift();
      }
      return "empty";
    } finally {
      this.flushing = false;
    }
  }
}

/** Retry delay after the nth failed flush in a row: 2 s, 4 s, 8 s ... up to 60 s. */
export function retryDelayMs(failures: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

/* ------------------------------------------------------------------ */
/* Staff side                                                          */
/* ------------------------------------------------------------------ */

export type IntegrityRow = {
  id: string;
  kind: string;
  occurred_at: string;
  duration_ms: number | null;
  question_index: number | null;
};

/** Counts per kind, in the fixed order of INTEGRITY_KINDS, zero kinds left out. */
export function countByKind(rows: { kind: string; n?: number }[]): { kind: IntegrityKind; n: number }[] {
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.kind, (map.get(r.kind) ?? 0) + (r.n ?? 1));
  return INTEGRITY_KINDS.filter((k) => (map.get(k) ?? 0) > 0).map((k) => ({ kind: k, n: map.get(k)! }));
}

/** Events that count as a flag on the list (restores are good news, not flags). */
export function flagTotal(rows: { kind: string; n?: number }[]): number {
  return rows.filter((r) => r.kind !== "camera_restored").reduce((s, r) => s + (r.n ?? 1), 0);
}

/** "1 min 5 s" style length for the timeline; short and language-neutral numbers. */
export function splitDuration(ms: number): { min: number; sec: number } {
  const total = Math.round(ms / 1000);
  return { min: Math.floor(total / 60), sec: total % 60 };
}
