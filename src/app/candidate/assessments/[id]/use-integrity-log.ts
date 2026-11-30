"use client";

import { useCallback, useEffect, useRef } from "react";
import { IntegrityQueue, retryDelayMs, type IntegrityEvent } from "@/lib/integrity";

export type LogIntegrityAction = (event: IntegrityEvent) => Promise<boolean>;
export type LogIntegrity = (event: Omit<IntegrityEvent, "at">) => void;

/**
 * Fire-and-forget logging of integrity events (Batch 31). Events are queued
 * on the device and sent one by one; a failed send (offline, server busy) is
 * retried with back-off and again when the browser comes back online. The
 * exam never waits for it. Without an action (practice, tests) it does nothing.
 */
export function useIntegrityLog(action?: LogIntegrityAction): LogIntegrity {
  const actionRef = useRef(action);
  useEffect(() => {
    actionRef.current = action;
  }, [action]);

  const queueRef = useRef<IntegrityQueue | null>(null);
  const failuresRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    const run = () => {
      const queue = queueRef.current;
      if (!queue) return;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      void queue.flush().then((result) => {
        // "busy": the flush already running sends this event too and
        // handles its own success or back-off, so this is not a failure.
        if (result === "busy") return;
        if (result === "empty") {
          failuresRef.current = 0;
          return;
        }
        failuresRef.current += 1;
        if (!retryTimerRef.current) retryTimerRef.current = setTimeout(run, retryDelayMs(failuresRef.current));
      });
    };
    run();
  }, []);

  useEffect(() => {
    const onOnline = () => flush();
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    };
  }, [flush]);

  return useCallback(
    (event) => {
      if (!actionRef.current) return;
      // Created on first use and kept for the life of the screen.
      if (!queueRef.current) {
        queueRef.current = new IntegrityQueue(async (e) => {
          const send = actionRef.current;
          return send ? send(e) : true;
        });
      }
      queueRef.current.push({ ...event, at: Date.now() });
      flush();
    },
    [flush]
  );
}
