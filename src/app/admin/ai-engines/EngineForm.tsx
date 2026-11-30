"use client";

import { useState, useTransition } from "react";
import { Checkbox, FieldLabel, Select, TextField } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Button } from "@/components/ui/Button";
import { ENGINE_PROVIDERS, REASONING_EFFORTS, type EngineExtra, type EngineProvider } from "@/lib/ai-engine";
import { PROVIDER_LABELS } from "@/lib/engine-rules";
import type { TestResult } from "./actions";

const MODEL_HINT: Record<EngineProvider, string> = {
  anthropic: "Exactly as Anthropic names it, for example claude-sonnet-5.",
  openai: "Exactly as OpenAI names it.",
  google: "Exactly as Google names it, for example a gemini model id.",
  openai_compatible: "Exactly as the service names it.",
};

export type EngineFormValues = {
  name: string;
  provider: EngineProvider;
  model: string;
  baseUrl: string;
  enabled: boolean;
  allowContext: boolean;
  extra: EngineExtra;
};

// One form for Add and Edit. The base URL shows only for OpenAI-compatible
// services; the key field shows only when adding (keys are changed with
// "Replace key", never displayed).
export function EngineForm({
  action,
  initial,
  mode,
  hasKey = false,
}: {
  action: (formData: FormData) => void | Promise<void>;
  initial?: EngineFormValues;
  mode: "add" | "edit";
  hasKey?: boolean;
}) {
  const [provider, setProvider] = useState<EngineProvider>(initial?.provider ?? "anthropic");
  const id = (s: string) => `${mode}-${initial?.name ?? "new"}-${s}`.replace(/\s+/g, "-");
  const effort = initial?.extra.reasoning_effort ?? "";
  const temp = initial?.extra.temperature;

  return (
    <form action={action} className="space-y-4">
      <div className="grid sm:grid-cols-2 gap-4">
        <TextField id={id("name")} name="name" label="Name" defaultValue={initial?.name ?? ""} required maxLength={60} hint="What staff see, for example Claude." />
        <div>
          <FieldLabel htmlFor={id("provider")}>Provider</FieldLabel>
          <Select id={id("provider")} name="provider" value={provider} onChange={(e) => setProvider(e.target.value as EngineProvider)}>
            {ENGINE_PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {PROVIDER_LABELS[p]}
              </option>
            ))}
          </Select>
        </div>
        <TextField id={id("model")} name="model" label="Model id" defaultValue={initial?.model ?? ""} required maxLength={120} hint={MODEL_HINT[provider]} autoComplete="off" spellCheck={false} />
        {provider === "openai_compatible" && (
          <TextField
            id={id("base_url")}
            name="base_url"
            type="url"
            label="Base URL"
            defaultValue={initial?.baseUrl ?? ""}
            required
            placeholder="https://api.example.com/v1"
            hint="https only. /chat/completions is added for you."
          />
        )}
        {mode === "add" && (
          <TextField
            id={id("api_key")}
            name="api_key"
            type="password"
            label="API key"
            autoComplete="off"
            hint="Stored encrypted. Nobody can read it back, including you."
          />
        )}
      </div>

      <details className="rounded-md border border-line px-4 py-2">
        <summary className="text-sm font-semibold text-foreground cursor-pointer min-h-11 flex items-center">Optional settings</summary>
        <div className="grid sm:grid-cols-2 gap-4 py-3">
          {provider !== "anthropic" && (
            <TextField
              id={id("temperature")}
              name="temperature"
              type="number"
              step="0.1"
              min={0}
              max={2}
              label="Temperature"
              defaultValue={temp === undefined ? "" : String(temp)}
              hint="Leave empty for the provider's default."
            />
          )}
          {(provider === "openai" || provider === "openai_compatible") && (
            <div>
              <FieldLabel htmlFor={id("effort")}>Reasoning effort</FieldLabel>
              <Select id={id("effort")} name="reasoning_effort" defaultValue={effort}>
                <option value="">Provider default</option>
                {REASONING_EFFORTS.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </Select>
              <p className="mt-1.5 text-sm text-muted">Only for models that reason. Others may refuse it.</p>
            </div>
          )}
          {provider === "anthropic" && (
            <Checkbox
              name="thinking_off"
              defaultChecked={initial ? initial.extra.thinking === "disabled" : false}
              label="Turn thinking off (only for models that allow it, such as claude-sonnet-5)"
            />
          )}
        </div>
      </details>

      <div className="flex flex-wrap gap-x-6">
        <Checkbox name="enabled" defaultChecked={initial?.enabled ?? true} label={mode === "edit" && !hasKey ? "On (after a key is added)" : "On"} />
        <Checkbox name="allow_context" defaultChecked={initial?.allowContext ?? false} label="May receive job descriptions and files" />
      </div>

      <SubmitButton size="md" pendingLabel="Saving…">
        {mode === "add" ? "Add engine" : "Save changes"}
      </SubmitButton>
    </form>
  );
}

export function TestConnectionButton({ test }: { test: () => Promise<TestResult> }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<TestResult | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        pending={pending}
        pendingLabel="Testing…"
        onClick={() =>
          start(async () => {
            setResult(null);
            setResult(await test());
          })
        }
      >
        Test connection
      </Button>
      {result && (
        <p role="status" className={`text-sm ${result.ok ? "text-good" : "text-critical"}`}>
          {result.message}
        </p>
      )}
    </div>
  );
}
