import { describe, expect, it } from "vitest";
import { casesById, flatPrompt } from "@/lib/case-files";
import { validateGenerated, systemInstructions } from "@/lib/generation";
import { criticItem } from "@/lib/critic";

const mcqOptions = [
  { text: "Agree a two-week pilot with the regional team and report the figures", score: 100, rationale: "r" },
  { text: "Approve the rollout now and review the figures at quarter end meeting", score: 60, failure_type: "near_miss", rationale: "r" },
  { text: "Leave the decision to the regional head who knows the customers well", score: 20, failure_type: "abdication", rationale: "r" },
  { text: "Send a friendly note to the team thanking them for their hard work", score: 10, failure_type: "caring_sounding_trap", rationale: "r" },
];
const body = "You run the Ganja region. Sales grew 12% but churn rose to 2.5% after the promotion. ".repeat(3);

describe("shared case files", () => {
  it("links two stages to one case and builds what the candidate reads", () => {
    const data = {
      sections: [
        {
          competencyCode: "C1",
          caseFile: { title: "Ganja rollout", body },
          questions: [
            { type: "mcq", prompt: "What should you do first?", options: mcqOptions, usesCase: true },
            { type: "mcq", prompt: "What should you do now?", options: mcqOptions, usesCase: true, caseUpdate: "Finance says the promotion ends in March." },
            { type: "text", prompt: "Tell us about a time you changed plan." },
          ],
        },
      ],
    };
    const qs = validateGenerated(data, "single").assessment.sections[0].questions;
    expect(qs[0].caseFile).toBe(qs[1].caseFile);
    expect(qs[0].caseContext).toContain("Ganja rollout");
    expect(qs[0].caseContext).not.toContain("Update 1");
    expect(qs[1].caseContext).toContain("Update 1: Finance says");
    expect(qs[2].caseFile).toBeUndefined();
    // The critic and judges read the case with the question.
    expect(criticItem("q", qs[1]).prompt).toContain("Ganja rollout");
  });

  it("puts the case into the prompt when only one question links to it", () => {
    const data = {
      sections: [{ competencyCode: "C1", caseFile: { title: "T", body }, questions: [{ type: "mcq", prompt: "What now?", options: mcqOptions, usesCase: true, caseUpdate: "New fact." }] }],
    };
    const q = validateGenerated(data, "single").assessment.sections[0].questions[0];
    expect(q.caseFile).toBeUndefined();
    expect(q.prompt.startsWith("T\n\n")).toBe(true);
    expect(q.prompt).toContain("New fact.\n\nWhat now?");
  });

  it("asks for case files at Advanced and Ultimate only", () => {
    const base = { language: "en" as const, purpose: "hiring" as const, questionTotal: 9, mix: "balanced" as const, context: [] };
    expect(systemInstructions(3, { ...base, level: "entry" })).not.toContain("SHARED CASE FILES");
    expect(systemInstructions(3, { ...base, level: "director" })).toContain("SHARED CASE FILES");
  });

  it("flattens a stored linked question", () => {
    const cases = casesById([{ id: "c1", title: "T", body: "Body." }]);
    expect(flatPrompt({ prompt: "Q?", case_file_id: "c1", case_update: "U." }, cases)).toBe("T\n\nBody.\n\nU.\n\nQ?");
    expect(flatPrompt({ prompt: "Q?", case_file_id: "missing" }, cases)).toBe("Q?");
  });
});
