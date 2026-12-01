import { SubmitButton } from "@/components/ui/SubmitButton";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import { PageHeader, Card, Icon, Avatar, StatusBadge } from "@/components/ui";
import { ConfirmSubmitButton } from "@/components/ConfirmSubmitButton";
import { CopyInviteLinkButton } from "@/components/CopyInviteLinkButton";
import { SetPasswordButton } from "@/components/SetPasswordButton";
import { SelectAllCheckbox } from "@/components/SelectAllCheckbox";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { DataTablePagination } from "@/components/DataTable";
import {
  addCandidate,
  addStaffMember,
  resendInvite,
  bulkAddCandidates,
  updateUserRole,
  setUserStatus,
  bulkPeopleAction,
} from "./actions";
import { buttonClass } from "@/components/ui/Button";
import { startNewAttemptForm } from "@/app/staff/attempts/actions";
import { orgToday } from "@/lib/deadline";
import { Callout } from "@/components/ui/Callout";

const ROLE_LABEL: Record<string, string> = {
  system_admin: "Super Admin",
  hr_admin: "Admin",
  recruiter: "Recruiter",
  hiring_manager: "Hiring Manager",
  candidate: "Candidate",
};

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "added", variant: "success" },
];

const STAFF_ROLE_OPTIONS = ["recruiter", "hiring_manager", "hr_admin", "system_admin"] as const;
const ALL_ROLE_OPTIONS = ["candidate", ...STAFF_ROLE_OPTIONS] as const;

// INV-B-27: People loaded every profile with no paging. Matches the
// server-side search/filter/paginate pattern /admin/users already uses.
const PAGE_SIZE = 25;
const PROFILE_COLUMNS = "id, full_name, email, role, department, status, created_at, is_employee, job_title, last_login_at";

type ProfileRow = {
  id: string;
  full_name: string;
  email: string;
  role: string;
  department: string | null;
  status: string;
  created_at: string;
  is_employee: boolean | null;
  job_title: string | null;
  last_login_at?: string | null;
};

// One plain sentence per role, shown under the staff form (plan F7).
const ROLE_BLURB: Record<string, string> = {
  recruiter: "Invites candidates, builds tests, checks scores and records decisions.",
  hiring_manager: "Reads results and records decisions for their own hiring; cannot build tests.",
  hr_admin: "Everything a recruiter does, plus managing people and settings.",
  org_admin: "Organisation-wide administration.",
  system_admin: "Full control, including the Admin panel, roles and security.",
};

