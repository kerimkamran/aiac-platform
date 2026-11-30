import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getSettings } from "@/lib/authz";
import { Card, Icon, PageHeader } from "@/components/ui";
import { StatusPill } from "@/components/ui/StatusPill";
import { TextField } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { ToastFromParams, type ToastSpec } from "@/components/Toaster";
import { isEngineProvider, normalizeExtra } from "@/lib/ai-engine";
import { PROVIDER_LABELS } from "@/lib/engine-rules";
import { EngineForm, TestConnectionButton } from "./EngineForm";
import { addEngine, clearEngineKey, removeEngine, rotateEngineKey, setDefaultEngine, testEngineConnection, updateEngine } from "./actions";

// Super Admin only (the /admin layout redirects everyone else, and every
// action checks again). AI engines and their keys are managed here and
// nowhere else (owner decision 6, 30 Nov 2026).

const TOAST_SPECS: ToastSpec[] = [
  { param: "error", variant: "error" },
  { param: "done", variant: "success" },
];

type EngineRow = {
  key: string;
  display_name: string;
  provider: string;
  model: string;
  base_url: string | null;
  enabled: boolean;
  allow_context: boolean;
  api_key_secret_id: string | null;
  extra: unknown;
  created_at: string | null;
};

export default async function AdminAiEnginesPage() {
  const supabase = await createClient();
  const [{ data: rows }, settings] = await Promise.all([
    supabase
      .from("generation_engines")
      .select("key, display_name, provider, model, base_url, enabled, allow_context, api_key_secret_id, extra, created_at")
      .is("removed_at", null)
      .order("display_name"),
    getSettings<{ model?: string }>("ai"),
  ]);
  const engines = (rows || []) as EngineRow[];
  const defaultKey = settings?.model || "claude";
  const defaultMissing = !engines.some((e) => e.key === defaultKey && e.enabled && e.api_key_secret_id);

  return (
    <div className="p-6 lg:p-10 max-w-4xl">
      <PageHeader
        title="AI engines"
        subtitle="The AI models Vantage may use to write tests and score open answers. Only you, the Super Admin, can add, change or remove them and their keys."
      />
      <ToastFromParams specs={TOAST_SPECS} />

      {defaultMissing && (
        <Card className="p-4 mb-6 border-warning">
          <p className="text-sm text-foreground">
            The default engine is off, has no key or no longer exists. Staff can&apos;t generate tests until you set a working default below.
          </p>
        </Card>
      )}

      <div className="space-y-4 mb-6">
        {engines.map((e) => {
          const provider = isEngineProvider(e.provider) ? e.provider : "anthropic";
          const extra = normalizeExtra(e.extra);
          const hasKey = !!e.api_key_secret_id;
          const isDefault = e.key === defaultKey;
          return (
            <Card key={e.key} className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-bold text-foreground flex flex-wrap items-center gap-2">
                    {e.display_name}
                    {isDefault && <StatusPill tone="info">Default</StatusPill>}
                  </p>
                  <p className="text-sm text-muted break-all">
                    {PROVIDER_LABELS[provider]} · <span className="font-mono">{e.model}</span>
                    {e.base_url ? ` · ${e.base_url}` : ""}
                  </p>
                </div>
                <StatusPill tone={e.enabled && hasKey ? "good" : "neutral"}>{e.enabled && hasKey ? "On" : hasKey ? "Off" : "No key"}</StatusPill>
              </div>

              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 mt-4 text-sm">
                <div>
                  <dt className="text-muted">API key</dt>
                  <dd className="font-semibold text-foreground">{hasKey ? "Set" : "Not set"}</dd>
                </div>
                <div>
                  <dt className="text-muted">Job descriptions and files</dt>
                  <dd className="font-semibold text-foreground">{e.allow_context ? "Allowed" : "Not sent"}</dd>
                </div>
                <div>
                  <dt className="text-muted">Status</dt>
                  <dd className="font-semibold text-foreground">{e.enabled ? "Switched on" : "Switched off"}</dd>
                </div>
              </dl>

              <div className="mt-4 flex flex-wrap items-center gap-3">
                {hasKey && <TestConnectionButton test={testEngineConnection.bind(null, e.key)} />}
                {!isDefault && e.enabled && hasKey && (
                  <form action={setDefaultEngine.bind(null, e.key)}>
                    <SubmitButton variant="ghost" size="sm" pendingLabel="Saving…">
                      Make default
                    </SubmitButton>
                  </form>
                )}
              </div>

              <details className="mt-4 border-t border-line pt-3">
                <summary className="text-sm font-semibold text-accent-dark cursor-pointer min-h-11 flex items-center">Edit</summary>
                <div className="pt-3">
                  <EngineForm
                    mode="edit"
                    hasKey={hasKey}
                    action={updateEngine.bind(null, e.key)}
                    initial={{
                      name: e.display_name,
                      provider,
                      model: e.model,
                      baseUrl: e.base_url ?? "",
                      enabled: e.enabled,
                      allowContext: e.allow_context,
                      extra,
                    }}
                  />
                </div>
              </details>

              <details className="mt-2 border-t border-line pt-3">
                <summary className="text-sm font-semibold text-accent-dark cursor-pointer min-h-11 flex items-center">
                  {hasKey ? "Replace key" : "Add key"}
                </summary>
                <form action={rotateEngineKey.bind(null, e.key)} className="pt-3 flex flex-wrap items-end gap-3">
                  <TextField
                    id={`key-${e.key}`}
                    name="api_key"
                    type="password"
                    label={hasKey ? "New API key" : "API key"}
                    autoComplete="off"
                    required
                    className="flex-1 min-w-56"
                    hint="The current key is never shown."
                  />
                  <SubmitButton size="md" pendingLabel="Saving…">
                    Save key
                  </SubmitButton>
                </form>
                {hasKey && (
                  <form action={clearEngineKey.bind(null, e.key)} className="mt-3">
                    <SubmitButton variant="ghost" size="sm" pendingLabel="Removing…">
                      Remove key and switch off
                    </SubmitButton>
                  </form>
                )}
              </details>

              <details className="mt-2 border-t border-line pt-3">
                <summary className="text-sm font-semibold text-critical cursor-pointer min-h-11 flex items-center">Remove engine</summary>
                <div className="pt-3 space-y-3">
                  {isDefault ? (
                    <p className="text-sm text-muted">This is the default engine. Make another engine the default first.</p>
                  ) : (
                    <>
                      <p className="text-sm text-muted">
                        Its key is deleted. Tests already made with it keep their history, and their open answers are then scored by the fallback check and flagged for review. A draft still in progress with this engine blocks removal.
                      </p>
                      <form action={removeEngine.bind(null, e.key)}>
                        <SubmitButton variant="danger" size="sm" pendingLabel="Removing…">
                          Yes, remove {e.display_name}
                        </SubmitButton>
                      </form>
                    </>
                  )}
                </div>
              </details>
            </Card>
          );
        })}
        {engines.length === 0 && (
          <Card className="p-5">
            <p className="text-sm text-muted">No engines yet. Add one below.</p>
          </Card>
        )}
      </div>

      <Card className="p-6 mb-6">
        <p className="text-sm font-bold text-foreground mb-1 flex items-center gap-2">
          <Icon name="plus" className="w-4 h-4 text-accent-dark" />
          Add engine
        </p>
        <p className="text-sm text-muted mb-4">Type the model id exactly as the provider names it. Use Test connection afterwards to check the key and model.</p>
        <EngineForm mode="add" action={addEngine} />
      </Card>

      <p className="text-sm text-muted">
        Who may use AI, and the monthly limit, are set in{" "}
        <Link href="/admin/ai-governance" className="font-semibold text-accent-dark hover:underline">
          AI settings
        </Link>
        .
      </p>
    </div>
  );
}
