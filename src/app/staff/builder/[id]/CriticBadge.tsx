// Staff-only result of the critic guessability check (Batch 39). A second AI
// tried to find the intended answer from surface cues without the answer key.
// Candidates never see this: questions.quality is not readable by them and
// get_runner_questions() does not return it.

import type { CriticResult } from "@/lib/critic";

export function CriticBadge({ result }: { result: CriticResult | null }) {
  if (!result) return null;

  if (result.status === "guessed") {
    return (
      <div className="mt-2 rounded-lg bg-warning-soft px-3 py-2 text-xs">
        <p>
          <span className="inline-flex items-center font-semibold text-warning mr-1.5">AI guessed this</span>
          <span className="text-foreground">
            {result.engine ? `${result.engine} ` : "The AI critic "}found the intended answer without the answer key.
            {result.cue ? <> Cue: {result.cue}</> : null}
          </span>
        </p>
        <p className="text-muted mt-0.5">
          {result.rewritten ? "Already rewritten once. " : ""}
          {result.note ? `${result.note} ` : ""}
          Fix the cue (edit or regenerate), or accept it when you publish.
        </p>
      </div>
    );
  }

  if (result.status === "edited") {
    return (
      <p className="mt-2 text-xs text-muted">
        Edited after the AI critic guessed it{result.cue ? ` (cue: ${result.cue})` : ""}; not checked again. You confirm it when you publish.
      </p>
    );
  }

  if (result.status === "unchecked") {
    return <p className="mt-2 text-xs text-muted">Not checked by the AI critic. {result.note ?? ""}</p>;
  }

  return (
    <p className="mt-2 text-xs text-muted">
      The AI critic could not guess the answer{result.rewritten ? " after one rewrite" : ""}.
    </p>
  );
}
