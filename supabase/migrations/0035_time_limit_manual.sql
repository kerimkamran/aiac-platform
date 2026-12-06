-- 0035: time limit from the content (Batch 40).
-- Run AFTER 0034. Safe to run twice.
--
--  * assessments.time_limit_manual (boolean): true when a person set the time
--    limit by hand. The app suggests a time from the content (reading at
--    about 200 words a minute plus thinking time per answer format,
--    src/lib/time-estimate.ts) and keeps the time limit of a draft in step
--    with that suggestion while questions are added, edited, replaced or
--    removed, but only while this flag is false. A limit a person typed is
--    never overwritten.
--  * Every assessment that exists before this file keeps its time limit:
--    they are all marked as set by hand (published tests, archived tests and
--    older drafts alike, because nothing records who set their limit). The
--    reviewer still sees the suggestion and can take it with one click.
--  * New rows default to false (follow the content). The app sets true when
--    a person types a limit other than the suggestion.
--  * No new policy: the column sits on assessments under the existing
--    policies. It says nothing about the answer key.

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'assessments' and column_name = 'time_limit_manual'
  ) then
    alter table public.assessments add column time_limit_manual boolean;
    -- Existing tests keep their limit.
    update public.assessments set time_limit_manual = true;
    alter table public.assessments alter column time_limit_manual set default false;
    alter table public.assessments alter column time_limit_manual set not null;
  end if;
end $$;

comment on column public.assessments.time_limit_manual is
  'True when a person set the time limit by hand; false while it follows the suggested time from the content (Batch 40).';
