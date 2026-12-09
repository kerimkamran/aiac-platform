-- 0039: shared case files with stages (Batch 46, quality standard section 4,
-- "unfolding stages").
-- Run after 0038. Safe to run twice. It changes no existing data.
--
--  * case_files: one shared case (title + body) that several multiple-choice
--    questions of a test follow. Staff only, like questions.
--  * questions.case_file_id: the case a question follows (null = standalone).
--  * questions.case_update: new information revealed at this question (a
--    later stage of the case). The candidate sees the case body, every
--    earlier stage's update and this question's update, in order.
--  * get_runner_cases(attempt): the case text for the candidate's open
--    attempt, through a SECURITY DEFINER function, as get_runner_questions
--    does for questions. Never returns scores or keys.

create table if not exists public.case_files (
  id uuid primary key default gen_random_uuid(),
  assessment_id uuid not null references public.assessments (id) on delete cascade,
  title text not null default '' check (char_length(title) <= 200),
  body text not null check (char_length(body) between 1 and 6000),
  created_at timestamptz not null default now()
);

create index if not exists idx_case_files_assessment on public.case_files (assessment_id);

alter table public.questions add column if not exists case_file_id uuid references public.case_files (id) on delete set null;
alter table public.questions add column if not exists case_update text;

do $$ begin
  alter table public.questions add constraint questions_case_update_length check (case_update is null or char_length(case_update) <= 2000);
exception when duplicate_object then null;
end $$;

alter table public.case_files enable row level security;

drop policy if exists "case files staff read" on public.case_files;
create policy "case files staff read" on public.case_files for select to authenticated using (public.is_staff());
drop policy if exists "case files staff write" on public.case_files;
create policy "case files staff write" on public.case_files for all to authenticated
  using (public.is_staff()) with check (public.is_staff());

revoke all on table public.case_files from anon;
grant select, insert, update, delete on public.case_files to authenticated;

-- A case's text cannot change once candidates have started the test, like its
-- questions. Only updates are guarded, so deleting a whole test (which
-- cascades to its cases) works as before.
create or replace function public.case_files_lock_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_assessment uuid := old.assessment_id;
begin
  if exists (
    select 1 from public.candidate_assessments ca
    where ca.assessment_id = v_assessment and ca.status::text <> 'invited'
  ) then
    raise exception 'Candidates have started this assessment, so its cases can no longer change.';
  end if;
  return new;
end;
$$;

drop trigger if exists case_files_lock_guard on public.case_files;
create trigger case_files_lock_guard before update on public.case_files
  for each row execute function public.case_files_lock_guard();

create or replace function public.get_runner_cases(p_candidate_assessment_id uuid)
returns table (question_id uuid, case_file_id uuid, case_title text, case_body text, case_update text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assessment_id uuid;
begin
  select ca.assessment_id into v_assessment_id
  from public.candidate_assessments ca
  join public.assessments a on a.id = ca.assessment_id
  where ca.id = p_candidate_assessment_id
    and (public.is_staff() or (ca.candidate_id = auth.uid() and ca.status::text in ('invited', 'in_progress')))
    and a.status <> 'draft';

  if v_assessment_id is null then
    raise exception 'not authorized';
  end if;

  return query
  select q.id, c.id, c.title, c.body, q.case_update
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  join public.case_files c on c.id = q.case_file_id
  where s.assessment_id = v_assessment_id;
end;
$$;

revoke all on function public.get_runner_cases(uuid) from public, anon;
grant execute on function public.get_runner_cases(uuid) to authenticated;
