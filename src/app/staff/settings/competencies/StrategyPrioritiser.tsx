"use client";

import { useState, useTransition } from "react";
import { buttonClass } from "@/components/ui/Button";
import { suggestCompetencies } from "@/app/staff/builder/actions";
import { applySuggestedPriorities } from "./actions";

type Comp = { id: string; name: string; category: string };

// Asks the AI which competencies matter most for the company strategy, then
// lets the admin mark the ticked ones High priority.
export default function StrategyPrioritiser({ competencies, hasStrategy }: { competencies: Comp[]; hasStrategy: boolean }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<{ ids: string[]; reasons: Record<string, string>; note?: string } | null>(null);
  const [error, setError] = useState("");
  const byId = new Map(competencies.map((c) => [c.id, c]));

  function run() {
    setError("");
    start(async () => {
      const r = await suggestCompetencies({ testType: "general", jobTitle: "", level: "director", purpose: "selection", max: 8, useStrategy: true });
      if (!r.ok) setError(r.error);
      else setResult({ ids: r.ids, reasons: r.reasons, note: r.note });
    });
  }

  return (
    <div className="space-y-3">
      <button type="button" onClick={run} disabled={pending || !hasStrategy} className={buttonClass({ variant: "secondary", size: "md" })}>
        {pending ? "Ranking…" : "Prioritise competencies by the strategy"}
      </button>
      {!hasStrategy && <p className="text-xs text-muted">Save a strategy first.</p>}
      {error && <p className="text-sm text-critical">{error}</p>}
      {result && (
        <form action={applySuggestedPriorities} className="space-y-2 rounded-xl border border-line bg-surface p-4">
          <p className="text-xs font-semibold text-muted">
            Suggested High priority, most important first. Untick any you disagree with, then apply.
          </p>
          {result.note && <p className="text-xs text-muted">{result.note}</p>}
          {result.ids.map((id) => {
            const c = byId.get(id);
            if (!c) return null;
            return (
              <label key={id} className="flex items-start gap-2.5 text-sm cursor-pointer">
                <input type="checkbox" name="competency_id" value={id} defaultChecked className="mt-0.5 w-4 h-4 accent-[color:var(--brand)]" />
                <span>
                  <span className="font-semibold text-foreground">{c.name}</span> <span className="text-xs text-muted">({c.category})</span>
                  {result.reasons[id] && <span className="block text-xs text-muted">{result.reasons[id]}</span>}
                </span>
              </label>
            );
          })}
          <button type="submit" className={buttonClass({ size: "md" })}>
            Mark ticked as High priority
          </button>
        </form>
      )}
    </div>
  );
}
