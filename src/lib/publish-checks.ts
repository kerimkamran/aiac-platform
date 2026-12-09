// The publish checklist shown on the draft and preview pages. Blocking items
// disable Publish; warnings do not. publish_assessment() in the database
// enforces the MCQ rules again, and publishAssessment() checks the
// per-competency minimum (sectionMinimumProblems) before calling it.

import { answerKeyProblem } from "@/lib/answer-key";
import { formatKeyProblem, responseFormatOf } from "@/lib/response-format";
import { criticResultOf, flaggedCount } from "@/lib/critic";
import { disputedCount, judgeResultOf } from "@/lib/judges";
import type { KeyCheckSummary } from "@/lib/key-check";

export type PublishCheck = { label: string; ok: boolean; blocking: boolean };

export type CheckQuestion = {
  question_type: string;
  options: { correct?: boolean; text: string; score?: number }[] | null;
  // Batch 38: missing or null = 'single'.
  response_format?: string | null;
  // Batch 39: the critic result (questions.quality), staff only.
  quality?: unknown;
};
export type CheckSection = {
  target_score: number | null;
  questions: CheckQuestion[];
  // Used by the per-competency minimum. A section with no competency (a
  // hand-made section) is not held to it.
  title?: string;
  competency_id?: string | null;
};

// Quality standard: each competency is measured by at least three items.
export const MIN_QUESTIONS_PER_COMPETENCY_SECTION = 3;

// One message per competency section that has too few questions, naming it.
export function sectionMinimumProblems(sections: { title: string; competency_id: string | null; questionCount: number }[]): string[] {
  return sections
    .filter((s) => s.competency_id && s.questionCount < MIN_QUESTIONS_PER_COMPETENCY_SECTION)
    .map(
      (s) =>
        `"${s.title}" has ${s.questionCount} question${s.questionCount === 1 ? "" : "s"}; each competency needs at least ${MIN_QUESTIONS_PER_COMPETENCY_SECTION}.`
    );
}

export function publishChecks(input: {
  sections: CheckSection[];
  // The expert key check (Batch 42). `required` is the Super Admin setting.
  keyCheck?: { summary: KeyCheckSummary; required: boolean };
}): PublishCheck[] {
  const { sections, keyCheck } = input;
  const questions = sections.flatMap((s) => s.questions);
  const questionCount = questions.length;
  const badMcq = questions.filter((q) => {
    if (q.question_type !== "mcq") return false;
    // Same rule as publish_assessment() (0031): graded keys with exactly one
    // best answer worth 100; legacy rows with one correct option still pass.
    return answerKeyProblem(q.options) !== null;
  }).length;
  // Rate-every-option and best-and-worst items (0033): four or more options,
  // a score on each; best and worst has one uniquely lowest score; rate every
  // option has a stretched key (one option keyed 4, one keyed 1).
  const badFormat = questions.filter(
    (q) => q.question_type === "mcq" && formatKeyProblem(responseFormatOf(q.response_format), q.options) !== null
  ).length;
  const thin = sections.filter((s) => s.competency_id && s.questions.length < MIN_QUESTIONS_PER_COMPETENCY_SECTION);
  // Critic flags (Batch 39): a warning, never a block. The publish dialog
  // asks the reviewer to confirm when any remain.
  const flagged = flaggedCount(questions);
  const criticRan = questions.some((q) => criticResultOf(q.quality) !== null);
  const disputed = disputedCount(questions);
  const judgesRan = questions.some((q) => judgeResultOf(q.quality) !== null);

  return [
    {
      label: `${questionCount} question${questionCount === 1 ? "" : "s"} in ${sections.length} section${sections.length === 1 ? "" : "s"}`,
      ok: questionCount > 0,
      blocking: true,
    },
    {
      label: "Every multiple-choice question has at least two options, scores from 0 to 100 and exactly one best answer worth 100",
      ok: badMcq === 0,
      blocking: true,
    },
    ...(questions.some((q) => q.question_type === "mcq" && responseFormatOf(q.response_format) !== "single")
      ? [
          {
            label:
              "Every rate-every-option and best-and-worst question has at least 4 scored options; each best-and-worst question has one option scored lower than all the others; each rate-every-option question has one option scored 75 or more and one scored 24 or less",
            ok: badFormat === 0,
            blocking: true,
          },
        ]
      : []),
    {
      label:
        thin.length === 0
          ? `Every competency section has at least ${MIN_QUESTIONS_PER_COMPETENCY_SECTION} questions`
          : `Needs at least ${MIN_QUESTIONS_PER_COMPETENCY_SECTION} questions: ${thin.map((s) => `${s.title ?? "Untitled section"} (${s.questions.length})`).join(", ")}`,
      ok: thin.length === 0,
      blocking: true,
    },
    ...(criticRan
      ? [
          {
            label:
              flagged === 0
                ? 'No question is marked "AI guessed this"'
                : `${flagged} question${flagged === 1 ? " is" : "s are"} still marked "AI guessed this": the AI critic found the intended answer without the answer key`,
            ok: flagged === 0,
            blocking: false,
          },
        ]
      : []),
    ...(judgesRan
      ? [
          {
            label:
              disputed === 0
                ? "The AI judge panel agrees with the key on every question it judged"
                : `${disputed} question${disputed === 1 ? " is" : "s are"} marked "Judges disagree": most AI judges chose a different best answer than the key`,
            ok: disputed === 0,
            blocking: false,
          },
        ]
      : []),
    ...(keyCheck && keyCheck.summary.total > 0
      ? [
          {
            label:
              keyCheck.summary.accepted === keyCheck.summary.total
                ? "Experts accepted the key of every multiple-choice question"
                : `Expert key check: ${keyCheck.summary.accepted} of ${keyCheck.summary.total} keys accepted${keyCheck.summary.rejected > 0 ? `, ${keyCheck.summary.rejected} not accepted` : ""}${keyCheck.required ? " (required before publishing)" : ""}`,
            ok: keyCheck.summary.accepted === keyCheck.summary.total,
            blocking: keyCheck.required,
          },
        ]
      : []),
    {
      label: "Every section has at least one question",
      ok: sections.every((s) => s.questions.length > 0),
      blocking: false,
    },
    {
      label: "Every section has a target score",
      ok: sections.every((s) => s.target_score != null),
      blocking: false,
    },
  ];
}
