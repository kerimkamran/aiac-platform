-- 0034: critic guessability check (Batch 39).
-- Run AFTER 0033. Safe to run twice.
--
--  * questions.quality (jsonb, nullable): staff-only quality data about a
--    question. Batch 39 stores the critic result there:
--      {"critic": {"status": "passed" | "guessed" | "unchecked" | "edited",
--                  "cue": text, "engine": text, "rewritten": bool,
--                  "note": text, "checked_at": timestamptz text}}
--    (src/lib/critic.ts). Null means the question was never checked (hand
--    written, or generated before Batch 39).
--  * Candidates never see it:
--      - questions rows are readable by staff only ("questions read" is
--        restated below exactly as 0012 made it; no anon policy exists, so
--        anon reads nothing);
--      - get_runner_questions() (0033) returns named columns only and
--        rebuilds options as {key, text}; quality is not among them, so the
--        function is unchanged.
--  * Writes go through the existing staff-only "questions write" policy and
--    the questions_lock_guard trigger (0015), so a question candidates have
--    started cannot change its quality either.
--  * publish_assessment() is unchanged: a "guessed" flag does not block
--    publishing; the app asks the reviewer to confirm instead.

alter table public.questions
  add column if not exists quality jsonb;

comment on column public.questions.quality is
  'Staff-only quality data (Batch 39 critic guessability check). Never returned to candidates.';

-- Staff-only read, restated (0012). Candidates read their questions only
-- through get_runner_questions().
drop policy if exists "questions read" on public.questions;
create policy "questions read" on public.questions for select to authenticated
  using (public.is_staff());

-- Make sure the table stays closed to anon even if a grant was added by hand.
revoke all on table public.questions from anon;
