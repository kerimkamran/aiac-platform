"use client";

import { LEVELS, LEVEL_KEYS, includesLeadership, type LevelKey } from "@/lib/levels";
import { DIFFICULTY_INFO, DIFFICULTY_KEYS, defaultDifficultyFor, type Difficulty } from "@/lib/difficulty";
import { RESPONSE_FORMAT_HELP, RESPONSE_FORMAT_LABELS, defaultFormatFor, isResponseFormat, type ResponseFormat } from "@/lib/response-format";
import { useState } from "react";
import { LENGTH_TOTALS, MIN_ITEMS_PER_COMPETENCY, questionTotalFor, type AssessmentLength, type GenerationLanguage, type QuestionMix } from "@/lib/generation";
import type { EngineKey } from "@/lib/ai-engine";
import type { AssessmentPurpose } from "../actions";
import { groupByJobFamily } from "@/lib/job-families";
import { MAX_COMPETENCIES, type CatalogCompetency, type CatalogEngine, type FamilyLink, type JobFamily } from "./types";

const PURPOSES: { value: AssessmentPurpose; label: string }[] = [
  { value: "hiring", label: "Hiring" },
  { value: "promotion", label: "Promotion" },
  { value: "development", label: "Development" },
];

const LENGTHS: { value: AssessmentLength; label: string }[] = [
  { value: "short", label: `Short · ${LENGTH_TOTALS.short} questions` },
  { value: "standard", label: `Standard · ${LENGTH_TOTALS.standard} questions` },
  { value: "deep", label: `Deep · ${LENGTH_TOTALS.deep} questions` },
];

const MIXES: { value: QuestionMix; label: string }[] = [
  { value: "balanced", label: "Balanced" },
  { value: "scenarios", label: "Mostly situational (multiple choice)" },
  { value: "open", label: "Mostly open-ended (behavioural)" },
];

const LANGUAGES: { value: GenerationLanguage; label: string }[] = [
  { value: "en", label: "English" },
  { value: "az", label: "Azərbaycan dili" },
  { value: "ru", label: "Русский" },
];

const CATEGORY_ORDER = ["Core", "Functional", "Leadership"];

