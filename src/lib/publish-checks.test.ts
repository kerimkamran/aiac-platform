import { describe, expect, it } from "vitest";
import { publishChecks, sectionMinimumProblems } from "./publish-checks";
import { groupByJobFamily } from "./job-families";

const q = (n: number) => Array.from({ length: n }, () => ({ question_type: "text", options: null }));

describe("per-competency minimum", () => {
  it("blocks publishing and names the section with fewer than 3 questions", () => {
    const checks = publishChecks({
      sections: [
        { title: "Teamwork", competency_id: "c1", target_score: 60, questions: q(3) },
        { title: "Planning", competency_id: "c2", target_score: 60, questions: q(2) },
      ],
    });
    const rule = checks.find((c) => c.label.includes("Planning"));
    expect(rule).toMatchObject({ ok: false, blocking: true });
    expect(rule!.label).not.toContain("Teamwork");
  });

  it("passes when every competency section has 3 or more", () => {
    const checks = publishChecks({ sections: [{ title: "Teamwork", competency_id: "c1", target_score: 60, questions: q(3) }] });
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("does not hold a section without a competency to the minimum", () => {
    expect(sectionMinimumProblems([{ title: "Intro", competency_id: null, questionCount: 1 }])).toEqual([]);
  });

  it("server messages name each short section", () => {
    const problems = sectionMinimumProblems([
      { title: "Planning", competency_id: "c2", questionCount: 0 },
      { title: "Teamwork", competency_id: "c1", questionCount: 4 },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"Planning" has 0 questions');
  });
});

describe("job family grouping", () => {
  const comps = [
    { id: "1", name: "Radio planning", description: null },
    { id: "2", name: "Billing operations", description: "Invoices" },
    { id: "3", name: "Core network", description: null },
  ];

  it("lists alphabetically when no mapping exists", () => {
    const groups = groupByJobFamily(comps, [{ id: "f1", name: "Network", sortOrder: 0 }], []);
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map((c) => c.name)).toEqual(["Billing operations", "Core network", "Radio planning"]);
  });

  it("groups by family, repeats a competency in each of its families and puts the rest under Other", () => {
    const groups = groupByJobFamily(
      comps,
      [
        { id: "f2", name: "Operations", sortOrder: 2 },
        { id: "f1", name: "Network", sortOrder: 1 },
      ],
      [
        { competencyId: "1", familyId: "f1" },
        { competencyId: "3", familyId: "f1" },
        { competencyId: "3", familyId: "f2" },
      ]
    );
    expect(groups.map((g) => [g.label, g.items.map((c) => c.id)])).toEqual([
      ["Network", ["3", "1"]],
      ["Operations", ["3"]],
      ["Other", ["2"]],
    ]);
  });

  it("filters by search text in the name or description", () => {
    const groups = groupByJobFamily(comps, [], [], "invoice");
    expect(groups[0].items.map((c) => c.id)).toEqual(["2"]);
  });

  it("ignores links to families that are switched off", () => {
    const groups = groupByJobFamily(comps, [], [{ competencyId: "1", familyId: "gone" }]);
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("");
  });
});
