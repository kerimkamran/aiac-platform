// The five generic role levels the builder asks about, and what each one
// means for generation and scoring. This table is where the old roadmap's
// rigor ideas live now: competing goods, pressure, stakeholder navigation and
// experience calibration are guidance per level, not separate projects.
//
// Pass marks are defaults and need HR sign-off before they are relied on
// (see the open items in the AIAC Assessment Builder plan).

export const LEVEL_KEYS = ["entry", "senior", "manager", "director", "c_level"] as const;
export type LevelKey = (typeof LEVEL_KEYS)[number];

export type LevelInfo = {
  label: string;
  // Indicator tiers to emphasise. All indicators are still sent to the model,
  // tagged "target" or "reference" for the level.
  targetTiers: ("Basic" | "Skilled" | "Expert")[];
  passMark: number;
  // Scenario guidance added to the generation prompt.
  scenarioGuidance: string;
  // What a strong answer must show at this level; used by the scoring prompt.
  scoringBar: string;
};

export const LEVELS: Record<LevelKey, LevelInfo> = {
  entry: {
    label: "Entry / Specialist",
    targetTiers: ["Basic", "Skilled"],
    passMark: 60,
    scenarioGuidance:
      "Own work with clear information. One stakeholder at a time. No people management, budgets or P&L. The right answer should be reachable with careful reasoning from the case itself.",
    scoringBar:
      "Clear, specific behaviour in the candidate's own work. Basic behaviour is enough for a pass; Skilled behaviour is the strong mark.",
  },
  senior: {
    label: "Senior Specialist",
    targetTiers: ["Skilled"],
    passMark: 70,
    scenarioGuidance:
      "Influence without authority across teams. Some ambiguity in the information. Two or three stakeholders with different priorities. Light time pressure.",
    scoringBar:
      "Skilled behaviour: the candidate influences others without formal authority, and considers more than their own team.",
  },
  manager: {
    label: "Manager",
    targetTiers: ["Skilled", "Expert"],
    passMark: 70,
    scenarioGuidance:
      "Leading a team. Competing priorities that cannot all be met. Time pressure. Stakeholder conflict inside the team and with a peer function. Some budget or resource trade-off.",
    scoringBar:
      "Skilled behaviour at minimum for a pass. Expert behaviour shows the candidate weighing team, peer and business trade-offs explicitly.",
  },
  director: {
    label: "Director / Head",
    targetTiers: ["Expert"],
    passMark: 75,
    scenarioGuidance:
      "Competing goods: every option has a real cost and at least two of the options are defensible. Several functions affected. Budget or P&L figures that the candidate must use. Political pressure and hidden agendas among stakeholders. The candidate must show what each option gives up.",
    scoringBar:
      "Expert behaviour: the answer names the trade-offs of the options it rejects, anticipates stakeholder reactions, and reflects real experience of owning results (budget, team, or P&L).",
  },
  c_level: {
    label: "C-Level",
    targetTiers: ["Expert"],
    passMark: 80,
    scenarioGuidance:
      "Board, regulator and enterprise-wide trade-offs. Long horizon. Reputational and legal risk. Decisions that cannot be reversed quickly. The candidate must weigh shareholders, employees, customers and the public.",
    scoringBar:
      "Expert behaviour at enterprise scale: decisions weigh long-term consequences, governance and reputation, and the answer shows judgement about what to escalate and what to own.",
  },
};

// How difficulty scales with the level (quality standard section 7). Harder
// means a longer time horizon, more interacting factors and higher stakes,
// never trivia or length. The table's four columns map to the five levels:
// Entry uses the first-line column for the candidate's own work, Senior
// Specialist sits between first-line and middle, Manager is middle management,
// Director is senior leadership, C-level is C-level.
export type LevelDemands = {
  timeHorizon: string;
  factors: string;
  stakeholders: string;
  ambiguity: string;
  information: string;
  stakes: string;
  ethics: string;
};

export const LEVEL_DEMANDS: Record<LevelKey, LevelDemands> = {
  entry: {
    timeHorizon: "consequences within 3 months to 1 year",
    factors: "2-3 factors to combine",
    stakeholders: "the candidate's team and own manager, or one customer",
    ambiguity: "a clear goal with an unclear method",
    information: "about one page of facts",
    stakes: "the candidate's own work and the team's output",
    ethics: "fairness and confidentiality",
  },
  senior: {
    timeHorizon: "consequences within 1 year",
    factors: "3-4 factors to combine",
    stakeholders: "the team, the own manager and one or two other teams",
    ambiguity: "a clear goal, an unclear method and one conflicting priority",
    information: "one or two short sources (a figure, a quoted message)",
    stakes: "the team's output and a cross-team commitment",
    ethics: "fairness, confidentiality and pressure to cut a corner",
  },
  manager: {
    timeHorizon: "consequences over 1-2 years",
    factors: "4-5 factors to combine",
    stakeholders: "peers and other functions as well as the own team",
    ambiguity: "conflicting priorities that cannot all be met",
    information: "three to five short sources (figures, a message, a plan)",
    stakes: "the unit's targets",
    ethics: "compliance against targets",
  },
  director: {
    timeHorizon: "consequences over 2-5 years",
    factors: "6-8 factors that interact",
    stakeholders: "the executive team and key clients",
    ambiguity: "the real problem itself is unclear",
    information: "a data pack with financial figures",
    stakes: "profit and strategy",
    ethics: "conflicts of interest",
  },
  c_level: {
    timeHorizon: "consequences over 5-20 years or more",
    factors: "a whole system with feedback loops",
    stakeholders: "the board, a regulator, investors, the media and government",
    ambiguity: "an unclear problem, contested values and incomplete facts",
    information: "a case file whose facts change as new updates arrive",
    stakes: "the company's survival, licence or reputation",
    ethics: "legal and ethical grey zones under deal or political pressure",
  },
};

/** The section 7 demands for one level, as prompt lines. */
export function levelDemandLines(level: LevelKey): string {
  const d = LEVEL_DEMANDS[level];
  return [
    `- Time horizon: ${d.timeHorizon}.`,
    `- Factors: ${d.factors}.`,
    `- Stakeholders: ${d.stakeholders}.`,
    `- Ambiguity: ${d.ambiguity}.`,
    `- Information given: ${d.information}.`,
    `- What is at stake: ${d.stakes}.`,
    `- Ethics: ${d.ethics}.`,
  ].join("\n");
}

export function isLevelKey(value: unknown): value is LevelKey {
  return typeof value === "string" && (LEVEL_KEYS as readonly string[]).includes(value);
}

// Levels at which the Leadership competency category is relevant.
export function includesLeadership(level: LevelKey): boolean {
  return level === "manager" || level === "director" || level === "c_level";
}

// The level name as it should read inside a test title, in the test's language.
// These wordings need a native-speaker check (on the owner's open list).
const LEVEL_LABELS: Record<"az" | "ru", Record<LevelKey, string>> = {
  az: {
    entry: "Başlanğıc / Mütəxəssis",
    senior: "Baş mütəxəssis",
    manager: "Menecer",
    director: "Direktor / Rəhbər",
    c_level: "C-səviyyə",
  },
  ru: {
    entry: "Начальный / Специалист",
    senior: "Старший специалист",
    manager: "Менеджер",
    director: "Директор / Руководитель",
    c_level: "C-level",
  },
};

export function levelLabelFor(level: LevelKey, language: string): string {
  if (language === "az" || language === "ru") return LEVEL_LABELS[language][level];
  return LEVELS[level].label;
}
