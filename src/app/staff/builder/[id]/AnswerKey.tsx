// Staff-only view and form fields for a graded answer key (Batch 36). Each
// option shows its score, the failure type it represents and the reviewer
// rationale. Candidates never see any of this: the runner reads options
// through get_runner_questions(), which returns only key and text.

import { FAILURE_TYPES, FAILURE_TYPE_LABELS, isFailureType, optionScore, type KeyOption } from "@/lib/answer-key";

function scoreClass(score: number): string {
  if (score >= 100) return "text-good bg-good-soft";
  if (score > 0) return "text-warning bg-warning-soft";
  return "text-muted bg-background ring-1 ring-inset ring-line";
}

export function AnswerKeyList({ options }: { options: KeyOption[] }) {
  return (
    <ul className="mt-2 space-y-1.5">
      {options.map((o) => {
        const score = optionScore(o);
        return (
          <li key={o.key} className="text-xs text-muted">
            <div className="flex items-start gap-2">
              <span
                className={`shrink-0 tabular-nums font-semibold px-1.5 py-0.5 rounded-md ${scoreClass(score)}`}
                title={score >= 100 ? "Best answer" : score > 0 ? "Partial credit" : "No credit"}
              >
                {score}
              </span>
              <span className={score >= 100 ? "text-foreground font-medium" : ""}>
                {o.key}. {o.text}
              </span>
            </div>
            {(isFailureType(o.failure_type) || o.rationale) && (
              <p className="ml-9 mt-0.5 leading-relaxed">
                {isFailureType(o.failure_type) && (
                  <span className="font-semibold text-foreground">{FAILURE_TYPE_LABELS[o.failure_type]}. </span>
                )}
                {o.rationale}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const inputClass =
  "bg-surface border border-line-control rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent";

// Four option rows for the add and edit forms: text, score (0-100), failure
// type and rationale. The option worth 100 is the best answer.
export function OptionRowsFields({ idPrefix, options }: { idPrefix: string; options?: KeyOption[] | null }) {
  return (
    <fieldset className="space-y-3">
      <legend className="text-xs font-semibold text-muted mb-1">
        Options and answer key. Give each option a score from 0 to 100; exactly one scores 100 (the best answer). Others
        earn partial credit.
      </legend>
      {[0, 1, 2, 3].map((i) => {
        const o = (options || [])[i];
        const letter = String.fromCharCode(65 + i);
        const score = o ? optionScore(o) : i === 0 ? 100 : 0;
        return (
          <div key={i} className="border border-line rounded-xl p-3 space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="text-xs font-semibold text-muted w-4">{letter}</span>
              <input
                name="option_text"
                defaultValue={o?.text ?? ""}
                aria-label={`Option ${letter}`}
                placeholder={`Option ${letter}`}
                className={`flex-1 ${inputClass}`}
              />
              <label className="flex items-center gap-1.5 text-xs text-muted" htmlFor={`${idPrefix}-score-${i}`}>
                Score
                <input
                  id={`${idPrefix}-score-${i}`}
                  name="option_score"
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={score}
                  className="w-16 bg-surface border border-line-control rounded-lg px-2 py-1.5 text-sm text-center"
                />
              </label>
            </div>
            <div className="grid sm:grid-cols-[12rem_1fr] gap-2 pl-6">
              <select
                name="option_failure_type"
                defaultValue={isFailureType(o?.failure_type) ? o!.failure_type : ""}
                aria-label={`Option ${letter} failure type`}
                className={`text-xs ${inputClass}`}
              >
                <option value="">No failure type (best answer)</option>
                {FAILURE_TYPES.map((f) => (
                  <option key={f} value={f}>
                    {FAILURE_TYPE_LABELS[f]}
                  </option>
                ))}
              </select>
              <input
                name="option_rationale"
                defaultValue={o?.rationale ?? ""}
                maxLength={300}
                aria-label={`Option ${letter} rationale`}
                placeholder="Why this option earns its score (staff only)"
                className={`text-xs ${inputClass}`}
              />
            </div>
          </div>
        );
      })}
    </fieldset>
  );
}
