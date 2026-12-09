"use client";

import { useRef, useState } from "react";
import type { PublishCheck } from "@/lib/publish-checks";
import { buttonClass } from "@/components/ui/Button";

// Replaces the swipe-to-confirm slider. The checklist shows what blocks
// publishing and what is only a warning, and AI drafts need the review tick
// before the button is enabled. The database enforces the same rules again.
export function PublishChecklist({
  title,
  checks,
  aiDraft,
  flagged = 0,
  edited = 0,
  disputed = 0,
  action,
}: {
  title: string;
  checks: PublishCheck[];
  aiDraft: boolean;
  // Questions still marked "AI guessed this" (Batch 39). Not a block: the
  // reviewer confirms they checked them.
  flagged?: number;
  // Questions edited after the critic guessed them and not checked again.
  // Shown apart, but confirmed with the same tick.
  edited?: number;
  // Questions where the judge panel mostly chose a different best answer than
  // the key. Confirmed with the same tick.
  disputed?: number;
  action: (formData: FormData) => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [reviewed, setReviewed] = useState(false);
  const [acceptedFlagged, setAcceptedFlagged] = useState(false);
  const blocked = checks.some((c) => c.blocking && !c.ok);
  const canPublish = !blocked && (!aiDraft || reviewed) && (flagged + edited + disputed === 0 || acceptedFlagged);

  return (
    <>
      <button
        type="button"
        onClick={() => dialogRef.current?.showModal()}
        className={buttonClass({ size: "md" })}
      >
        Publish…
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby="publish-checklist-title"
        className="rounded-card border border-line bg-surface p-0 text-foreground w-[min(34rem,calc(100vw-2rem))] backdrop:bg-black/40"
      >
        <form action={action} className="p-6 space-y-5">
          <h2 id="publish-checklist-title" className="font-bold text-lg">
            Publish “{title}”?
          </h2>
          <ul className="space-y-2.5">
            {checks.map((c) => (
              <li key={c.label} className="flex items-start gap-2.5 text-sm">
                <span
                  aria-hidden
                  className={`mt-0.5 w-4 h-4 rounded-full flex items-center justify-center text-xs font-bold ${
                    c.ok ? "bg-good text-on-good" : c.blocking ? "bg-critical text-on-critical" : "bg-warning text-on-warning"
                  }`}
                >
                  {c.ok ? "✓" : c.blocking ? "!" : "·"}
                </span>
                <span>
                  {c.label}
                  {!c.ok && <span className="block text-xs text-muted">{c.blocking ? "Blocks publishing." : "Warning only."}</span>}
                </span>
              </li>
            ))}
          </ul>

          {flagged + edited + disputed > 0 && (
            <div className="rounded-xl bg-warning-soft px-4 py-3 space-y-2">
              {disputed > 0 && (
                <p className="text-sm text-foreground">
                  <span className="font-semibold">
                    {disputed} question{disputed === 1 ? " is" : "s are"} marked “Judges disagree”.
                  </span>{" "}
                  Most AI judges, answering as experts without the key, chose a different best answer. The key may be wrong or the case
                  ambiguous.
                </p>
              )}
              {flagged > 0 && (
                <p className="text-sm text-foreground">
                  <span className="font-semibold">
                    {flagged} question{flagged === 1 ? " is" : "s are"} marked “AI guessed this”.
                  </span>{" "}
                  A second AI found the intended answer from surface cues, without seeing the answer key. Strong candidates may guess
                  {flagged === 1 ? " it" : " them"} the same way.
                </p>
              )}
              {edited > 0 && (
                <p className="text-sm text-foreground">
                  <span className="font-semibold">
                    {edited} question{edited === 1 ? " was" : "s were"} edited after the AI guessed {edited === 1 ? "it" : "them"}, and not checked again.
                  </span>{" "}
                  Make sure the edit removed the cue.
                </p>
              )}
              <label className="flex items-start gap-2.5 text-sm font-medium cursor-pointer">
                <input
                  type="checkbox"
                  name="accept_flagged"
                  required
                  checked={acceptedFlagged}
                  onChange={(e) => setAcceptedFlagged(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[color:var(--brand)]"
                />
                I checked {flagged + edited + disputed === 1 ? "this question" : "these questions"} and accept{" "}
                {flagged + edited + disputed === 1 ? "it as it is" : "them as they are"}.
              </label>
            </div>
          )}

          {aiDraft && (
            <label className="flex items-start gap-2.5 text-sm font-medium cursor-pointer">
              <input
                type="checkbox"
                name="reviewed"
                required
                checked={reviewed}
                onChange={(e) => setReviewed(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-[color:var(--brand)]"
              />
              I reviewed every question, including the answer key.
            </label>
          )}

          <p className="text-xs text-muted">
            Once published, the assessment can be assigned to candidates. Its questions are locked after the first candidate starts.
          </p>

          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => dialogRef.current?.close()} className="text-sm font-semibold border border-line rounded-xl px-4 py-2 hover:border-accent">
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canPublish}
              className={buttonClass({ size: "sm", className: "disabled:opacity-50" })}
            >
              Publish
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
