import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { Card, PageHeader } from "@/components/ui";
import { Callout } from "@/components/ui/Callout";
import { StatusPill } from "@/components/ui/StatusPill";
import { Checkbox, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { loadAgentVersions } from "@/lib/expert-agent-server";
import { MAX_ADDITIONS, MAX_GOLD, GOLD_IN_PROMPT } from "@/lib/expert-agent";
import { requiresKeyCheck } from "@/lib/key-check";
import { LEVELS } from "@/lib/levels";
import { activateVersion, removeGoldExample, saveStandard, setRequireKeyCheck, setRetireAfter } from "./actions";
import { MAX_RETIRE_AFTER, MIN_RETIRE_AFTER, retireAfterOf } from "@/lib/exposure";
import { Input } from "@/components/ui/Field";

// The Expert Agent (quality standard section 8). Super Admin only: the
// /admin layout redirects everyone else and every action checks again.
// Engines, models and keys stay on the AI engines page.

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "done", variant: "success" },
];

const date = (iso: string) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Baku" }) : "");

export default async function ExpertAgentPage() {
  const supabase = await createClient();
  const [{ versions, missing }, { data: quality }] = await Promise.all([
    loadAgentVersions(supabase),
    supabase.from("app_settings").select("value").eq("key", "quality").maybeSingle(),
  ]);
  const active = versions.find((v) => v.active) ?? null;
  const requireKey = requiresKeyCheck(quality?.value);

  return (
    <div className="p-6 lg:p-10 max-w-4xl">
      <PageHeader
        title="Expert Agent"
        subtitle="How the AI writes, attacks and checks test items. Engines and keys are on the AI engines page."
      />
      <ToastFromParams specs={TOAST_SPECS} />

      {missing && (
        <Callout tone="critical" title="Not set up yet" className="mb-6">
          The Expert Agent needs database migration 0037. Run it in Supabase, then reload this page.
        </Callout>
      )}

      <Card className="p-5 mb-6">
        <h2 className="font-bold text-foreground mb-2">How it works</h2>
        <ol className="text-sm text-muted space-y-1 list-decimal pl-5">
          <li>The writer engine drafts cases and options from the competencies, the level, the difficulty and this house standard.</li>
          <li>At Ultimate it drafts six options per item; the four that make the hardest fair item are kept.</li>
          <li>The critic, a different engine where possible, tries to find each key from surface cues; guessed items are rewritten once.</li>
          <li>Up to three judge engines answer each item as experts without the key; disagreement is flagged.</li>
          <li>Staff experts answer blind on the Expert key check page; accepted items can become gold examples here.</li>
        </ol>
        <p className="text-sm text-muted mt-3">
          The engines for each role are chosen on the{" "}
          <Link href="/admin/ai-engines" className="font-semibold text-accent-dark hover:underline">
            AI engines
          </Link>{" "}
          page: the default engine writes; engines from other providers are preferred as critic and judges.
        </p>
      </Card>

      <Card className="p-5 mb-6">
        <h2 className="font-bold text-foreground mb-1">Expert key check before publishing</h2>
        <p className="text-sm text-muted mb-3">
          When on, a test can only be published once experts have accepted the key of every multiple-choice question. When off, the key check is a
          warning on the publish checklist.
        </p>
        <form action={setRequireKeyCheck} className="flex flex-wrap items-center gap-4">
          <Checkbox name="require_key_check" defaultChecked={requireKey} label="Require the expert key check" />
          <SubmitButton size="sm" pendingLabel="Saving…">
            Save
          </SubmitButton>
        </form>
      </Card>

      <Card className="p-5 mb-6">
        <h2 className="font-bold text-foreground mb-1">Retire questions after</h2>
        <p className="text-sm text-muted mb-3">
          Once this many candidates have started a test, its page and item statistics recommend a parallel version, because questions leak once many
          people have seen them.
        </p>
        <form action={setRetireAfter} className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Input name="retire_after" type="number" min={MIN_RETIRE_AFTER} max={MAX_RETIRE_AFTER} defaultValue={retireAfterOf(quality?.value)} className="w-28" />
            candidates
          </label>
          <SubmitButton size="sm" pendingLabel="Saving…">
            Save
          </SubmitButton>
        </form>
      </Card>

      <Card className="p-5 mb-6">
        <div className="flex items-baseline justify-between gap-3 mb-1">
          <h2 className="font-bold text-foreground">House standard</h2>
          {active && <StatusPill tone="info">Version {active.version} active</StatusPill>}
        </div>
        <p className="text-sm text-muted mb-3">
          Extra rules added to every generation, for example the scenario types your company cares about or wording to avoid. They cannot change the
          answer format, the JSON shape or a fairness rule. Each save makes a new version.
        </p>
        <form action={saveStandard} className="space-y-3">
          <Textarea
            name="standard_additions"
            rows={8}
            maxLength={MAX_ADDITIONS}
            defaultValue={active?.standard_additions ?? ""}
            placeholder="- Set cases in our network operations, retail and enterprise sales units."
            disabled={missing}
          />
          <label className="block">
            <span className="text-sm font-semibold text-foreground">What changed (for the history)</span>
            <Textarea name="note" rows={1} maxLength={300} className="mt-1" disabled={missing} />
          </label>
          <SubmitButton pendingLabel="Saving…" disabled={missing}>
            Save as a new version
          </SubmitButton>
        </form>
      </Card>

      <Card className="p-5 mb-6">
        <h2 className="font-bold text-foreground mb-1">Gold examples</h2>
        <p className="text-sm text-muted mb-3">
          Items the experts accepted, added from a test&apos;s Expert key check page. Up to {MAX_GOLD} are kept; {GOLD_IN_PROMPT} are sent with each
          generation, the target level&apos;s first. The writer copies their quality, never their content.
        </p>
        {!active || active.gold_examples.length === 0 ? (
          <p className="text-sm text-muted">No gold examples yet.</p>
        ) : (
          <ul className="space-y-3">
            {active.gold_examples.map((g) => (
              <li key={g.question_id} className="rounded-lg border border-line p-3">
                <p className="text-xs text-muted mb-1">
                  {g.competency || "Competency not named"} · {g.level ? LEVELS[g.level].label : "Any level"} · added {date(g.added_at)}
                </p>
                <p className="text-sm text-foreground whitespace-pre-line">{g.prompt.length > 400 ? `${g.prompt.slice(0, 397)}…` : g.prompt}</p>
                <form action={removeGoldExample.bind(null, g.question_id)} className="mt-2">
                  <SubmitButton variant="secondary" size="sm" pendingLabel="Removing…">
                    Remove
                  </SubmitButton>
                </form>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="p-5">
        <h2 className="font-bold text-foreground mb-3">History</h2>
        {versions.length === 0 ? (
          <p className="text-sm text-muted">No versions saved yet. Until then the built-in standard is used on its own.</p>
        ) : (
          <ul className="divide-y divide-line">
            {versions.map((v) => (
              <li key={v.id} className="py-2.5 flex flex-wrap items-center gap-3 text-sm">
                <span className="font-semibold text-foreground">Version {v.version}</span>
                <span className="text-muted">{date(v.created_at)}</span>
                <span className="text-muted min-w-0 flex-1">
                  {v.note || "No note"} · {v.gold_examples.length} gold example{v.gold_examples.length === 1 ? "" : "s"}
                </span>
                {v.active ? (
                  <StatusPill tone="good">Active</StatusPill>
                ) : (
                  <form action={activateVersion.bind(null, v.id)}>
                    <SubmitButton variant="secondary" size="sm" pendingLabel="Switching…">
                      Make active
                    </SubmitButton>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
