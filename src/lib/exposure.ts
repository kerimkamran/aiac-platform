// Item exposure (Batch 44, quality standard section 10). Every candidate who
// starts a test has seen all of its items, and items leak once enough people
// have seen them. After `retire_after` starts the builder and the item
// statistics page recommend a parallel version and archiving the original.
// The limit is a Super Admin setting (app_settings key "quality").

export const DEFAULT_RETIRE_AFTER = 150;
export const MIN_RETIRE_AFTER = 20;
export const MAX_RETIRE_AFTER = 5000;

export function retireAfterOf(settings: unknown): number {
  const v = settings && typeof settings === "object" ? (settings as { retire_after?: unknown }).retire_after : undefined;
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_RETIRE_AFTER && v <= MAX_RETIRE_AFTER ? v : DEFAULT_RETIRE_AFTER;
}

/** Attempts that showed the items: every status except "invited". */
export function exposureCount(attempts: { status: string }[]): number {
  return attempts.filter((a) => a.status !== "invited").length;
}

export type ExposureState = "fresh" | "near" | "over";

/** "near" from 80% of the limit, so a replacement can be ready in time. */
export function exposureState(seen: number, limit: number): ExposureState {
  if (seen >= limit) return "over";
  if (seen >= Math.ceil(limit * 0.8)) return "near";
  return "fresh";
}
