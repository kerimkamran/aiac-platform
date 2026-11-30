import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));

const mail = vi.hoisted(() => ({
  configured: true,
  sendError: null as string | null,
  sent: [] as { to: string; subject: string }[],
  setPassword: [] as string[],
  setPasswordError: null as string | null,
}));

vi.mock("@/lib/email", async (orig) => {
  const real = await orig<typeof import("@/lib/email")>();
  return {
    ...real,
    emailConfigured: () => mail.configured,
    sendEmail: async (m: { to: string; subject: string }) => {
      mail.sent.push(m);
      return mail.sendError;
    },
  };
});

vi.mock("@/lib/supabase/mailer", () => ({
  sendSetPasswordEmail: async (email: string) => {
    mail.setPassword.push(email);
    return mail.setPasswordError;
  },
}));

import { assignAssessment } from "./invite";

type Result = { data?: unknown; error?: { message: string; code?: string } | null };
type Call = { table: string; op: string; payload?: unknown; filters: [string, string, unknown][]; selected?: string };

/**
 * A tiny fake of the supabase-js query builder: every chain is recorded and
 * resolved by `respond`, so each test states only what the database says.
 */
function fakeSupabase(respond: (c: Call) => Result, rpc: (name: string, args: Record<string, unknown>) => Result = () => ({ error: null })) {
  const calls: Call[] = [];
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  function builder(table: string) {
    const call: Call = { table, op: "select", filters: [] };
    const b: Record<string, unknown> = {};
    const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
      fn(...a);
      return b;
    };
    b.select = chain((cols) => {
      if (call.op === "select") call.selected = cols as string;
      else call.selected = cols as string;
    });
    b.insert = chain((p) => {
      call.op = "insert";
      call.payload = p;
    });
    b.update = chain((p) => {
      call.op = "update";
      call.payload = p;
    });
    for (const f of ["eq", "in", "order", "limit"]) b[f] = chain((col, val) => call.filters.push([f, col as string, val]));
    const settle = () => {
      calls.push(call);
      return Promise.resolve({ data: null, error: null, ...respond(call) });
    };
    b.maybeSingle = () => settle();
    b.single = () => settle();
    b.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => settle().then(ok, bad);
    return b;
  }
  const client = {
    from: (t: string) => builder(t),
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({ data: null, error: null, ...rpc(name, args) });
    },
  };
  return { client: client as unknown as SupabaseClient, calls, rpcCalls };
}

const PERSON = { email: "aysel@example.az", full_name: "Aysel Mammadova", role: "candidate", last_login_at: "2026-11-01T10:00:00Z" };
const TEST = { title: "Sales manager", content_language: "az" };

function db(opts: {
  attempts?: { id: string; status: string; invited_at?: string }[];
  readError?: { message: string };
  insertError?: { message: string; code?: string };
  updateError?: { message: string };
  person?: Record<string, unknown> | null;
}) {
  return (c: Call): Result => {
    if (c.table === "assessments") return { data: TEST };
    if (c.table === "profiles") return { data: opts.person === undefined ? PERSON : opts.person };
    if (c.op === "insert") return opts.insertError ? { error: opts.insertError } : { data: { id: "new-1" } };
    if (c.op === "update") return { error: opts.updateError ?? null };
    if (c.selected === "due_at") return { data: { due_at: null } };
    if (opts.readError) return { error: opts.readError };
    return { data: opts.attempts ?? [] };
  };
}

const INPUT = { candidateId: "cand-1", assessmentId: "test-1", title: "Sales manager" };

beforeEach(() => {
  mail.configured = true;
  mail.sendError = null;
  mail.sent = [];
  mail.setPassword = [];
  mail.setPasswordError = null;
});

