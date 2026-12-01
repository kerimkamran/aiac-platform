import { describe, expect, it } from "vitest";
import {
  BLUR_CONFIRM_MS,
  CoverDetector,
  IntegrityQueue,
  LeaveTracker,
  awayMs,
  countByKind,
  flagTotal,
  isFrameBlank,
  isIntegrityKind,
  retryDelayMs,
  splitDuration,
  type IntegrityEvent,
} from "./integrity";

function frame(pixels: number, fill: (i: number) => [number, number, number]): Uint8ClampedArray {
  const a = new Uint8ClampedArray(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    const [r, g, b] = fill(i);
    a[i * 4] = r;
    a[i * 4 + 1] = g;
    a[i * 4 + 2] = b;
    a[i * 4 + 3] = 255;
  }
  return a;
}

describe("isFrameBlank", () => {
  it("flags a black frame", () => {
    expect(isFrameBlank(frame(64, () => [0, 0, 0]))).toBe(true);
  });
  it("flags a near-black noisy frame", () => {
    expect(isFrameBlank(frame(64, (i) => [i % 3 ? 4 : 12, 5, 6]))).toBe(true);
  });
  it("flags a flat grey frame (finger over the lens in light)", () => {
    expect(isFrameBlank(frame(64, () => [128, 120, 110]))).toBe(true);
  });
  it("passes a normal frame with detail", () => {
    expect(isFrameBlank(frame(64, (i) => (i % 2 ? [200, 180, 160] : [40, 60, 80])))).toBe(false);
  });
  it("treats an empty buffer as blank", () => {
    expect(isFrameBlank(new Uint8ClampedArray(0))).toBe(true);
  });
});

describe("CoverDetector", () => {
  it("needs two blank samples in a row", () => {
    const d = new CoverDetector();
    expect(d.sample(true)).toBeNull();
    expect(d.sample(false)).toBeNull();
    expect(d.sample(true)).toBeNull();
    expect(d.sample(true)).toBe("covered");
    expect(d.sample(true)).toBeNull();
    expect(d.isCovered).toBe(true);
    expect(d.sample(false)).toBe("uncovered");
    expect(d.sample(false)).toBeNull();
  });
});

describe("LeaveTracker", () => {
  it("counts a tab switch once, as screen_left with its duration", () => {
    const t = new LeaveTracker();
    expect(t.blur(1000)).toEqual([]);
    expect(t.hidden(1050)).toEqual([{ kind: "screen_left", phase: "start" }]);
    // The delayed blur check runs while hidden: nothing.
    expect(t.confirmBlur(1000 + BLUR_CONFIRM_MS, true)).toEqual([]);
    expect(t.visible(6050)).toEqual([{ kind: "screen_left", phase: "end", durationMs: 5000 }]);
    expect(t.focus(6060)).toEqual([]);
  });

  it("counts a switch to another window while the page stays visible", () => {
    const t = new LeaveTracker();
    t.blur(0);
    expect(t.confirmBlur(100, false)).toEqual([]); // too soon
    expect(t.confirmBlur(BLUR_CONFIRM_MS, false)).toEqual([{ kind: "window_blur", phase: "start" }]);
    expect(t.confirmBlur(BLUR_CONFIRM_MS + 10, false)).toEqual([]); // once only
    expect(t.focus(3000)).toEqual([{ kind: "window_blur", phase: "end", durationMs: 3000 }]);
  });

  it("does not log a blur that is followed quickly by focus", () => {
    const t = new LeaveTracker();
    t.blur(0);
    expect(t.focus(100)).toEqual([]);
    expect(t.confirmBlur(BLUR_CONFIRM_MS, false)).toEqual([]);
  });

  it("closes a logged blur when the page then hides", () => {
    const t = new LeaveTracker();
    t.blur(0);
    t.confirmBlur(500, false);
    expect(t.hidden(2000)).toEqual([
      { kind: "window_blur", phase: "end", durationMs: 2000 },
      { kind: "screen_left", phase: "start" },
    ]);
  });

  it("ignores repeated hidden or visible signals", () => {
    const t = new LeaveTracker();
    expect(t.visible(0)).toEqual([]);
    t.hidden(10);
    expect(t.hidden(20)).toEqual([]);
  });
});

