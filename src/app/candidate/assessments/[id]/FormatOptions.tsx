"use client";

// The two newer multiple-choice answer formats on the exam screen (Batch 38):
// rate every option on the 4-point labelled scale, and pick the most and the least effective option.
// The answer is kept as one string (src/lib/response-format.ts), so drafts,
// the server copy and submit work exactly as for a single pick. Nothing here
// knows the answer key: options arrive as key and text only.

import { fillText } from "@/lib/dates";
import type { Dict } from "@/i18n/en";
import { RATING_VALUES, parseBestWorst, parseRatings, pickBestWorst, setRating } from "@/lib/response-format";

type Option = { key: string; text: string };
type Text = Dict["candidate"]["exam"];
type LangAttr = { lang?: string };

// The id of an option's text, so each control can point screen readers to it.
const optionTextId = (questionId: string, key: string) => `opt_${questionId}_${key}`;

export function RateAllOptions({
  questionId,
  options,
  value,
  onChange,
  disabled,
  text,
  contentLangAttr,
}: {
  questionId: string;
  options: Option[];
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  text: Text;
  contentLangAttr: LangAttr;
}) {
  const ratings = parseRatings(value);
  const rated = options.filter((o) => ratings[o.key] !== undefined).length;
  // The four labelled steps (quality standard section 6), in the candidate's language.
  const labels: Record<number, string> = { 1: text.rating1, 2: text.rating2, 3: text.rating3, 4: text.rating4 };
  return (
    <div>
      <p className="mb-4 text-base font-medium text-foreground">{text.formatRateAll}</p>
      <div className="space-y-3">
        {options.map((opt) => {
          const current = ratings[opt.key];
          return (
            <fieldset
              key={opt.key}
              disabled={disabled}
              className={`rounded-card border px-4 py-3.5 ${current !== undefined ? "border-brand bg-accent-soft" : "border-line bg-surface"} ${disabled ? "opacity-50" : ""}`}
            >
              <legend className="sr-only">{fillText(text.ratingAria, { key: opt.key })}</legend>
              <div className="flex items-start gap-4">
                <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-background text-sm font-bold text-foreground ring-1 ring-inset ring-line">
                  {opt.key}
                </span>
                <span id={optionTextId(questionId, opt.key)} className="text-base leading-snug text-foreground" {...contentLangAttr}>
                  {opt.text}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 sm:pl-[3.25rem]">
                {RATING_VALUES.map((n) => {
                  const selected = current === n;
                  return (
                    <label
                      key={n}
                      className={`flex min-h-11 items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold leading-snug ring-1 ring-inset transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-accent ${
                        disabled ? "cursor-not-allowed" : "cursor-pointer"
                      } ${selected ? "bg-brand text-on-primary ring-brand" : "bg-surface text-foreground ring-line-control hover:ring-line-strong"}`}
                    >
                      <input
                        type="radio"
                        name={`rate_${questionId}_${opt.key}`}
                        value={n}
                        checked={selected}
                        disabled={disabled}
                        onChange={() => onChange(setRating(value, opt.key, n))}
                        aria-label={`${fillText(text.ratingAria, { key: opt.key })}: ${n}, ${labels[n]}`}
                        // The option text is read with each rating.
                        aria-describedby={optionTextId(questionId, opt.key)}
                        className="sr-only"
                      />
                      <span aria-hidden className="tabular-nums">{n}</span>
                      <span aria-hidden>{labels[n]}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </div>
      <p className="mt-3 text-sm tabular-nums text-muted" aria-live="polite">
        {fillText(text.ratedCount, { n: rated, total: options.length })}
      </p>
    </div>
  );
}

export function BestWorstOptions({
  questionId,
  questionNumber,
  options,
  value,
  onChange,
  disabled,
  text,
  contentLangAttr,
}: {
  questionId: string;
  questionNumber: number;
  options: Option[];
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  text: Text;
  contentLangAttr: LangAttr;
}) {
  const bw = parseBestWorst(value);
  const pill = (selected: boolean, tone: "best" | "worst", blocked: boolean) =>
    `inline-flex min-h-11 items-center justify-center rounded-md px-3 text-sm font-semibold ring-1 ring-inset transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-accent ${
      disabled || blocked ? "cursor-not-allowed" : "cursor-pointer"
    } ${blocked ? "opacity-40" : ""} ${
      selected
        ? tone === "best"
          ? "bg-brand text-on-primary ring-brand"
          : "bg-warning-soft text-warning ring-warning/50"
        : "bg-surface text-foreground ring-line-control hover:ring-line-strong"
    }`;
  return (
    <div>
      <p className="mb-4 text-base font-medium text-foreground">{text.formatBestWorst}</p>
      {/* Two radio groups (name best_ and worst_) share the option rows. The
          same option cannot be both: the control for the option that holds
          the other pick is disabled (arrow keys skip it), so moving one pick
          never clears the other. */}
      <div className="space-y-3">
        {options.map((opt) => {
          const isBest = bw.best === opt.key;
          const isWorst = bw.worst === opt.key;
          const textId = optionTextId(questionId, opt.key);
          return (
            <div
              key={opt.key}
              className={`rounded-card border px-4 py-3.5 ${isBest ? "border-brand bg-accent-soft" : isWorst ? "border-warning/50" : "border-line bg-surface"} ${disabled ? "opacity-50" : ""}`}
            >
              <div className="flex items-start gap-4">
                <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-background text-sm font-bold text-foreground ring-1 ring-inset ring-line">
                  {opt.key}
                </span>
                <span id={textId} className="text-base leading-snug text-foreground" {...contentLangAttr}>
                  {opt.text}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2 sm:pl-[3.25rem]">
                <label className={pill(isBest, "best", isWorst)}>
                  <input
                    type="radio"
                    name={`best_${questionId}`}
                    value={opt.key}
                    checked={isBest}
                    disabled={disabled || isWorst}
                    onChange={() => onChange(pickBestWorst(value, "best", opt.key))}
                    aria-label={`${fillText(text.mostEffectiveAria, { n: questionNumber })}: ${opt.key}${isWorst ? `, ${text.pickedAsLeast}` : ""}`}
                    aria-describedby={textId}
                    className="sr-only"
                  />
                  <span aria-hidden>{text.mostEffective}</span>
                </label>
                <label className={pill(isWorst, "worst", isBest)}>
                  <input
                    type="radio"
                    name={`worst_${questionId}`}
                    value={opt.key}
                    checked={isWorst}
                    disabled={disabled || isBest}
                    onChange={() => onChange(pickBestWorst(value, "worst", opt.key))}
                    aria-label={`${fillText(text.leastEffectiveAria, { n: questionNumber })}: ${opt.key}${isBest ? `, ${text.pickedAsMost}` : ""}`}
                    aria-describedby={textId}
                    className="sr-only"
                  />
                  <span aria-hidden>{text.leastEffective}</span>
                </label>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
