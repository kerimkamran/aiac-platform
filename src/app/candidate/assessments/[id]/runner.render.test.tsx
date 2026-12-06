import { describe, expect, it, vi } from "vitest";

// The server action file reaches server-only code; the screen only needs the name.
vi.mock("./actions", () => ({ getExamDeadline: async () => null }));
import { renderToString } from "react-dom/server";
import { AssessmentRunner } from "./runner";
import { en } from "@/i18n/en";
import { az } from "@/i18n/az";
import { ru } from "@/i18n/ru";
import type { Lang } from "@/i18n";

// A first-paint smoke test of the exam screen in every language: it must render
// without throwing and show the screen's own words in the chosen language.
const sections = [
  {
    id: "s1",
    title: "Section",
    questions: [
      { id: "q1", type: "mcq", prompt: "Prompt?", options: [{ key: "A", text: "One" }, { key: "B", text: "Two" }] },
      { id: "q2", type: "text", prompt: "Describe it", options: [] },
    ],
  },
];

describe("exam screen", () => {
  const cases: [Lang, typeof en.candidate.exam, string][] = [
    ["en", en.candidate.exam, "Save & exit"],
    ["az", az.candidate.exam, "Yadda saxla və çıx"],
    ["ru", ru.candidate.exam, "Сохранить и выйти"],
  ];
  for (const [lang, text, saveExit] of cases) {
    it(`renders in ${lang}`, () => {
      const html = renderToString(
        <AssessmentRunner
          caId="11111111-2222-3333-4444-555555555555"
          title="Test"
          description=""
          deadlineMs={Date.now() + 600_000}
          totalQuestions={2}
          sections={sections}
          submitAction={async () => undefined}
          lang={lang}
          text={text}
        />
      );
      expect(html).toContain(saveExit.replace("&", "&amp;"));
      expect(html).toContain(text.allQuestions);
      expect(html).toContain(text.next);
    });
  }

  it("shows a camera warning passed in by the camera wrapper", () => {
    const html = renderToString(
      <AssessmentRunner
        caId="11111111-2222-3333-4444-555555555555"
        title="Test"
        description=""
        deadlineMs={Date.now() + 600_000}
        totalQuestions={2}
        sections={sections}
        submitAction={async () => undefined}
        integrityBanner={<div role="alert">{en.candidate.gate.cameraOff}</div>}
        lang="en"
        text={en.candidate.exam}
      />
    );
    expect(html).toContain("Your camera is off. This is recorded for the reviewer.");
  });

  // Batch 38: the newer formats draw their own controls and instructions.
  const opts = [{ key: "A", text: "One" }, { key: "B", text: "Two" }, { key: "C", text: "Three" }];
  const formatCases: [string, "rate_all" | "best_worst", (t: typeof en.candidate.exam) => string[]][] = [
    ["rates every option", "rate_all", (t) => [t.formatRateAll, t.rating1, t.rating4, 'name="rate_q1_C"']],
    ["picks the most and least effective", "best_worst", (t) => [t.formatBestWorst, t.mostEffective, t.leastEffective, 'name="worst_q1"']],
  ];
  for (const [label, format, expected] of formatCases) {
    it(label, () => {
      for (const text of [en.candidate.exam, az.candidate.exam, ru.candidate.exam]) {
        const html = renderToString(
          <AssessmentRunner
            caId="11111111-2222-3333-4444-555555555555"
            title="Test"
            description=""
            deadlineMs={Date.now() + 600_000}
            totalQuestions={1}
            sections={[{ id: "s1", title: "Section", questions: [{ id: "q1", type: "mcq", prompt: "Prompt?", options: opts, format }] }]}
            submitAction={async () => undefined}
            lang="en"
            text={text}
          />
        );
        for (const e of expected(text)) expect(html).toContain(e);
      }
    });
  }
});