describe("awayMs and splitDuration", () => {
  it("never goes negative and caps at a day", () => {
    expect(awayMs(100, 50)).toBe(0);
    expect(awayMs(0, 1e12)).toBe(86_400_000);
  });
  it("splits into minutes and seconds", () => {
    expect(splitDuration(65_400)).toEqual({ min: 1, sec: 5 });
    expect(splitDuration(0)).toEqual({ min: 0, sec: 0 });
  });
});

describe("IntegrityQueue", () => {
  const ev = (kind: IntegrityEvent["kind"], at: number): IntegrityEvent => ({ kind, at });

  it("sends in order and empties", async () => {
    const sent: string[] = [];
    const q = new IntegrityQueue(async (e) => {
      sent.push(`${e.kind}@${e.at}`);
      return true;
    });
    q.push(ev("screen_left", 1));
    q.push(ev("paste", 2));
    expect(await q.flush()).toBe("empty");
    expect(sent).toEqual(["screen_left@1", "paste@2"]);
    expect(q.size).toBe(0);
  });

  it("keeps events after a failure and retries them later", async () => {
    let online = false;
    const sent: number[] = [];
    const q = new IntegrityQueue(async (e) => {
      if (!online) throw new Error("offline");
      sent.push(e.at);
      return true;
    });
    q.push(ev("camera_lost", 1));
    q.push(ev("camera_restored", 2));
    expect(await q.flush()).toBe("failed");
    expect(q.size).toBe(2);
    online = true;
    expect(await q.flush()).toBe("empty");
    expect(sent).toEqual([1, 2]);
  });

  it("stops at a refused send without reordering", async () => {
    let calls = 0;
    const q = new IntegrityQueue(async () => ++calls > 1);
    q.push(ev("paste", 1));
    q.push(ev("paste", 2));
    expect(await q.flush()).toBe("failed");
    expect(q.size).toBe(2);
    expect(await q.flush()).toBe("empty");
  });

  it("reports busy, not failure, when a flush is already running, and still sends the new event", async () => {
    let release: () => void = () => {};
    const sent: number[] = [];
    const q = new IntegrityQueue(async (e) => {
      if (e.at === 1) await new Promise<void>((r) => (release = r));
      sent.push(e.at);
      return true;
    });
    q.push(ev("screen_left", 1));
    const running = q.flush();
    q.push(ev("screen_left", 2));
    expect(await q.flush()).toBe("busy");
    release();
    expect(await running).toBe("empty");
    expect(sent).toEqual([1, 2]);
  });

  it("caps its size", () => {
    const q = new IntegrityQueue(async () => true);
    for (let i = 0; i < 400; i++) q.push(ev("paste", i));
    expect(q.size).toBe(300);
  });

  it("backs off up to a minute", () => {
    expect(retryDelayMs(1)).toBe(2000);
    expect(retryDelayMs(3)).toBe(8000);
    expect(retryDelayMs(20)).toBe(60_000);
  });
});

describe("staff counts", () => {
  it("groups in a fixed order and skips zero kinds", () => {
    expect(countByKind([{ kind: "paste" }, { kind: "screen_left", n: 2 }, { kind: "paste" }])).toEqual([
      { kind: "screen_left", n: 2 },
      { kind: "paste", n: 2 },
    ]);
  });
  it("does not count camera restores as flags", () => {
    expect(flagTotal([{ kind: "camera_lost", n: 1 }, { kind: "camera_restored", n: 1 }, { kind: "screen_left", n: 3 }])).toBe(4);
  });
  it("knows the kinds", () => {
    expect(isIntegrityKind("screen_left")).toBe(true);
    expect(isIntegrityKind("drop table")).toBe(false);
  });
});
