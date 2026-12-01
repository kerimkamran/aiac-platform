"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/Button";
import { startNewAttempt, type NewAttemptResult } from "@/app/staff/attempts/actions";

/**
 * "Start a new attempt" for a finished test (Batch 34, UAT U7), with a confirm
 * step. Staff pages only. The earlier attempt and its result are kept.
 */
export function NewAttemptButton({
  attemptId,
  dueDate,
  onDone,
}: {
  attemptId: string;
  /** yyyy-mm-dd, optional: the deadline for the new attempt. */
  dueDate?: string;
  onDone: (res: NewAttemptResult) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();

  function go() {
    startTransition(async () => {
      let res: NewAttemptResult;
      try {
        res = await startNewAttempt(attemptId, dueDate);
      } catch {
        res = { ok: false, error: "The connection dropped before we got an answer. Check Candidates before trying again." };
      }
      setConfirming(false);
      onDone(res);
    });
  }

  if (!confirming) {
    return (
      <Button type="button" size="sm" variant="secondary" onClick={() => setConfirming(true)}>
        Start a new attempt
      </Button>
    );
  }
  return (
    <div className="rounded-card border border-line bg-surface-sunken p-3 text-sm space-y-2 max-w-xs" role="group" aria-label="Confirm new attempt">
      <p className="text-foreground">This sends the test again as a new attempt. The earlier result stays in their history.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={go} pending={pending} pendingLabel="Starting…">
          Yes, start it
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={pending}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
