// Staff-only result of the judge panel (quality standard section 8). Up to
// three AI engines answered the item as experts at the level, without the
// answer key. Candidates never see this (questions.quality is staff only).

import type { JudgeResult } from "@/lib/judges";

const letter = (i: number) => String.fromCharCode(65 + i);

export function JudgeBadge({ result, options }: { result: JudgeResult | null; options: { text: string }[] }) {
  if (!result) return null;
  const voteLine = (
    <ul className="mt-1 space-y-0.5">
      {result.votes.map((v, i) => (
        <li key={i} className="text-muted">
          <span className="font-medium text-foreground">{v.engine}</span>: best {letter(v.best)}
          {v.worst !== null ? `, worst ${letter(v.worst)}` : ""}
          {v.reason ? ` — ${v.reason}` : ""}
        </li>
      ))}
    </ul>
  );
  const keyLetter = result.key_best !== null && result.key_best < options.length ? letter(result.key_best) : "?";

  if (result.stale) {
    return <p className="mt-2 text-xs text-muted">Edited after the judge panel ran; the votes describe the old wording.</p>;
  }
  if (result.status === "unchecked") {
    return <p className="mt-2 text-xs text-muted">Not judged by the AI panel. {result.note ?? ""}</p>;
  }
  if (result.status === "disagree") {
    return (
      <div className="mt-2 rounded-lg bg-critical-soft px-3 py-2 text-xs">
        <p>
          <span className="font-semibold text-critical mr-1.5">Judges disagree</span>
          <span className="text-foreground">Most judges chose a different best answer than the key ({keyLetter}). Check the key or the case.</span>
        </p>
        {voteLine}
      </div>
    );
  }
  if (result.status === "split") {
    return (
      <div className="mt-2 rounded-lg bg-warning-soft px-3 py-2 text-xs">
        <p>
          <span className="font-semibold text-warning mr-1.5">Judges split</span>
          <span className="text-foreground">Most judges agree with the key ({keyLetter}); one chose differently.</span>
        </p>
        {voteLine}
      </div>
    );
  }
  return (
    <details className="mt-2 text-xs">
      <summary className="text-muted cursor-pointer">
        All {result.votes.length} AI judges chose the keyed best answer ({keyLetter}). AI agreeing with AI is not an expert sign-off.
      </summary>
      {voteLine}
    </details>
  );
}
