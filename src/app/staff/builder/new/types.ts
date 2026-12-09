import type { LevelKey } from "@/lib/levels";
import type { EngineKey } from "@/lib/ai-engine";

export type CatalogEngine = { key: EngineKey; displayName: string; enabled: boolean; configured: boolean; allowContext: boolean };
// priority: 1 high (strategic), 2 normal, 3 low (Batch 48).
export type CatalogCompetency = { id: string; code: string; name: string; category: string; description: string | null; priority?: number };

// The job title is free text (positions were removed in plan v2). It is saved
// on the assessment as vacancy_title, and the batch context is sent with it.
export type RoleContext = {
  jobDescription: string;
  notes: string;
  files: { name: string; text: string }[];
};

export const EMPTY_ROLE_CONTEXT: RoleContext = { jobDescription: "", notes: "", files: [] };

export type { JobFamily, FamilyLink } from "@/lib/job-families";

export type OneOff = { name: string; text: string };

// Owner decision 7: at most 12 competencies per test (generateDraft checks the
// same limit on the server).
export const MAX_COMPETENCIES = 12;

export type Job = {
  status: "queued" | "running" | "done" | "failed";
  attempt: number;
  // When the current attempt started (ms since epoch), for the elapsed timer.
  startedAt?: number;
  // true when this draft was created without AI (empty draft mode).
  empty: boolean;
  assessmentId?: string;
  error?: string;
  warnings: string[];
  emptyDraftAllowed: boolean;
};

// One draft per level. The key is the level itself.
export type Combo = { key: string; level: LevelKey; included: boolean };
