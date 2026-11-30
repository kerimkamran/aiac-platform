// Grouping of Functional competencies by job family for the new-test wizard
// (UAT U8). Families and the mapping are entered by HR in Settings; nothing is
// assumed here. A competency in several families appears under each one, and
// mapped families with no visible competencies are left out.

export type JobFamily = { id: string; name: string; sortOrder: number };
export type FamilyLink = { competencyId: string; familyId: string };
export type FamilyGroup<T> = { key: string; label: string; items: T[] };

export const OTHER_GROUP_KEY = "other";
export const OTHER_GROUP_LABEL = "Other";

type Searchable = { id: string; name: string; code?: string; description?: string | null };

export function matchesSearch(c: Searchable, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [c.name, c.code ?? "", c.description ?? ""].some((s) => s.toLowerCase().includes(q));
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

// Returns the groups to show. With no mappings at all, one plain alphabetical
// group (key "all", no heading needed). With mappings, one group per family
// (in sort order, then name) and an "Other" group for unmapped competencies.
export function groupByJobFamily<T extends Searchable>(
  competencies: T[],
  families: JobFamily[],
  links: FamilyLink[],
  query = ""
): FamilyGroup<T>[] {
  const visible = competencies.filter((c) => matchesSearch(c, query)).sort(byName);
  const familyIds = new Set(families.map((f) => f.id));
  const usable = links.filter((l) => familyIds.has(l.familyId));
  if (usable.length === 0) return visible.length > 0 ? [{ key: "all", label: "", items: visible }] : [];

  const orderedFamilies = [...families].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const groups: FamilyGroup<T>[] = [];
  for (const f of orderedFamilies) {
    const ids = new Set(usable.filter((l) => l.familyId === f.id).map((l) => l.competencyId));
    const items = visible.filter((c) => ids.has(c.id));
    if (items.length > 0) groups.push({ key: f.id, label: f.name, items });
  }
  const mapped = new Set(usable.map((l) => l.competencyId));
  const other = visible.filter((c) => !mapped.has(c.id));
  if (other.length > 0) groups.push({ key: OTHER_GROUP_KEY, label: OTHER_GROUP_LABEL, items: other });
  return groups;
}
