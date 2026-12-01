"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getSessionProfile, STAFF_ROLES } from "@/lib/authz";
import { assignAssessment, provisionAccount } from "@/lib/invite";
import { describeAssignResult, type AssignOutcome, type AssignTone } from "@/lib/attempts";
import { MAX_PEOPLE_PER_INVITE } from "@/lib/invite-paste";

// One result per person, so the last screen can say exactly what happened to
// each of them. "Sent" is only claimed when an email really went out
// (Batch 34, U7): a finished test is never re-sent silently, and a re-send is
// reported as one.
export type PersonResult = {
  email: string;
  name: string;
  outcome: AssignOutcome;
  tone: AssignTone;
  label: string;
  message: string;
  /** The attempt this row is about (the finished one, for already_finished). */
  attemptId: string | null;
  canStartNewAttempt: boolean;
  /** The account exists but no email went out: staff may copy the link instead. */
  offerCopyLink: boolean;
};
export type InviteResult = { ok: true; results: PersonResult[]; testTitle: string } | { ok: false; error: string };

export type InviteInput = {
  people: { name: string; email: string }[];
  assessmentId: string;
  // yyyy-mm-dd, optional
  dueDate?: string;
};

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export async function sendInvitations(input: InviteInput): Promise<InviteResult> {
  const me = await getSessionProfile();
  if (!me || me.status !== "active" || !(STAFF_ROLES as readonly string[]).includes(me.role)) {
    return { ok: false, error: "You don't have access to invite candidates." };
  }

  // Normalise and de-duplicate before anything is created.
  const seen = new Set<string>();
  const people: { name: string; email: string }[] = [];
  for (const p of input.people || []) {
    const email = String(p.email || "").trim().toLowerCase();
    const name = String(p.name || "").trim();
    if (!email && !name) continue;
    if (!name) return { ok: false, error: `Add a name for ${email}.` };
    if (!EMAIL_RE.test(email)) return { ok: false, error: `${email || name}: that email address doesn't look right.` };
    if (seen.has(email)) continue;
    seen.add(email);
    people.push({ name, email });
  }
  if (people.length === 0) return { ok: false, error: "Add at least one person." };
  if (people.length > MAX_PEOPLE_PER_INVITE) return { ok: false, error: `Invite at most ${MAX_PEOPLE_PER_INVITE} people at a time.` };

  const supabase = await createClient();
  const { data: test } = await supabase.from("assessments").select("id, title, status").eq("id", input.assessmentId).maybeSingle();
  if (!test || test.status !== "published") return { ok: false, error: "Choose a published test. Drafts can't be assigned." };

  let dueAt: string | null = null;
  if (input.dueDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) return { ok: false, error: "The deadline date isn't valid." };
    const d = new Date(`${input.dueDate}T23:59:59Z`);
    if (Number.isNaN(d.getTime()) || d.getTime() < Date.now()) return { ok: false, error: "The deadline must be in the future." };
    dueAt = d.toISOString();
  }

  const results: PersonResult[] = [];
  const failed = (p: { name: string; email: string }, message: string): PersonResult => ({
    ...p,
    outcome: "failed",
    tone: "critical",
    label: "Not sent",
    message,
    attemptId: null,
    canStartNewAttempt: false,
    offerCopyLink: false,
  });

  for (const p of people) {
    const account = await provisionAccount(supabase, { email: p.email, fullName: p.name, role: "candidate" });
    if (!account.ok) {
      results.push(failed(p, account.error));
      continue;
    }

    let who = p.name;
    if (!account.created) {
      const { data: existing } = await supabase.from("profiles").select("full_name, role").eq("id", account.id).maybeSingle();
      who = (existing?.full_name as string) || p.name;
      if (existing && existing.role !== "candidate") {
        results.push(failed(p, `${who} already has a staff account with this email.`));
        continue;
      }
    }

    // New accounts and people who never signed in also get a set-password link.
    const r = await assignAssessment(supabase, {
      candidateId: account.id,
      assessmentId: test.id as string,
      dueAt,
      title: test.title as string,
      setPasswordIfNeverSignedIn: true,
    });
    const said = describeAssignResult(r, who, { created: account.created });
    results.push({
      ...p,
      outcome: r.outcome,
      tone: said.tone,
      label: said.label,
      message: said.message,
      attemptId: r.attemptId,
      canStartNewAttempt: said.canStartNewAttempt,
      offerCopyLink: r.outcome !== "failed" && r.outcome !== "already_finished" && r.setPassword === "failed",
    });
  }

  revalidatePath("/staff/people");
  revalidatePath("/staff/reports/candidates");
  return { ok: true, results, testTitle: test.title as string };
}
