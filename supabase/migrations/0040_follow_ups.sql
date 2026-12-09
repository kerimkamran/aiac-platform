-- 0040: follow-up questions on the candidate's own answer (Batch 47,
-- quality standard section 7, "open stage with follow-up").
-- Run after 0039. Safe to run twice. It changes no existing data.
--
--  * assessments.follow_ups: when true, an open answer of 30 words or more
--    gets one AI follow-up question built on what the candidate wrote.
--  * follow_ups: one row per attempt and question: the follow-up question,
--    the first answer it was built on, and the answer to it (saved at
--    submit). Written only by the server (service role) after it checks the
--    attempt belongs to the caller and is open. The candidate reads their
--    own rows; staff read all.

alter table public.assessments add column if not exists follow_ups boolean not null default false;

create table if not exists public.follow_ups (
  id uuid primary key default gen_random_uuid(),
  candidate_assessment_id uuid not null references public.candidate_assessments (id) on delete cascade,
  question_id uuid not null references public.questions (id) on delete cascade,
  prompt text not null check (char_length(prompt) between 5 and 600),
  first_answer text not null default '' check (char_length(first_answer) <= 20000),
  answer text not null default '' check (char_length(answer) <= 20000),
  engine text,
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  unique (candidate_assessment_id, question_id)
);

alter table public.follow_ups enable row level security;

drop policy if exists "follow ups own or staff read" on public.follow_ups;
create policy "follow ups own or staff read" on public.follow_ups for select to authenticated
  using (
    public.is_staff()
    or exists (select 1 from public.candidate_assessments ca where ca.id = candidate_assessment_id and ca.candidate_id = auth.uid())
  );

revoke all on table public.follow_ups from anon;
revoke insert, update, delete on table public.follow_ups from authenticated;
grant select on public.follow_ups to authenticated;
