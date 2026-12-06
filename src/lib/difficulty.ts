// The difficulty dial (Batch 37, quality standard section 7): Standard,
// Advanced and Ultimate. Each draft stores the setting it was generated with
// (assessments.difficulty). A null value on older drafts means "derived from
// the level", which resolveDifficulty() works out the same way the wizard does.
//
// Owner decision (3 Dec 2026): Standard for junior levels, Advanced for middle
// and senior levels, Ultimate for C-level.

import type { LevelKey } from "@/lib/levels";

export const DIFFICULTY_KEYS = ["standard", "advanced", "ultimate"] as const;
export type Difficulty = (typeof DIFFICULTY_KEYS)[number];

export function isDifficulty(value: unknown): value is Difficulty {
  return typeof value === "string" && (DIFFICULTY_KEYS as readonly string[]).includes(value);
}

const DEFAULT_BY_LEVEL: Record<LevelKey, Difficulty> = {
  entry: "standard",
  senior: "advanced",
  manager: "advanced",
  director: "advanced",
  c_level: "ultimate",
};

/** The difficulty a level gets when the reviewer does not choose one. */
export function defaultDifficultyFor(level: LevelKey): Difficulty {
  return DEFAULT_BY_LEVEL[level];
}

/** The stored setting when it is valid, otherwise the level's default. */
export function resolveDifficulty(stored: unknown, level: LevelKey): Difficulty {
  return isDifficulty(stored) ? stored : defaultDifficultyFor(level);
}

export const DIFFICULTY_INFO: Record<Difficulty, { label: string; summary: string }> = {
  standard: {
    label: "Standard",
    summary: "A real trade-off with the facts on the page. One or two things to weigh.",
  },
  advanced: {
    label: "Advanced",
    summary: "Concrete figures or a constraint the candidate must notice. Two strong options.",
  },
  ultimate: {
    label: "Ultimate",
    summary: "No clean option. The best and second-best differ by one buried fact. Strong leaders score about 60-75%.",
  },
};

// What each setting adds to the generation prompt. The levers are the ones in
// section 4 of the quality standard; Ultimate adds the section 7 Ultimate tier.
export const DIFFICULTY_RULES: Record<Difficulty, string> = {
  standard: `DIFFICULTY: STANDARD
- Use one or two of these levers per case: competing legitimate values, a buried decisive fact, two sources to combine, about a third of the detail irrelevant, conflicting stakeholders, an option that cannot be undone.
- The facts needed for the key are all in the case and stated plainly. The candidate still has to weigh a real trade-off; the answer must not be reachable by picking the kindest or most careful-sounding option.`,
  advanced: `DIFFICULTY: ADVANCED
- Use at least three of these levers per case: competing legitimate values, a buried decisive fact (placed mid-case, not in the last sentence), two or three sources to combine (a figure, a quoted message, a deadline), about a third of the detail irrelevant, conflicting stakeholders with stated positions, an option that cannot be undone.
- Every multiple-choice case contains concrete figures (amounts in AZN, percentages, dates, counts) or a hard constraint (a contract term, a deadline, a capacity limit, a policy threshold) that the candidate must notice and use. The best option only wins if that figure or constraint is taken into account; the runner-up is what a careful reader picks who missed it.
- Arithmetic stays simple (compare or add two numbers). Test reasoning, not calculation.`,
  ultimate: `DIFFICULTY: ULTIMATE (the top setting: a strong senior leader scores about 60-75%, a non-expert near chance, almost nobody above 90%)
- No clean option: every option, including the best, carries a real, stated cost. The best is the least-bad choice given the facts, and its rationale says what it sacrifices.
- Two near-best options: the best and the runner-up are both attractive, and they are separated by ONE decisive fact buried in the middle of the case (a figure, a date, a clause, a remark from one stakeholder). Someone who reads carelessly picks the runner-up.
- Stack at least four of these levers in every case: competing legitimate values, the buried decisive fact, two or three sources to combine (for example a short line of figures and a quoted message), about a third of the detail irrelevant, stakeholders whose positions conflict and are stated, an option that closes off future choices (stated in the facts, not hidden in the option).
- The option that sounds right is wrong: in every multiple-choice item, the most lawyerly, the most caring or the most collaborative-sounding option fails on the decisive point (it delays a duty, breaks a commitment stated in the case, or is impractical with the time or money available). It is still something a competent leader might choose, so give it a real failure type (often caring_sounding_trap, near_miss or false_equivalence).
- Every case contains concrete figures or a hard constraint that decides the key. Arithmetic stays simple.
- Experts must still agree on the key: hard because of the trade-off and the buried fact, never because the key is a matter of taste. If two options are genuinely equal, rewrite the case so one fact separates them.`,
};