export default async function PeoplePage({
  searchParams,
}: {
  searchParams: Promise<{
    error?: string;
    added?: string;
    warning?: string;
    finished?: string;
    q?: string;
    role?: string;
    status?: string;
    edit?: string;
    staff_page?: string;
    cand_page?: string;
  }>;
}) {
  const {
    q = "",
    role: roleFilter = "",
    status: statusFilter = "",
    edit,
    error: flashError,
    warning: flashWarning,
    finished: finishedParam = "",
    staff_page = "1",
    cand_page = "1",
  } = await searchParams;
  const staffPage = Math.max(1, Number(staff_page) || 1);
  const candPage = Math.max(1, Number(cand_page) || 1);
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: ownProfile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!ownProfile || (ownProfile.role !== "hr_admin" && ownProfile.role !== "system_admin")) {
    redirect("/staff?error=" + encodeURIComponent("Only HR admins and the super admin can manage people."));
  }
  const isSuperAdmin = ownProfile.role === "system_admin";
  const grantableStaffRoles = isSuperAdmin ? STAFF_ROLE_OPTIONS : (["recruiter", "hiring_manager"] as const);
  const grantableAllRoles = isSuperAdmin ? ALL_ROLE_OPTIONS : (["candidate", "recruiter", "hiring_manager"] as const);

  // PostgREST filter values are comma/paren-sensitive; strip them (and %) so
  // user input can't alter the .or() expression (matches /admin/users).
  const qSafe = q.trim().replace(/[,%()]/g, "");

  // "pending_invite" isn't a real status column -- it's active + never
  // signed in -- so it needs its own filter instead of a plain .eq().
  let staffQuery = supabase.from("profiles").select(PROFILE_COLUMNS, { count: "exact" }).neq("role", "candidate");
  if (qSafe) staffQuery = staffQuery.or(`full_name.ilike.%${qSafe}%,email.ilike.%${qSafe}%`);
  if (roleFilter) staffQuery = staffQuery.eq("role", roleFilter);
  if (statusFilter === "pending_invite") staffQuery = staffQuery.eq("status", "active").is("last_login_at", null);
  else if (statusFilter) staffQuery = staffQuery.eq("status", statusFilter);

  let candQuery = supabase.from("profiles").select(PROFILE_COLUMNS, { count: "exact" }).eq("role", "candidate");
  if (qSafe) candQuery = candQuery.or(`full_name.ilike.%${qSafe}%,email.ilike.%${qSafe}%`);
  if (statusFilter === "pending_invite") candQuery = candQuery.eq("status", "active").is("last_login_at", null);
  else if (statusFilter) candQuery = candQuery.eq("status", statusFilter);

  const [
    { data: staffData, count: staffCount },
    { data: candData, count: candCount },
    { data: assessmentOptions },
    { data: editingUserRow },
  ] = await Promise.all([
    staffQuery.order("created_at", { ascending: false }).range((staffPage - 1) * PAGE_SIZE, staffPage * PAGE_SIZE - 1),
    candQuery.order("created_at", { ascending: false }).range((candPage - 1) * PAGE_SIZE, candPage * PAGE_SIZE - 1),
    supabase.from("assessments").select("id, title").eq("status", "published").order("title"),
    // The person being edited may not be on the current page (or even match
    // the current filters) once the list is paginated -- look them up directly.
    edit
      ? supabase.from("profiles").select(PROFILE_COLUMNS).eq("id", edit).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  const staffRows = (staffData || []) as unknown as ProfileRow[];
  const candidateRows = (candData || []) as unknown as ProfileRow[];
  const staffTotal = staffCount ?? 0;
  const candTotal = candCount ?? 0;
  const staffTotalPages = Math.max(1, Math.ceil(staffTotal / PAGE_SIZE));
  const candTotalPages = Math.max(1, Math.ceil(candTotal / PAGE_SIZE));
  const editingUser = (editingUserRow as unknown as ProfileRow | null) || undefined;

  // Batch 34 (U7): tests that were already finished, so nothing was sent.
  // Each gets a link to its result and "Start a new attempt".
  const finishedIds = finishedParam
    .split(",")
    .filter((v) => /^[0-9a-f-]{36}$/i.test(v))
    .slice(0, 20);
  const { data: finishedData } = finishedIds.length
    ? await supabase
        .from("candidate_assessments")
        .select("id, status, candidate:profiles!candidate_assessments_candidate_id_fkey(full_name), assessments(title)")
        .in("id", finishedIds)
    : { data: [] };
  const finishedRows = (finishedData || []) as unknown as {
    id: string;
    status: string;
    candidate: { full_name: string | null } | null;
    assessments: { title: string } | null;
  }[];

  const neverSignedIn = (p: ProfileRow) => p.status === "active" && !p.last_login_at;

  const qs = (overrides: Record<string, string>) => {
    const params = new URLSearchParams({
      q,
      role: roleFilter,
      status: statusFilter,
      staff_page: String(staffPage),
      cand_page: String(candPage),
      ...overrides,
    });
    for (const [k, v] of Array.from(params.entries())) if (!v || v === "1") params.delete(k);
    const s = params.toString();
    return s ? `?${s}` : "";
  };
  const staffPageHref = (p: number) => `/staff/people${qs({ staff_page: String(p) })}`;
  const candPageHref = (p: number) => `/staff/people${qs({ cand_page: String(p) })}`;

  return (
    <div className="p-6 lg:p-10 max-w-6xl">
      <PageHeader
        title="People & Access"
        subtitle="Manage every account — candidates and staff — with role changes, deactivation, and a full activity log. Accounts are created by invitation only."
      />

      <ToastFromParams specs={TOAST_SPECS} />
      {/* A failed send stays on the page: a 5-second toast is easy to miss (A-04). */}
      {flashError ? (
        <Callout tone="critical" role="alert" className="mb-5">
          {flashError}
        </Callout>
      ) : null}
      {flashWarning ? (
        <Callout tone="warning" role="status" className="mb-5">
          {flashWarning}
        </Callout>
      ) : null}
      {finishedRows.length > 0 && (
        <Card className="p-0 mb-6 overflow-hidden">
          <p className="px-5 pt-4 text-sm font-semibold text-foreground">Already finished: nothing was sent</p>
          <ul className="divide-y divide-line">
            {finishedRows.map((f) => (
              <li key={f.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold text-foreground">{f.candidate?.full_name || "Candidate"}</p>
                  <p className="text-muted flex flex-wrap items-center gap-2">
                    {f.assessments?.title} <StatusBadge status={f.status} />
                    <Link href={`/staff/reports/candidates/${f.id}`} className="font-semibold text-accent-dark hover:underline">
                      Open result
                    </Link>
                  </p>
                </div>
                <form action={startNewAttemptForm} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="attempt_id" value={f.id} />
                  <input type="hidden" name="return_to" value="people" />
                  <label className="text-xs text-muted">
                    Deadline (optional)
                    <input type="date" name="due_date" min={orgToday()} className="block mt-0.5 bg-surface border border-line-control rounded-md px-2 py-1 text-xs text-foreground" />
                  </label>
                  <ConfirmSubmitButton
                    compact
                    tone="brand"
                    confirmMessage={`Start a new attempt for ${f.candidate?.full_name || "this person"}? The test is sent again; the earlier result stays in their history.`}
                    className={buttonClass({ variant: "secondary", size: "sm" })}
                  >
                    Start a new attempt
                  </ConfirmSubmitButton>
                </form>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {editingUser && (
        <Card className="p-6 mb-8 border-brand/20">
          <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
            <Icon name="wand" className="w-4 h-4 text-accent-dark" />
            Edit {editingUser.full_name}
          </p>
          <p className="text-xs text-muted mb-4">{editingUser.email}</p>
          <form action={updateUserRole} className="grid sm:grid-cols-[1fr_1fr_auto] gap-3 items-end">
            <input type="hidden" name="user_id" value={editingUser.id} />
            <div>
              <label className="text-xs font-semibold text-muted block mb-1">Role</label>
              <select
                name="role"
                defaultValue={editingUser.role}
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              >
                {grantableAllRoles.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
                {!(grantableAllRoles as readonly string[]).includes(editingUser.role) && (
                  <option value={editingUser.role}>{ROLE_LABEL[editingUser.role] || editingUser.role} (current)</option>
                )}
              </select>
            </div>
            <div>
              <label className="text-xs font-semibold text-muted block mb-1">Department / structure</label>
              <input
                name="department"
                defaultValue={editingUser.department || ""}
                placeholder="Optional"
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              />
            </div>
            <div className="flex gap-2">
              <button className={buttonClass({ size: "md" })}>
                Save
              </button>
              <Link
                href="/staff/people"
                className="inline-flex items-center border border-line text-sm font-semibold px-4 py-2.5 rounded-xl text-foreground hover:border-brand transition-colors"
              >
                Cancel
              </Link>
            </div>
          </form>
          {!isSuperAdmin && (
            <p className="text-xs text-muted mt-3">
              Only the super admin can grant Admin or Super Admin. You can grant Recruiter or Hiring Manager.
            </p>
          )}
          {(isSuperAdmin || editingUser.role !== "system_admin") && (
            <div className="mt-4 pt-4 border-t border-line">
              <p className="text-xs font-semibold text-muted mb-2">Set password directly</p>
              <p className="text-xs text-muted mb-2">
                Sets their password immediately — no email or link. Use when they need working credentials right now.
              </p>
              <SetPasswordButton userId={editingUser.id} userName={editingUser.full_name} />
            </div>
          )}
        </Card>
      )}

      <div className="grid md:grid-cols-2 gap-5 mb-5">
        <Card id="add-candidate" className="p-6 scroll-mt-6">
          <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
            <Icon name="users" className="w-4 h-4 text-accent-dark" />
            Add a candidate
          </p>
          <p className="text-xs text-muted mb-4">Creates the account, assigns an assessment package, and emails an invite link to set a password.</p>
          <form action={addCandidate} className="space-y-3">
            <input name="full_name" required placeholder="Full name" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
            <input name="email" type="email" required placeholder="Email address" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
            <input name="department" placeholder="Department / structure (optional)" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
            <div>
              <label className="text-xs font-semibold text-muted block mb-1">Assessment package</label>
              <select
                name="assessment_id"
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
                defaultValue=""
              >
                <option value="">Don&apos;t assign one yet</option>
                {(assessmentOptions || []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
              {(assessmentOptions || []).length === 0 && (
                <p className="text-xs text-muted mt-1">No published assessments yet — publish one in the Builder first.</p>
              )}
            </div>
            <div>
              <label className="text-xs font-semibold text-muted block mb-1">Deadline (optional)</label>
              <input
                type="date"
                name="due_date"
                min={orgToday()}
                title="Candidate is reminded 3 days before and can't start after this date"
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              />
            </div>
            <button className={buttonClass({ size: "md" })}>
              <Icon name="plus" className="w-4 h-4" />
              Add & invite candidate
            </button>
          </form>
        </Card>
      </div>

      <Card id="add-staff" className="p-6 mb-5 scroll-mt-6">
        <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
          <Icon name="building" className="w-4 h-4 text-accent-dark" />
          Add a staff member
        </p>
        <p className="text-xs text-muted mb-4">
          Recruiter, Hiring Manager, Admin, or Super Admin.{" "}
          {!isSuperAdmin && "Only the super admin can grant Admin or Super Admin."}
        </p>
        <form action={addStaffMember} className="grid sm:grid-cols-2 gap-3">
          <input name="full_name" required placeholder="Full name" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
          <input name="email" type="email" required placeholder="Email address" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
          <select name="role" required className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent">
            {grantableStaffRoles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
          <input name="department" placeholder="Department / structure (optional)" className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
          <button className={buttonClass({ size: "md", className: "sm:col-span-2" })}>
            <Icon name="plus" className="w-4 h-4" />
            Add & invite staff member
          </button>
        </form>
        <dl className="mt-4 grid gap-1.5 text-xs text-muted">
          {grantableStaffRoles.map((r) => (
            <div key={r} className="flex gap-2">
              <dt className="font-semibold text-foreground shrink-0">{ROLE_LABEL[r]}:</dt>
              <dd>{ROLE_BLURB[r] ?? ""}</dd>
            </div>
          ))}
        </dl>
      </Card>

      <Card id="bulk-upload" className="p-6 mb-8 scroll-mt-6">
        <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
          <Icon name="users" className="w-4 h-4 text-accent-dark" />
          Bulk add candidates (CSV)
        </p>
        <p className="text-xs text-muted mb-4">
          Upload a CSV with columns <code className="bg-surface px-1 rounded">full_name</code>,{" "}
          <code className="bg-surface px-1 rounded">email</code>, and optional{" "}
          <code className="bg-surface px-1 rounded">department</code>. Each row is created and invited by email, just
          like adding one candidate at a time.{" "}
          <a
            href="data:text/csv;charset=utf-8,full_name%2Cemail%2Cdepartment%0AJane%20Doe%2Cjane%40example.com%2COperations"
            download="candidate-upload-template.csv"
            className="text-accent-dark font-semibold hover:underline"
          >
            Download template
          </a>
        </p>
        <form action={bulkAddCandidates} className="flex items-center gap-3">
          <input
            name="csv"
            type="file"
            accept=".csv,text/csv"
            required
            className="text-sm text-muted file:mr-3 file:py-2 file:px-3.5 file:rounded-md file:border-0 file:bg-brand file:text-on-primary file:text-sm file:font-semibold file:cursor-pointer"
          />
          <button className={buttonClass({ size: "md", className: "shrink-0" })}>
            <Icon name="download" className="w-4 h-4 rotate-180" />
            Upload & invite all
          </button>
        </form>
      </Card>

      {/* Search & filter */}
      <form action="/staff/people" className="flex flex-wrap items-center gap-2.5 mb-4">
        <Icon name="search" className="w-4 h-4 text-muted" />
        <input
          name="q"
          defaultValue={q}
          placeholder="Search name or email…"
          className="flex-1 min-w-48 max-w-xs bg-surface border border-line-control rounded-xl px-3.5 py-2 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
        />
        <select name="role" defaultValue={roleFilter} className="bg-surface border border-line-control rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-accent">
          <option value="">All roles</option>
          {STAFF_ROLE_OPTIONS.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
        <select name="status" defaultValue={statusFilter} className="bg-surface border border-line-control rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-accent">
          <option value="">Any status</option>
          <option value="active">Active</option>
          <option value="pending_invite">Invited, not signed in yet</option>
          <option value="deactivated">Deactivated</option>
        </select>
        <button className={buttonClass({ size: "sm" })}>
          Apply
        </button>
        {(q || roleFilter || statusFilter) && (
          <Link href="/staff/people" className="text-xs font-semibold text-muted hover:text-foreground">
            Clear
          </Link>
        )}
      </form>

      <Card className="p-0 mb-8">
        <p className="text-sm font-bold text-foreground px-6 pt-5 pb-3">Team ({staffTotal})</p>
        <form
          id="bulk-staff-form"
          action={bulkPeopleAction}
          className="flex flex-wrap items-center gap-2.5 px-6 py-3 border-y border-line bg-surface/60"
        >
          <span className="text-xs font-semibold text-muted">Bulk action:</span>
          <select
            name="bulk_action"
            defaultValue=""
            required
            className="bg-surface border border-line-control rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent"
          >
            <option value="" disabled>
              Choose an action…
            </option>
            <option value="set_role">Change role to…</option>
            <option value="activate">Activate</option>
            <option value="deactivate">Deactivate</option>
            <option value="resend_invite">Resend invite</option>
          </select>
          <select
            name="bulk_role"
            className="bg-surface border border-line-control rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {grantableAllRoles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
          <ConfirmSubmitButton
            confirmMessage="Apply this bulk action to everyone selected below?"
            className={buttonClass({ size: "sm" })}
          >
            Apply to selected
          </ConfirmSubmitButton>
          <span className="text-xs text-muted">Select people in the table below, then apply.</span>
        </form>
        <div className="max-lg:overflow-x-auto max-lg:pb-28">
<table className="w-full text-sm">
          <thead className="text-muted text-sm border-y border-line">
            <tr>
              <th className="px-6 py-3 w-8">
                <SelectAllCheckbox formId="bulk-staff-form" name="user_ids" />
              </th>
              <th className="text-left px-6 py-3 font-semibold">Name</th>
              <th className="text-left px-6 py-3 font-semibold">Role</th>
              <th className="text-left px-6 py-3 font-semibold">Department</th>
              <th className="text-left px-6 py-3 font-semibold">Status</th>
              <th className="text-left px-6 py-3 font-semibold">Added</th>
              <th className="px-6 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {staffRows.map((p) => {
              const isSelf = p.id === user.id;
              return (
                <tr key={p.id}>
                  <td className="px-6 py-3">
                    {!isSelf && (
                      <label className="grid place-items-center w-6 h-6 -m-1 cursor-pointer">
                        <input
                          type="checkbox"
                          name="user_ids"
                          value={p.id}
                          form="bulk-staff-form"
                          aria-label={`Select ${p.full_name}`}
                          className="w-3.5 h-3.5 rounded border-line accent-brand"
                        />
                      </label>
                    )}
                  </td>
                  <td className="px-6 py-3">
                    <div className="flex items-center gap-3">
                      <Avatar name={p.full_name} className="w-8 h-8 text-xs" />
                      <div>
                        <p className="font-semibold text-foreground">
                          {p.full_name}
                          {isSelf && <span className="text-muted font-normal"> (you)</span>}
                        </p>
                        <p className="text-xs text-muted">{p.email}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-6 py-3 text-muted">{ROLE_LABEL[p.role] || p.role}</td>
                  <td className="px-6 py-3 text-muted">{p.department || "—"}</td>
                  <td className="px-6 py-3">
                    {neverSignedIn(p) ? <StatusBadge status="invited_pending" /> : <StatusBadge status={p.status} />}
                  </td>
                  <td className="px-6 py-3 text-muted text-xs">{new Date(p.created_at).toLocaleDateString()}</td>
                  <td className="px-6 py-3 text-right">
                    {!isSelf && (
                      <div className="flex items-center justify-end gap-3">
                        <Link href={`/staff/people${qs({ edit: p.id })}`} className="text-accent-dark text-xs font-semibold hover:underline">
                          Edit
                        </Link>
                        {neverSignedIn(p) && (
                          <>
                            <form action={resendInvite.bind(null, p.email)}>
                              <SubmitButton size="sm" variant="ghost" pendingLabel="Sending…">Resend invite</SubmitButton>
                            </form>
                            <CopyInviteLinkButton email={p.email} />
                          </>
                        )}
                        <form action={setUserStatus.bind(null, p.id, p.status === "active" ? "deactivated" : "active")}>
                          <ConfirmSubmitButton
                            confirmMessage={
                              p.status === "active" ? `Deactivate ${p.full_name}? They won't be able to sign in.` : `Reactivate ${p.full_name}?`
                            }
                            className={`text-xs font-semibold hover:underline ${p.status === "active" ? "text-critical" : "text-accent-dark"}`}
                            compact
                          >
                            {p.status === "active" ? "Deactivate" : "Reactivate"}
                          </ConfirmSubmitButton>
                        </form>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
            {staffRows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-6 py-8 text-center text-muted text-sm">
                  No matching staff members.
                </td>
              </tr>
            )}
          </tbody>
        </table>
</div>
        {staffTotalPages > 1 && (
          <div className="px-6 pb-5">
            <DataTablePagination pageNum={staffPage} totalPages={staffTotalPages} total={staffTotal} makeHref={staffPageHref} />
          </div>
        )}
      </Card>

      <Card className="p-0 mb-8">
        <p className="text-sm font-bold text-foreground px-6 pt-5 pb-3">Candidates ({candTotal})</p>
        <form
          id="bulk-candidates-form"
          action={bulkPeopleAction}
          className="flex flex-wrap items-center gap-2.5 px-6 py-3 border-y border-line bg-surface/60"
        >
          <span className="text-xs font-semibold text-muted">Bulk action:</span>
          <select
            name="bulk_action"
            defaultValue=""
            required
            className="bg-surface border border-line-control rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent"
          >
            <option value="" disabled>
              Choose an action…
            </option>
            <option value="activate">Activate</option>
            <option value="deactivate">Deactivate</option>
            <option value="resend_invite">Resend invite</option>
            <option value="set_role">Change role to…</option>
            {(assessmentOptions || []).length > 0 && <option value="assign_assessment">Assign assessment…</option>}
          </select>
          <select
            name="bulk_role"
            className="bg-surface border border-line-control rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {grantableAllRoles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
          {(assessmentOptions || []).length > 0 && (
            <select
              name="bulk_assessment_id"
              className="bg-surface border border-line-control rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent"
              aria-label="Assessment to assign"
            >
              {(assessmentOptions || []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </select>
          )}
          <ConfirmSubmitButton
            confirmMessage="Apply this bulk action to everyone selected below?"
            className={buttonClass({ size: "sm" })}
          >
            Apply to selected
          </ConfirmSubmitButton>
          <span className="text-xs text-muted">Select candidates in the table below, then apply.</span>
        </form>
        <div className="max-lg:overflow-x-auto max-lg:pb-28">
<table className="w-full text-sm">
          <thead className="text-muted text-sm border-y border-line">
            <tr>
              <th className="px-6 py-3 w-8">
                <SelectAllCheckbox formId="bulk-candidates-form" name="user_ids" />
              </th>
              <th className="text-left px-6 py-3 font-semibold">Name</th>
              <th className="text-left px-6 py-3 font-semibold">Type</th>
              <th className="text-left px-6 py-3 font-semibold">Department</th>
              <th className="text-left px-6 py-3 font-semibold">Status</th>
              <th className="text-left px-6 py-3 font-semibold">Added</th>
              <th className="px-6 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {candidateRows.map((p) => (
              <tr key={p.id}>
                <td className="px-6 py-3">
                  <label className="grid place-items-center w-6 h-6 -m-1 cursor-pointer">
                    <input
                      type="checkbox"
                      name="user_ids"
                      value={p.id}
                      form="bulk-candidates-form"
                      aria-label={`Select ${p.full_name}`}
                      className="w-3.5 h-3.5 rounded border-line accent-brand"
                    />
                  </label>
                </td>
                <td className="px-6 py-3">
                  <div className="flex items-center gap-3">
                    <Avatar name={p.full_name} className="w-8 h-8 text-xs" />
                    <div>
                      <p className="font-semibold text-foreground">{p.full_name}</p>
                      <p className="text-xs text-muted">{p.email}</p>
                    </div>
                  </div>
                </td>
                <td className="px-6 py-3">
                  <span className={`inline-flex items-center text-xs font-semibold px-2.5 py-1 rounded-full ring-1 ring-inset ${p.is_employee ? "bg-brand-50 text-accent-dark ring-brand/20" : "bg-line-soft text-muted ring-line"}`}>
                    {p.is_employee ? "Employee" : "External candidate"}
                  </span>
                  {p.job_title && <p className="text-xs text-muted mt-1">{p.job_title}</p>}
                </td>
                <td className="px-6 py-3 text-muted">{p.department || "—"}</td>
                <td className="px-6 py-3">
                  {neverSignedIn(p) ? <StatusBadge status="invited_pending" /> : <StatusBadge status={p.status} />}
                </td>
                <td className="px-6 py-3 text-muted text-xs">{new Date(p.created_at).toLocaleDateString()}</td>
                <td className="px-6 py-3 text-right">
                  <div className="flex items-center justify-end gap-3">
                    <Link href={`/staff/people${qs({ edit: p.id })}`} className="text-accent-dark text-xs font-semibold hover:underline">
                      Edit
                    </Link>
                    {neverSignedIn(p) && (
                      <>
                        <form action={resendInvite.bind(null, p.email)}>
                          <SubmitButton size="sm" variant="ghost" pendingLabel="Sending…">Resend invite</SubmitButton>
                        </form>
                        <CopyInviteLinkButton email={p.email} />
                      </>
                    )}
                    <form action={setUserStatus.bind(null, p.id, p.status === "active" ? "deactivated" : "active")}>
                      <ConfirmSubmitButton
                        confirmMessage={
                          p.status === "active" ? `Deactivate ${p.full_name}? They won't be able to sign in.` : `Reactivate ${p.full_name}?`
                        }
                        className={`text-xs font-semibold hover:underline ${p.status === "active" ? "text-critical" : "text-accent-dark"}`}
                        compact
                      >
                        {p.status === "active" ? "Deactivate" : "Reactivate"}
                      </ConfirmSubmitButton>
                    </form>
                  </div>
                </td>
              </tr>
            ))}
            {candidateRows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-6 py-8 text-center text-muted text-sm">
                  No matching candidates.
                </td>
              </tr>
            )}
          </tbody>
        </table>
</div>
        {candTotalPages > 1 && (
          <div className="px-6 pb-5">
            <DataTablePagination pageNum={candPage} totalPages={candTotalPages} total={candTotal} makeHref={candPageHref} />
          </div>
        )}
      </Card>

    </div>
  );
}
