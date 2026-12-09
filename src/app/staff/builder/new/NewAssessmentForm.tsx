"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { generateDraft, suggestCompetencies, type AssessmentPurpose, type DraftInput, type DraftResult } from "../actions";
import type { TestType } from "@/lib/competency-admin";
import { LEVELS, LEVEL_KEYS, includesLeadership, type LevelKey } from "@/lib/levels";
import { CONTEXT_BUDGET_CHARS, INSTRUCTIONS_MAX_CHARS, JD_MAX_CHARS, NOTES_MAX_CHARS } from "@/lib/ai-context";
import { RoleLevelPicker } from "./RoleLevelPicker";
import { ContextCard } from "./ContextCard";
import { MeasureCard } from "./MeasureCard";
import { GenerationProgress } from "./GenerationProgress";
import { questionTotalFor, type AssessmentLength, type GenerationLanguage, type QuestionMix } from "@/lib/generation";
import type { EngineKey } from "@/lib/ai-engine";
import { DIFFICULTY_INFO, defaultDifficultyFor, isDifficulty, type Difficulty } from "@/lib/difficulty";
import { RESPONSE_FORMAT_LABELS, defaultFormatFor, isResponseFormat, type ResponseFormat } from "@/lib/response-format";
import { EMPTY_ROLE_CONTEXT, MAX_COMPETENCIES, type CatalogCompetency, type CatalogEngine, type Combo, type FamilyLink, type Job, type JobFamily, type OneOff, type RoleContext } from "./types";
import { buttonClass } from "@/components/ui/Button";
import { ProgressBar } from "@/components/ui";

export type { CatalogCompetency, CatalogEngine } from "./types";

// Version 2: the form no longer stores positions (plan v2). Older saved state
// under the v1 key is ignored, so nobody restores a half-removed selection.
const STORAGE_KEY = "aiac-new-assessment-v2";
const MAX_COMBINATIONS = LEVEL_KEYS.length;
const CONCURRENCY = 2;
// Core competencies pre-selected; two places are kept free for Leadership.
const CORE_DEFAULT = 6;
const LEADERSHIP_SEED = 2;

// The four steps of "New test" (plan flow F4). Each asks one question.
const STEPS = ["Role and level", "What to measure", "Help the AI", "Check and create"] as const;
const LAST_STEP = STEPS.length - 1;

type Saved = {
  testType?: TestType;
  useStrategy?: boolean;
  jobTitle: string;
  levels: LevelKey[];
  ctx: RoleContext;
  instructions: string;
  oneOffs: OneOff[];
  competencyIds: string[];
  length: AssessmentLength;
  mix: QuestionMix;
  purpose: AssessmentPurpose;
  language: GenerationLanguage;
  engine: EngineKey | "";
  customTitle?: string;
  difficulty?: Difficulty | "";
  answerFormat?: ResponseFormat | "";
};

function leadershipSeedIds(comps: CatalogCompetency[], alreadySelected: number): string[] {
  return comps
    .filter((c) => c.category === "Leadership")
    .slice(0, Math.max(0, Math.min(LEADERSHIP_SEED, MAX_COMPETENCIES - alreadySelected)))
    .map((c) => c.id);
}

function initialCompetencies(comps: CatalogCompetency[], levels: LevelKey[]): string[] {
  const core = comps.filter((c) => c.category === "Core").slice(0, CORE_DEFAULT).map((c) => c.id);
  if (!levels.some((l) => includesLeadership(l))) return core;
  return [...core, ...leadershipSeedIds(comps, core.length)];
}

// Orders levels the same way as the level table, so the chips read in order.
function sortLevels(levels: LevelKey[]): LevelKey[] {
  return LEVEL_KEYS.filter((l) => levels.includes(l));
}

