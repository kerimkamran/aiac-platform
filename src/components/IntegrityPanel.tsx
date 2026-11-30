"use client";

import { useEffect, useState } from "react";
import { Card } from "@/components/ui/Surfaces";
import { Icon } from "@/components/ui";
import { countByKind, splitDuration, type IntegrityRow } from "@/lib/integrity";
import { fillText } from "@/lib/dates";

// Live integrity flags on the candidate report (Batch 31, UAT U2/U3): counts
// by kind and a timeline. While the attempt is in progress it refreshes every
// 15 seconds. Flags are for review, never an automatic penalty.
const REFRESH_MS = 15_000;

export type IntegrityPanelText = {
  integrityTitle: string;
  integrityNote: string;
  integrityNone: string;
  integrityLive: string;
  integrityKinds: Record<string, string>;
  integrityColTime: string;
  integrityColEvent: string;
  integrityColDuration: string;
  integrityColQuestion: string;
  integrityQuestion: string;
  integrityMinSec: string;
  integritySec: string;
};

export function IntegrityPanel({
  initialRows,
  initialStatus,
  load,
  locale,
  text,
}: {
  initialRows: IntegrityRow[];
  initialStatus: string;
  load: () => Promise<{ status: string | null; rows: IntegrityRow[] }>;
  locale: string;
  text: IntegrityPanelText;
}) {
  const [rows, setRows] = useState(initialRows);
  const [status, setStatus] = useState(initialStatus);
  const live = status === "in_progress";

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      load()
        .then((r) => {
          setRows(r.rows);
          if (r.status) setStatus(r.status);
        })
        .catch(() => {});
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [live, load]);

  const counts = countByKind(rows);
  const kindLabel = (k: string) => text.integrityKinds[k] ?? k.replace(/_/g, " ");
  const duration = (ms: number | null) => {
    if (ms === null) return "—";
    const { min, sec } = splitDuration(ms);
    return min > 0 ? fillText(text.integrityMinSec, { min, sec }) : fillText(text.integritySec, { sec });
  };

  return (
    <Card className="p-6 mb-6 no-print">
      <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
        <Icon name="shield" className="w-4 h-4 text-accent-dark" />
        {text.integrityTitle}
      </p>
      <p className="text-xs text-muted mb-4">
        {text.integrityNote}
        {live ? ` ${text.integrityLive}` : ""}
      </p>

      {counts.length === 0 ? (
        <p className="text-sm text-muted">{text.integrityNone}</p>
      ) : (
        <>
          <ul className="flex flex-wrap gap-2 mb-4">
            {counts.map((c) => (
              <li
                key={c.kind}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset ${
                  c.kind === "camera_restored" ? "bg-surface text-muted ring-line" : "bg-warning-soft text-warning ring-warning/40"
                }`}
              >
                {kindLabel(c.kind)}
                <span className="tabular-nums">{c.n}</span>
              </li>
            ))}
          </ul>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted border-b border-line">
                  <th className="py-2 pr-4 font-semibold">{text.integrityColTime}</th>
                  <th className="py-2 pr-4 font-semibold">{text.integrityColEvent}</th>
                  <th className="py-2 pr-4 font-semibold">{text.integrityColDuration}</th>
                  <th className="py-2 font-semibold">{text.integrityColQuestion}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-line last:border-0">
                    <td className="py-2 pr-4 tabular-nums text-muted whitespace-nowrap">
                      {new Date(r.occurred_at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                    </td>
                    <td className="py-2 pr-4 text-foreground">{kindLabel(r.kind)}</td>
                    <td className="py-2 pr-4 tabular-nums text-muted">{duration(r.duration_ms)}</td>
                    <td className="py-2 tabular-nums text-muted">
                      {r.question_index === null ? "—" : fillText(text.integrityQuestion, { n: r.question_index + 1 })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}