describe("assignAssessment outcomes", () => {
  it("assigned: a first attempt is created, notified and emailed", async () => {
    const { client, calls, rpcCalls } = fakeSupabase(db({}));
    const r = await assignAssessment(client, INPUT);
    expect(r.outcome).toBe("assigned");
    expect(r.attemptId).toBe("new-1");
    expect(r.notice).toBe("sent");
    expect(r.email).toBe("sent");
    expect(calls.some((c) => c.op === "insert")).toBe(true);
    expect(rpcCalls.map((c) => c.name)).toEqual(["notify_user"]);
    expect(mail.sent).toHaveLength(1);
  });

  it("resent: an open attempt is sent again, its deadline moved, nothing inserted", async () => {
    const { client, calls } = fakeSupabase(db({ attempts: [{ id: "open-1", status: "invited" }] }));
    const r = await assignAssessment(client, { ...INPUT, dueAt: "2027-01-10T19:59:59.000Z" });
    expect(r.outcome).toBe("resent");
    expect(r.attemptId).toBe("open-1");
    expect(r.dueUpdated).toBe(true);
    const update = calls.find((c) => c.op === "update");
    expect(update?.payload).toEqual({ due_at: "2027-01-10T19:59:59.000Z", reminder_sent_at: null });
    expect(update?.filters).toContainEqual(["eq", "id", "open-1"]);
    expect(calls.some((c) => c.op === "insert")).toBe(false);
    expect(r.email).toBe("sent");
    expect(mail.sent).toHaveLength(1);
  });

  it("resent without a new deadline leaves the deadline alone", async () => {
    const { client, calls } = fakeSupabase(db({ attempts: [{ id: "open-1", status: "in_progress" }] }));
    const r = await assignAssessment(client, INPUT);
    expect(r.outcome).toBe("resent");
    expect(r.dueUpdated).toBe(false);
    expect(calls.some((c) => c.op === "update")).toBe(false);
  });

  it("already_finished: nothing is changed, notified or emailed", async () => {
    const { client, calls, rpcCalls } = fakeSupabase(db({ attempts: [{ id: "done-1", status: "reviewed" }] }));
    const r = await assignAssessment(client, INPUT);
    expect(r.outcome).toBe("already_finished");
    expect(r.attemptId).toBe("done-1");
    expect(r.status).toBe("reviewed");
    expect(calls.some((c) => c.op !== "select")).toBe(false);
    expect(rpcCalls).toHaveLength(0);
    expect(mail.sent).toHaveLength(0);
  });

  it("new_attempt: only when asked, through start_new_attempt", async () => {
    const { client, rpcCalls } = fakeSupabase(db({ attempts: [{ id: "done-1", status: "submitted" }] }), (name) =>
      name === "start_new_attempt" ? { data: [{ new_id: "att-2", new_attempt_no: 2 }] } : { error: null }
    );
    const r = await assignAssessment(client, { ...INPUT, newAttempt: true });
    expect(r.outcome).toBe("new_attempt");
    expect(r.attemptId).toBe("att-2");
    expect(r.attemptNo).toBe(2);
    expect(rpcCalls[0]).toEqual({ name: "start_new_attempt", args: { p_assessment_id: "test-1", p_candidate_id: "cand-1", p_due_at: null } });
    expect(rpcCalls.map((c) => c.name)).toContain("notify_user");
  });

  it("failed: the database refusing a new attempt is reported, not hidden", async () => {
    const { client } = fakeSupabase(db({ attempts: [{ id: "done-1", status: "reviewed" }] }), (name) =>
      name === "start_new_attempt" ? { error: { message: "not authorized" } } : { error: null }
    );
    const r = await assignAssessment(client, { ...INPUT, newAttempt: true });
    expect(r.outcome).toBe("failed");
    expect(r.error).toBe("not authorized");
    expect(mail.sent).toHaveLength(0);
  });

  it("failed: an error that merely mentions 'duplicate' is not treated as already assigned", async () => {
    const { client } = fakeSupabase(db({ insertError: { message: "duplicate key in some other index", code: "XX000" } }));
    const r = await assignAssessment(client, INPUT);
    expect(r.outcome).toBe("failed");
    expect(r.error).toMatch(/duplicate/);
  });

  it("a real unique clash (another send won the race) is looked up again", async () => {
    let reads = 0;
    const respond = (c: Call): Result => {
      if (c.op === "insert") return { error: { message: "duplicate key value", code: "23505" } };
      if (c.table === "candidate_assessments" && c.op === "select" && c.selected?.startsWith("id, status")) {
        reads += 1;
        return { data: reads === 1 ? [] : [{ id: "raced", status: "invited" }] };
      }
      return db({})(c);
    };
    const { client } = fakeSupabase(respond);
    const r = await assignAssessment(client, INPUT);
    expect(r.outcome).toBe("resent");
    expect(r.attemptId).toBe("raced");
  });

  it("failed: a read error", async () => {
    const { client } = fakeSupabase(db({ readError: { message: "permission denied" } }));
    const r = await assignAssessment(client, INPUT);
    expect(r).toMatchObject({ outcome: "failed", error: "permission denied" });
  });
});

describe("assignAssessment delivery is reported honestly", () => {
  it("email not set up", async () => {
    mail.configured = false;
    const { client } = fakeSupabase(db({}));
    const r = await assignAssessment(client, INPUT);
    expect(r.email).toBe("not_configured");
    expect(mail.sent).toHaveLength(0);
  });

  it("email failed", async () => {
    mail.sendError = "connect ECONNREFUSED";
    const { client } = fakeSupabase(db({}));
    const r = await assignAssessment(client, INPUT);
    expect(r.email).toBe("failed");
    expect(r.emailError).toBe("connect ECONNREFUSED");
  });

  it("no address on file", async () => {
    const { client } = fakeSupabase(db({ person: { ...PERSON, email: null } }));
    const r = await assignAssessment(client, INPUT);
    expect(r.email).toBe("no_address");
  });

  it("in-app notice failed", async () => {
    const { client } = fakeSupabase(db({}), (name) => (name === "notify_user" ? { error: { message: "rpc down" } } : { error: null }));
    const r = await assignAssessment(client, INPUT);
    expect(r.notice).toBe("failed");
    expect(r.noticeError).toBe("rpc down");
  });

  it("a person who never signed in also gets a set-password link on a re-send", async () => {
    const { client } = fakeSupabase(db({ attempts: [{ id: "open-1", status: "invited" }], person: { ...PERSON, last_login_at: null } }));
    const r = await assignAssessment(client, { ...INPUT, setPasswordIfNeverSignedIn: true });
    expect(r.outcome).toBe("resent");
    expect(r.setPassword).toBe("sent");
    expect(mail.setPassword).toEqual(["aysel@example.az"]);
  });

  it("someone who has signed in does not get a set-password link", async () => {
    const { client } = fakeSupabase(db({ attempts: [{ id: "open-1", status: "invited" }] }));
    const r = await assignAssessment(client, { ...INPUT, setPasswordIfNeverSignedIn: true });
    expect(r.setPassword).toBe("skipped");
    expect(mail.setPassword).toHaveLength(0);
  });

  it("a failed set-password email is reported", async () => {
    mail.setPasswordError = "For security purposes, you can only request this after 40 seconds.";
    const { client } = fakeSupabase(db({ person: { ...PERSON, last_login_at: null } }));
    const r = await assignAssessment(client, { ...INPUT, setPasswordIfNeverSignedIn: true });
    expect(r.setPassword).toBe("failed");
    expect(r.setPasswordError).toMatch(/40 seconds/);
  });
});