export function NewAssessmentForm({
  competencies,
  engines,
  defaultEngine,
  canUseAi,
  aiDisabledReason,
  quota,
  jobFamilies = [],
  familyLinks = [],
  hasStrategy = false,
}: {
  hasStrategy?: boolean;
  jobFamilies?: JobFamily[];
  familyLinks?: FamilyLink[];
  competencies: CatalogCompetency[];
  engines: CatalogEngine[];
  defaultEngine: EngineKey;
  canUseAi: boolean;
  aiDisabledReason: string | null;
  quota: { used: number; total: number };
}) {
  const router = useRouter();

  const [testType, setTestType] = useState<TestType>("position");
  const [useStrategy, setUseStrategy] = useState(true);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [suggestNote, setSuggestNote] = useState<string | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [jobTitle, setJobTitle] = useState("");
  const [levels, setLevels] = useState<LevelKey[]>([]);
  const [ctx, setCtx] = useState<RoleContext>(EMPTY_ROLE_CONTEXT);
  const [instructions, setInstructions] = useState("");
  const [oneOffs, setOneOffs] = useState<OneOff[]>([]);
  const [competencyIds, setCompetencyIds] = useState<string[]>(() => initialCompetencies(competencies, []));
  const [length, setLength] = useState<AssessmentLength>("standard");
  const [mix, setMix] = useState<QuestionMix>("balanced");
  const [purpose, setPurpose] = useState<AssessmentPurpose>("hiring");
  const [language, setLanguage] = useState<GenerationLanguage>("en");
  const [engine, setEngine] = useState<EngineKey | "">("");
  const [customTitle, setCustomTitle] = useState("");
  // "" = each draft follows its level's default difficulty.
  const [difficulty, setDifficulty] = useState<Difficulty | "">("");
  // Batch 38: "" = each draft uses its level's answer format.
  const [answerFormat, setAnswerFormat] = useState<ResponseFormat | "">("");
  // Leadership competencies are added once, when a manager-or-above level is
  // first chosen, so the form starts with room for them. After that the
  // reviewer's own choices are never changed.
  const leadershipSeeded = useRef(false);
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [running, setRunning] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [restored, setRestored] = useState(false);
  const batchId = useRef<string>("");
  const [step, setStep] = useState(0);

  // Restore the form for this browser session (not across sessions), so an
  // error or a refresh does not lose what the admin typed.
  // Reading sessionStorage is an external system, so setting state from it
  // once on mount is the intended use here.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as Partial<Saved>;
        if (saved.testType === "general" || saved.testType === "position") setTestType(saved.testType);
        if (typeof saved.useStrategy === "boolean") setUseStrategy(saved.useStrategy);
        if (saved.jobTitle !== undefined) setJobTitle(saved.jobTitle);
        if (saved.levels) setLevels(saved.levels);
        if (saved.ctx) setCtx(saved.ctx);
        if (saved.instructions) setInstructions(saved.instructions);
        if (saved.oneOffs) setOneOffs(saved.oneOffs);
        if (saved.competencyIds) {
          setCompetencyIds(saved.competencyIds);
          leadershipSeeded.current = true;
        }
        if (saved.length) setLength(saved.length);
        if (saved.mix) setMix(saved.mix);
        if (saved.purpose) setPurpose(saved.purpose);
        if (saved.language) setLanguage(saved.language);
        if (saved.engine !== undefined) setEngine(saved.engine);
        if (saved.customTitle) setCustomTitle(saved.customTitle);
        if (isDifficulty(saved.difficulty)) setDifficulty(saved.difficulty);
        if (isResponseFormat(saved.answerFormat)) setAnswerFormat(saved.answerFormat);
      }
    } catch {
      // Storage can be blocked or full; the form still works without it.
    }
    setRestored(true);
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!restored) return;
    try {
      const saved: Saved = { testType, useStrategy, jobTitle, levels, ctx, instructions, oneOffs, competencyIds, length, mix, purpose, language, engine, customTitle, difficulty, answerFormat };
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // ignore
    }
  }, [restored, testType, useStrategy, jobTitle, levels, ctx, instructions, oneOffs, competencyIds, length, mix, purpose, language, engine, customTitle, difficulty, answerFormat]);

  // Choosing a manager-or-above level seeds Leadership competencies once.
  function changeLevels(next: LevelKey[]) {
    setLevels(next);
    if (leadershipSeeded.current || !next.some((l) => includesLeadership(l))) return;
    leadershipSeeded.current = true;
    setCompetencyIds((ids) => {
      if (ids.some((id) => competencies.find((c) => c.id === id)?.category === "Leadership")) return ids;
      return [...ids, ...leadershipSeedIds(competencies, ids.length)];
    });
  }

  const combos: Combo[] = useMemo(
    () => sortLevels(levels).map((l) => ({ key: l, level: l, included: true })),
    [levels]
  );

  const includedCombos = combos.filter((c) => c.included);
  const remainingQuota = Math.max(0, quota.total - quota.used);
  const aiPossible = canUseAi && engines.some((e) => e.enabled && e.configured);
  // When the default engine cannot be used (no key, or switched off), the first
  // engine that can is used instead, so a draft never fails for that reason.
  const defaultUsable = engines.some((e) => e.key === defaultEngine && e.enabled && e.configured);
  const fallbackEngine = defaultUsable ? null : engines.find((e) => e.enabled && e.configured)?.key ?? null;
  const effectiveEngine: EngineKey | "" = engine || fallbackEngine || "";

  const general = testType === "general";
  // What the drafts are called in progress and links.
  const draftName = general ? "General competency test" : jobTitle.trim();

  // "Choose and rank for me": the AI picks and ranks competencies for this
  // test from the catalogue, the company strategy and the HR priorities.
  async function chooseForMe() {
    if (levels.length === 0) {
      setFormError("Choose a level in step 1 first.");
      return;
    }
    setFormError(null);
    setSuggesting(true);
    try {
      const top = sortLevels(levels)[sortLevels(levels).length - 1];
      const r = await suggestCompetencies({ testType, jobTitle: jobTitle.trim(), level: top, purpose, max: Math.min(MAX_COMPETENCIES, 8), useStrategy: hasStrategy && useStrategy });
      if (!r.ok) {
        setFormError(r.error);
        return;
      }
      leadershipSeeded.current = true;
      setCompetencyIds(r.ids);
      setReasons(r.reasons);
      setSuggestNote(
        r.note ??
          `Chosen and ranked by the AI${r.strategyUsed ? " for the company strategy" : ""}. The order is the order of the sections. Change anything you like.`
      );
    } catch {
      setFormError("The suggestion didn't arrive. Try again, or choose by hand.");
    } finally {
      setSuggesting(false);
    }
  }

  function validate(): string | null {
    if (!general && jobTitle.trim().length < 2) return "Type the job title first.";
    if (levels.length === 0) return "Choose at least one level.";
    if (includedCombos.length > MAX_COMBINATIONS) return `Generate at most ${MAX_COMBINATIONS} drafts at a time.`;
    if (competencyIds.length === 0) return "Choose at least one competency.";
    if (instructions.length > INSTRUCTIONS_MAX_CHARS) return `The shared instructions are longer than ${INSTRUCTIONS_MAX_CHARS.toLocaleString()} characters.`;
    if (ctx.jobDescription.length > JD_MAX_CHARS) return "The job description is too long.";
    if (ctx.notes.length > NOTES_MAX_CHARS) return "The notes are too long.";
    return null;
  }

  // Each step is checked when the person presses Next, so the message is
  // about the thing on screen and not about a card they cannot see.
  function stepError(from: number): string | null {
    if (from === 0) {
      if (!general && jobTitle.trim().length < 2) return "Type the job title first.";
      if (levels.length === 0) return "Choose at least one level.";
    }
    if (from === 1 && competencyIds.length === 0) return "Choose at least one competency.";
    if (from === 2) {
      if (instructions.length > INSTRUCTIONS_MAX_CHARS) return `The shared instructions are longer than ${INSTRUCTIONS_MAX_CHARS.toLocaleString()} characters.`;
      if (ctx.jobDescription.length > JD_MAX_CHARS) return "The job description is too long.";
      if (ctx.notes.length > NOTES_MAX_CHARS) return "The notes are too long.";
    }
    return null;
  }

  function goNext() {
    const err = stepError(step);
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    setStep((s) => Math.min(LAST_STEP, s + 1));
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function goBack() {
    setFormError(null);
    setStep((s) => Math.max(0, s - 1));
  }

  function startNewBatch() {
    setJobs({});
    setFormError(null);
    setStep(0);
  }

  function buildInput(combo: Combo, attempt: number, empty: boolean): DraftInput {
    return {
      batchId: batchId.current,
      idempotencyKey: `${batchId.current}:${combo.key}:${attempt}`,
      vacancyTitle: general ? "" : jobTitle.trim(),
      testType,
      useStrategy: hasStrategy ? useStrategy : false,
      level: combo.level,
      purpose,
      language,
      competencyIds,
      length,
      mix,
      difficulty: difficulty || defaultDifficultyFor(combo.level),
      answerFormat: answerFormat || defaultFormatFor(combo.level),
      engine: effectiveEngine || null,
      instructions,
      jobDescription: general ? "" : ctx.jobDescription,
      notes: ctx.notes,
      // One-off files used to be shown but never sent. Both kinds go to the AI now.
      files: [...ctx.files, ...oneOffs],
      customTitle: includedCombos.length === 1 ? customTitle : undefined,
      emptyDraft: empty,
    };
  }

  function setJob(key: string, patch: Partial<Job>) {
    setJobs((j) => ({ ...j, [key]: { ...(j[key] ?? { status: "queued", attempt: 1, empty: false, warnings: [], emptyDraftAllowed: true }), ...patch } as Job }));
  }

  async function runCombos(targets: Combo[], empty: boolean) {
    setRunning(true);
    const queue = [...targets];
    const worker = async () => {
      while (queue.length > 0) {
        const combo = queue.shift()!;
        const attempt = (jobs[combo.key]?.attempt ?? 0) + 1;
        setJob(combo.key, { status: "running", attempt, empty, error: undefined, warnings: [], startedAt: Date.now() });
        let result: DraftResult;
        try {
          result = await generateDraft(buildInput(combo, attempt, empty));
        } catch {
          result = { ok: false, error: "The connection dropped before the draft finished. Retry this one.", emptyDraftAllowed: true };
        }
        if (result.ok) {
          setJob(combo.key, { status: "done", assessmentId: result.assessmentId, warnings: result.warnings, error: undefined });
        } else {
          setJob(combo.key, { status: "failed", error: result.error, emptyDraftAllowed: result.emptyDraftAllowed, warnings: [] });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
    setRunning(false);
  }

  async function onGenerate() {
    const err = validate();
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    if (!aiPossible) {
      setFormError(aiDisabledReason || "AI generation isn't available. Use Create empty drafts instead.");
      return;
    }
    if (includedCombos.length > remainingQuota) {
      setFormError(`${includedCombos.length} drafts would exceed this month's AI quota (${remainingQuota} left). Remove a level, or create empty drafts.`);
      return;
    }
    batchId.current = crypto.randomUUID();
    setJobs(Object.fromEntries(includedCombos.map((c) => [c.key, { status: "queued", attempt: 0, empty: false, warnings: [], emptyDraftAllowed: true } as Job])));
    await runCombos(includedCombos, false);
  }

  async function onEmptyDrafts() {
    const err = validate();
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    batchId.current = crypto.randomUUID();
    await runCombos(includedCombos, true);
  }

  async function retry(key: string) {
    const combo = combos.find((c) => c.key === key);
    if (!combo) return;
    await runCombos([combo], jobs[key]?.empty === true);
  }

  const doneJobs = Object.entries(jobs).filter(([, j]) => j.status === "done" && j.assessmentId);
  const allFinished = Object.keys(jobs).length > 0 && Object.values(jobs).every((j) => j.status === "done" || j.status === "failed") && !running;

  useEffect(() => {
    if (allFinished && doneJobs.length === 1 && Object.keys(jobs).length === 1) {
      router.push(`/staff/builder/${doneJobs[0][1].assessmentId}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allFinished]);

  const contextEngine = engines.find((e) => e.key === (effectiveEngine || defaultEngine));
  const started = Object.keys(jobs).length > 0;
  // In the chosen order: the order of the sections.
  const chosenCompetencies = competencyIds.map((id) => competencies.find((c) => c.id === id)).filter((c): c is CatalogCompetency => !!c);
  const engineName = engines.find((e) => e.key === (effectiveEngine || defaultEngine))?.displayName ?? (effectiveEngine || defaultEngine);

  return (
    <div className="space-y-6">
      <div>
        <div className="flex items-baseline justify-between gap-3 mb-2">
          <p className="text-sm font-semibold text-foreground">{STEPS[step]}</p>
          <p className="text-xs font-semibold text-muted" aria-live="polite">
            Step {step + 1} of {STEPS.length}
          </p>
        </div>
        <ProgressBar value={((step + 1) / STEPS.length) * 100} barClass="bg-brand" />
      </div>

      {formError && (
        <div role="alert" className="rounded-xl border border-critical/30 bg-critical-soft text-critical text-sm px-4 py-3">
          {formError}
        </div>
      )}

      {step === 0 && <RoleLevelPicker testType={testType} setTestType={setTestType} jobTitle={jobTitle} setJobTitle={setJobTitle} levels={levels} setLevels={changeLevels} />}

      {step === 1 && (
        <section className="rounded-card border border-line bg-surface p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-bold text-foreground text-sm">Let the AI choose and rank</p>
              <p className="text-xs text-muted">
                It picks the competencies that matter most for this {general ? "general test" : "position"} and level
                {hasStrategy ? ", focused on the company strategy" : ""}, and puts the most important first. Optional.
              </p>
            </div>
            <button type="button" onClick={() => void chooseForMe()} disabled={suggesting} className={buttonClass({ variant: "secondary", size: "md" })}>
              {suggesting ? "Choosing…" : "Choose and rank for me"}
            </button>
          </div>
          {hasStrategy ? (
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={useStrategy} onChange={(e) => setUseStrategy(e.target.checked)} className="w-4 h-4 accent-[color:var(--brand)]" />
              Focus the questions on the company strategy
            </label>
          ) : (
            <p className="text-xs text-muted">No company strategy is set. An admin can add one in Settings, Competencies and strategy.</p>
          )}
          {suggestNote && <p className="text-xs text-accent-dark">{suggestNote}</p>}
        </section>
      )}

      {step === 1 && (
        <MeasureCard
          reasons={reasons}
          competencies={competencies}
          competencyIds={competencyIds}
          setCompetencyIds={setCompetencyIds}
          customTitle={customTitle}
          setCustomTitle={setCustomTitle}
          draftCount={includedCombos.length}
          length={length}
          setLength={setLength}
          mix={mix}
          setMix={setMix}
          purpose={purpose}
          setPurpose={setPurpose}
          language={language}
          setLanguage={setLanguage}
          engine={effectiveEngine}
          setEngine={setEngine}
          difficulty={difficulty}
          setDifficulty={setDifficulty}
          answerFormat={answerFormat}
          setAnswerFormat={setAnswerFormat}
          engines={engines}
          defaultEngine={defaultEngine}
          levelsIncluded={levels}
          jobFamilies={jobFamilies}
          familyLinks={familyLinks}
        />
      )}

      {step === 2 && (
        <ContextCard
          ctx={ctx}
          setCtx={setCtx}
          instructions={instructions}
          setInstructions={setInstructions}
          oneOffs={oneOffs}
          setOneOffs={setOneOffs}
          contextEngine={contextEngine}
          general={general}
        />
      )}

      {step === LAST_STEP && (
        <>
          <section className="rounded-card border border-line bg-surface p-5 space-y-4">
            <header className="flex items-baseline justify-between gap-3">
              <h2 className="font-bold text-foreground">Check and create</h2>
              <span className="text-xs font-semibold text-muted">
                {includedCombos.length} draft{includedCombos.length === 1 ? "" : "s"}
              </span>
            </header>
            <dl className="grid sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2.5 text-sm">
              <dt className="text-muted">Type</dt>
              <dd className="font-semibold text-foreground">{general ? "General (competencies only)" : "For a position"}</dd>
              {!general && (
                <>
                  <dt className="text-muted">Job title</dt>
                  <dd className="font-semibold text-foreground">{jobTitle.trim()}</dd>
                </>
              )}
              <dt className="text-muted">Levels</dt>
              <dd className="text-foreground">{sortLevels(levels).map((l) => LEVELS[l].label).join(", ")}</dd>
              <dt className="text-muted">Measures</dt>
              <dd className="text-foreground">{chosenCompetencies.map((c) => c.name).join(", ")}</dd>
              <dt className="text-muted">Company strategy</dt>
              <dd className="text-foreground">{hasStrategy && useStrategy ? "The cases focus on it" : "Not used"}</dd>
              <dt className="text-muted">Purpose and length</dt>
              <dd className="text-foreground capitalize">
                {purpose}, {length} (about {questionTotalFor(length, competencyIds.length)} questions)
              </dd>
              <dt className="text-muted">Difficulty</dt>
              <dd className="text-foreground">
                {difficulty
                  ? DIFFICULTY_INFO[difficulty].label
                  : sortLevels(levels)
                      .map((l) => (levels.length > 1 ? `${LEVELS[l].label}: ${DIFFICULTY_INFO[defaultDifficultyFor(l)].label}` : DIFFICULTY_INFO[defaultDifficultyFor(l)].label))
                      .join(", ")}
              </dd>
              <dt className="text-muted">Answer format</dt>
              <dd className="text-foreground">
                {answerFormat
                  ? RESPONSE_FORMAT_LABELS[answerFormat]
                  : sortLevels(levels)
                      .map((l) => (levels.length > 1 ? `${LEVELS[l].label}: ${RESPONSE_FORMAT_LABELS[defaultFormatFor(l)]}` : RESPONSE_FORMAT_LABELS[defaultFormatFor(l)]))
                      .join(", ")}
              </dd>
              <dt className="text-muted">Language</dt>
              <dd className="text-foreground">{language === "en" ? "English" : language === "az" ? "Azərbaycan dili" : "Русский"}</dd>
              <dt className="text-muted">Context for the AI</dt>
              <dd className="text-foreground">
                {ctx.jobDescription.trim() || ctx.notes.trim() || ctx.files.length > 0 || instructions.trim()
                  ? [ctx.jobDescription.trim() && "job description", ctx.notes.trim() && "notes", ctx.files.length > 0 && `${ctx.files.length} file${ctx.files.length === 1 ? "" : "s"}`, instructions.trim() && "instructions"]
                      .filter(Boolean)
                      .join(", ")
                  : "None added. That is fine."}
              </dd>
              <dt className="text-muted">AI engine</dt>
              <dd className="text-foreground">{engineName}</dd>
            </dl>
            <p className="text-xs text-muted">
              {quota.total > 0 ? `${remainingQuota} of ${quota.total} AI actions left this month. ` : "AI quota is set to 0. "}
              Context budget: up to {CONTEXT_BUDGET_CHARS.toLocaleString()} characters per draft. A person reviews every draft before it is published.
            </p>
          </section>

          {!aiPossible && aiDisabledReason && (
            <div role="status" className="rounded-xl border border-line bg-surface-sunken text-sm text-foreground px-4 py-3">
              {aiDisabledReason}
            </div>
          )}

          <GenerationProgress combos={includedCombos} jobTitle={draftName} jobs={jobs} running={running} onRetry={retry} />

          {allFinished && doneJobs.length > 1 && (
            <section className="rounded-card border border-line bg-surface p-5">
              <p className="font-semibold text-foreground mb-1">Your tests are ready to review</p>
              <p className="text-sm text-muted mb-3">Open each draft, check the questions, then publish. After publishing you can invite candidates.</p>
              <ul className="space-y-2">
                {doneJobs.map(([key, j]) => (
                  <li key={key}>
                    <Link href={`/staff/builder/${j.assessmentId}`} className="text-sm text-accent-dark hover:underline">
                      {draftName} — {LEVELS[combos.find((c) => c.key === key)!.level].label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {step > 0 && !started && (
            <button type="button" onClick={goBack} className={buttonClass({ variant: "ghost", size: "md" })}>
              Back
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {step === 2 && (
            <button type="button" onClick={goNext} className={buttonClass({ variant: "ghost", size: "md" })}>
              Skip
            </button>
          )}
          {step < LAST_STEP && (
            <button type="button" onClick={goNext} className={buttonClass({ size: "md" })}>
              Next
            </button>
          )}
          {step === LAST_STEP && !started && (
            <>
              <button
                type="button"
                onClick={onEmptyDrafts}
                disabled={running || includedCombos.length === 0}
                className={buttonClass({ variant: "secondary", size: "md" })}
              >
                Create empty draft{includedCombos.length === 1 ? "" : "s"}
              </button>
              <button type="button" onClick={onGenerate} disabled={running || includedCombos.length === 0 || !aiPossible} className={buttonClass({ size: "md" })}>
                Generate test{includedCombos.length === 1 ? "" : "s"}
              </button>
            </>
          )}
          {step === LAST_STEP && started && (
            <button type="button" onClick={startNewBatch} disabled={running} className={buttonClass({ variant: "secondary", size: "md" })}>
              {running ? "Generating…" : "Start a new test"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
