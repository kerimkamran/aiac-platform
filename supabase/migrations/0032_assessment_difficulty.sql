-- 0032: the difficulty dial (Batch 37, quality standard section 7).
-- Run AFTER 0031. Safe to run twice.
--
--  * assessments.difficulty records the setting a draft was generated with:
--    'standard', 'advanced' or 'ultimate'. Null (every existing row) means
--    "derived from the level": Standard for entry, Advanced for senior,
--    manager and director, Ultimate for c_level (src/lib/difficulty.ts).
--  * Staff-only metadata. It does not reveal the answer key, and
--    get_runner_questions() (0031) is unchanged, so nothing new reaches a
--    candidate. Existing RLS on assessments already covers the new column.

alter table public.assessments
  add column if not exists difficulty text;

alter table public.assessments
  drop constraint if exists assessments_difficulty_check;

alter table public.assessments
  add constraint assessments_difficulty_check
  check (difficulty is null or difficulty in ('standard', 'advanced', 'ultimate'));

comment on column public.assessments.difficulty is
  'Generation difficulty: standard, advanced or ultimate. Null = derived from target_level.';
