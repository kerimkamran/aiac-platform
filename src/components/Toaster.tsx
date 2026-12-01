"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, Suspense } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Icon } from "@/components/ui";

type ToastVariant = "success" | "warning" | "error" | "info";
type ToastItem = { id: number; variant: ToastVariant; message: string };

const ToastContext = createContext<{ push: (variant: ToastVariant, message: string) => void } | null>(null);

const VARIANT_META: Record<ToastVariant, { icon: string; ring: string; iconWrap: string }> = {
  success: { icon: "checkCircle", ring: "ring-accent/25", iconWrap: "bg-accent-soft text-accent-dark" },
  // Amber: done, but not as asked (for example "already finished, nothing sent").
  warning: { icon: "alertTriangle", ring: "ring-warning/30", iconWrap: "bg-warning-soft text-warning" },
  error: { icon: "alertTriangle", ring: "ring-critical/30", iconWrap: "bg-critical-soft text-critical" },
  info: { icon: "info", ring: "ring-line", iconWrap: "bg-surface text-accent-dark" },
};

const DURATION_MS = 5200;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const idRef = useRef(0);

  const dismiss = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (variant: ToastVariant, message: string) => {
      const id = ++idRef.current;
      setToasts((t) => [...t.slice(-3), { id, variant, message }]);
      // Errors and warnings stay until dismissed: they often carry guidance to act on.
      if (variant !== "error" && variant !== "warning") window.setTimeout(() => dismiss(id), DURATION_MS);
    },
    [dismiss]
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div className="fixed z-[100] bottom-4 right-4 left-4 sm:left-auto flex flex-col-reverse gap-2.5 pointer-events-none no-print">
        {toasts.map((t) => {
          const meta = VARIANT_META[t.variant];
          return (
            <div
              key={t.id}
              role={t.variant === "error" ? "alert" : "status"}
              className={`anim-toast-in pointer-events-auto relative overflow-hidden w-full sm:w-96 bg-surface border border-line rounded-card shadow-xl ring-1 ${meta.ring} px-4 pt-3.5 pb-4 flex items-start gap-3`}
            >
              <span className={`w-7 h-7 rounded-lg grid place-items-center shrink-0 ${meta.iconWrap}`}>
                <Icon name={meta.icon} className="w-4 h-4" />
              </span>
              <p className="text-sm leading-snug text-foreground flex-1 pt-0.5">{t.message}</p>
              <button
                onClick={() => dismiss(t.id)}
                aria-label="Dismiss notification"
                className="text-muted hover:text-foreground shrink-0 -mt-0.5 -mr-1.5 p-1.5"
              >
                <Icon name="x" className="w-3.5 h-3.5" />
              </button>
              {t.variant !== "error" && t.variant !== "warning" && (
                <div className="absolute bottom-0 left-0 h-0.5 w-full bg-line/60">
                  <div
                    className="h-full bg-brand/60 anim-toast-bar"
                    style={{ animationDuration: `${DURATION_MS}ms` }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within a ToastProvider");
  return ctx;
}

export type ToastSpec = {
  /** Query param whose presence (non-empty) triggers this toast. */
  param: string;
  variant?: ToastVariant;
  /** Static message text (used verbatim, ignoring the param's value). */
  text?: string;
  /** Named formatter (see KNOWN_KINDS) for messages assembled from several params. */
  /** Extra params to strip from the URL alongside `param` (defaults to [param]). */
  clearParams?: string[];
};

function ToastFromParamsInner({ specs }: { specs: ToastSpec[] }) {
  const { push } = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const processedRef = useRef<string | null>(null);

  useEffect(() => {
    const raw = searchParams.toString();
    if (processedRef.current === raw) return;
    processedRef.current = raw;

    const toClear = new Set<string>();
    let fired = false;
    for (const spec of specs) {
      const value = searchParams.get(spec.param);
      if (value === null || value === "") continue;
      // Design-execution-plan Phase 5 / T5.5: an `error` redirect that also
      // carries `?field=` is meant for an <InlineFormError> next to the
      // relevant input, not this floating toast -- skip it here and let that
      // component show and clear it, so the same message doesn't appear
      // twice.
      if (spec.param === "error" && searchParams.get("field")) continue;
      fired = true;
      const message = spec.text ?? value;
      push(spec.variant || "info", message);
      (spec.clearParams || [spec.param]).forEach((p) => toClear.add(p));
    }

    if (fired) {
      const next = new URLSearchParams(searchParams.toString());
      toClear.forEach((p) => next.delete(p));
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  return null;
}

/** Drop into any page: watches known query params, shows a toast, then cleans the URL. */
export function ToastFromParams({ specs }: { specs: ToastSpec[] }) {
  return (
    <Suspense fallback={null}>
      <ToastFromParamsInner specs={specs} />
    </Suspense>
  );
}