export function MeasureCard({
  competencies,
  competencyIds,
  setCompetencyIds,
  length,
  setLength,
  mix,
  setMix,
  purpose,
  setPurpose,
  language,
  setLanguage,
  engine,
  setEngine,
  difficulty,
  setDifficulty,
  answerFormat,
  setAnswerFormat,
  engines,
  defaultEngine,
  levelsIncluded,
  customTitle,
  setCustomTitle,
  draftCount,
  jobFamilies,
  familyLinks,
  reasons = {},
}: {
  // Why the AI chose a competency ("Choose and rank for me"), by id.
  reasons?: Record<string, string>;
  competencies: CatalogCompetency[];
  competencyIds: string[];
  setCompetencyIds: (next: string[]) => void;
  length: AssessmentLength;
  setLength: (v: AssessmentLength) => void;
  mix: QuestionMix;
  setMix: (v: QuestionMix) => void;
  purpose: AssessmentPurpose;
  setPurpose: (v: AssessmentPurpose) => void;
  language: GenerationLanguage;
  setLanguage: (v: GenerationLanguage) => void;
  engine: EngineKey | "";
  setEngine: (v: EngineKey | "") => void;
  // "" = each draft uses its level's default difficulty.
  difficulty: Difficulty | "";
  setDifficulty: (v: Difficulty | "") => void;
  // "" = each draft uses its level's answer format.
  answerFormat: ResponseFormat | "";
  setAnswerFormat: (v: ResponseFormat | "") => void;
  engines: CatalogEngine[];
  defaultEngine: EngineKey;
  levelsIncluded: LevelKey[];
  customTitle: string;
  setCustomTitle: (v: string) => void;
  draftCount: number;
  jobFamilies: JobFamily[];
  familyLinks: FamilyLink[];
}) {
  const [functionalQuery, setFunctionalQuery] = useState("");
  const groups = CATEGORY_ORDER.map((cat) => ({ cat, items: competencies.filter((c) => c.category === cat) })).filter((g) => g.items.length > 0);
  const functionalGroups = groupByJobFamily(
    competencies.filter((c) => c.category === "Functional"),
    jobFamilies,
    familyLinks,
    functionalQuery
  );
  const totalQuestions = questionTotalFor(length, competencyIds.length);
  const selectedLeadership = competencies.some((c) => c.category === "Leadership" && competencyIds.includes(c.id));
  const leadershipApplies = levelsIncluded.some((l) => includesLeadership(l));
  const atLimit = competencyIds.length >= MAX_COMPETENCIES;
  const defaultEngineName = engines.find((e) => e.key === defaultEngine)?.displayName ?? defaultEngine;
  const defaultUsable = engines.some((e) => e.key === defaultEngine && e.enabled && e.configured);
  // The level defaults, in level order, e.g. "Entry / Specialist: Standard".
  const orderedLevels = LEVEL_KEYS.filter((l) => levelsIncluded.includes(l));
  const levelDefaults = orderedLevels.map((l) => `${LEVELS[l].label}: ${DIFFICULTY_INFO[defaultDifficultyFor(l)].label}`).join(", ");
  const defaultDifficultyLabel =
    orderedLevels.length === 1
      ? `Match the level (${DIFFICULTY_INFO[defaultDifficultyFor(orderedLevels[0])].label})`
      : orderedLevels.length > 1
        ? "Match each level"
        : "Match the level";

  function toggleCompetency(id: string) {
    if (competencyIds.includes(id)) setCompetencyIds(competencyIds.filter((x) => x !== id));
    else if (!atLimit) setCompetencyIds([...competencyIds, id]);
  }

  function renderOption(c: CatalogCompetency, groupKey: string) {
    const on = competencyIds.includes(c.id);
    const disabled = !on && atLimit;
    return (
      <label
        key={`${groupKey}:${c.id}`}
        className={`flex items-start gap-2.5 text-sm rounded-xl border px-3 py-2 ${
          on ? "border-accent bg-accent-soft" : "border-line bg-surface"
        } ${disabled ? "opacity-50" : "cursor-pointer"}`}
      >
        <input
          type="checkbox"
          checked={on}
          disabled={disabled}
          onChange={() => toggleCompetency(c.id)}
          className="mt-0.5 w-4 h-4 accent-[color:var(--brand)]"
        />
        <span>
          <span className="font-medium text-foreground">{c.name}</span>
          {c.priority === 1 && (
            <span className="ml-1.5 align-middle text-xs font-bold rounded-full px-1.5 py-0.5 bg-accent-soft text-accent-dark">High</span>
          )}
          {on && competencyIds.length > 1 && <span className="ml-1.5 text-xs text-muted">#{competencyIds.indexOf(c.id) + 1}</span>}
          {reasons[c.id] ? (
            <span className="block text-xs text-accent-dark">{reasons[c.id]}</span>
          ) : (
            c.description && <span className="block text-xs text-muted line-clamp-2">{c.description}</span>
          )}
        </span>
      </label>
    );
  }

  return (
    <section className="rounded-card border border-line bg-surface p-5 space-y-5">
      <header className="flex items-baseline justify-between gap-3">
        <h2 className="font-bold text-foreground">What should it measure?</h2>
        <span className="text-xs font-semibold text-muted">
          {competencyIds.length} of {MAX_COMPETENCIES} competencies
        </span>
      </header>

      <div className="space-y-4">
        {groups.map((g) =>
          g.cat === "Functional" ? (
            <fieldset key={g.cat} className="space-y-2">
              <legend className="text-xs font-semibold text-muted mb-1">{g.cat}</legend>
              <input
                type="search"
                value={functionalQuery}
                onChange={(e) => setFunctionalQuery(e.target.value)}
                placeholder="Search functional competencies"
                aria-label="Search functional competencies"
                className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
              />
              {functionalGroups.length === 0 && <p className="text-xs text-muted">No functional competency matches that search.</p>}
              {functionalGroups.map((fg) => (
                <div key={fg.key} className="space-y-2">
                  {fg.label && <p className="text-xs font-semibold text-foreground">{fg.label}</p>}
                  <div className="grid sm:grid-cols-2 gap-2">{fg.items.map((c) => renderOption(c, fg.key))}</div>
                </div>
              ))}
            </fieldset>
          ) : (
            <fieldset key={g.cat} className="space-y-2">
              <legend className="text-xs font-semibold text-muted mb-1">{g.cat}</legend>
              <div className="grid sm:grid-cols-2 gap-2">{g.items.map((c) => renderOption(c, g.cat))}</div>
            </fieldset>
          )
        )}
        {selectedLeadership && !leadershipApplies && (
          <p className="text-xs text-warning bg-warning-soft rounded-lg px-3 py-2">
            Leadership competencies are only used for Manager, Director and C-level drafts. They will be left out of the Entry and Senior drafts.
          </p>
        )}
        {atLimit && <p className="text-xs text-muted">A test can measure up to {MAX_COMPETENCIES} competencies.</p>}
      </div>

      <div className="grid sm:grid-cols-2 gap-5">
        <div className="space-y-2">
          <p className="text-xs font-semibold text-muted">Length</p>
          <div role="radiogroup" aria-label="Length" className="space-y-1.5">
            {LENGTHS.map((l) => (
              <label key={l.value} className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="radio" name="length" checked={length === l.value} onChange={() => setLength(l.value)} className="accent-[color:var(--brand)]" />
                {l.label}
              </label>
            ))}
          </div>
          {totalQuestions > LENGTH_TOTALS[length] && (
            <p className="text-xs text-muted">
              Each competency gets at least {MIN_ITEMS_PER_COMPETENCY} questions, so this test will have about {totalQuestions} questions.
            </p>
          )}
        </div>

        <div className="space-y-2">
          <label htmlFor="question-mix" className="text-xs font-semibold text-muted block">
            Question style
          </label>
          <select
            id="question-mix"
            value={mix}
            onChange={(e) => setMix(e.target.value as QuestionMix)}
            className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {MIXES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-2">
          <label htmlFor="purpose" className="text-xs font-semibold text-muted block">
            Purpose
          </label>
          <select
            id="purpose"
            value={purpose}
            onChange={(e) => setPurpose(e.target.value as AssessmentPurpose)}
            className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {PURPOSES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-2">
          <label htmlFor="language" className="text-xs font-semibold text-muted block">
            Candidate language
          </label>
          <select
            id="language"
            value={language}
            onChange={(e) => setLanguage(e.target.value as GenerationLanguage)}
            className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <details className="rounded-xl border border-line bg-surface px-4 py-3">
        <summary className="text-sm font-semibold cursor-pointer text-foreground">Advanced</summary>
        <div className="mt-3 space-y-4">
          <div className="space-y-2">
            <label htmlFor="custom-title" className="text-xs font-semibold text-muted block">
              Custom title (optional)
            </label>
            <input
              id="custom-title"
              value={customTitle}
              maxLength={120}
              onChange={(e) => setCustomTitle(e.target.value)}
              placeholder="Leave blank to use the job title and level"
              className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <p className="text-xs text-muted">
              {draftCount > 1
                ? "Applies only when one draft is created. A batch keeps the job title and level as titles."
                : "Used as the draft's title."}
            </p>
          </div>
          <div className="space-y-2">
            <label htmlFor="difficulty" className="text-xs font-semibold text-muted block">
              Difficulty
            </label>
            <select
              id="difficulty"
              value={difficulty}
              onChange={(e) => setDifficulty(e.target.value as Difficulty | "")}
              aria-describedby="difficulty-help"
              className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <option value="">{defaultDifficultyLabel}</option>
              {DIFFICULTY_KEYS.map((d) => (
                <option key={d} value={d}>
                  {DIFFICULTY_INFO[d].label}
                </option>
              ))}
            </select>
            <p id="difficulty-help" className="text-xs text-muted">
              {difficulty
                ? `${DIFFICULTY_INFO[difficulty].summary}${orderedLevels.length > 1 ? " Used for every level in this batch." : ""}`
                : orderedLevels.length > 1
                  ? `Each draft uses its level's setting: ${levelDefaults}.`
                  : orderedLevels.length === 1
                    ? DIFFICULTY_INFO[defaultDifficultyFor(orderedLevels[0])].summary
                    : "Standard for Entry, Advanced for Senior to Director, Ultimate for C-level."}
            </p>
          </div>
          <div className="space-y-2">
            <label htmlFor="answer-format" className="text-xs font-semibold text-muted block">
              Answer format
            </label>
            <select
              id="answer-format"
              value={answerFormat}
              onChange={(e) => setAnswerFormat(isResponseFormat(e.target.value) ? e.target.value : "")}
              aria-describedby="answer-format-help"
              className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <option value="">
                {orderedLevels.length === 1
                  ? `Match the level (${RESPONSE_FORMAT_LABELS[defaultFormatFor(orderedLevels[0])]})`
                  : orderedLevels.length > 1
                    ? "Match each level"
                    : "Match the level"}
              </option>
              <option value="best_worst">{RESPONSE_FORMAT_LABELS.best_worst}</option>
              <option value="rate_all">{RESPONSE_FORMAT_LABELS.rate_all}</option>
              <option value="single">{RESPONSE_FORMAT_LABELS.single} only</option>
            </select>
            <p id="answer-format-help" className="text-xs text-muted">
              {answerFormat
                ? `${RESPONSE_FORMAT_HELP[answerFormat]}${orderedLevels.length > 1 ? " Used for every level in this batch." : ""}`
                : orderedLevels.length === 1
                  ? RESPONSE_FORMAT_HELP[defaultFormatFor(orderedLevels[0])]
                  : "Best and worst for Entry; rate every option for Senior and above."}
            </p>
          </div>
          <div className="space-y-2">
          <label htmlFor="engine" className="text-xs font-semibold text-muted block">
            AI engine
          </label>
          <select
            id="engine"
            value={engine}
            onChange={(e) => setEngine(e.target.value as EngineKey | "")}
            className="w-full bg-surface border border-line-control rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          >
            <option value="" disabled={!defaultUsable}>
              Default ({defaultEngineName}){defaultUsable ? "" : " — not available"}
            </option>
            {engines.map((e) => (
              <option key={e.key} value={e.key} disabled={!e.enabled || !e.configured}>
                {e.displayName}
                {!e.configured ? " — no API key" : !e.enabled ? " — switched off" : e.allowContext ? "" : " — competencies and level only"}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">
            Only engines the Super Admin approved receive job descriptions and reference files. Others get the competencies and level only.
          </p>
          </div>
        </div>
      </details>
    </section>
  );
}
