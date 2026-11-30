-- 0028: score changes are locked, kept and audited (Batch 32, UAT U4).
-- Run after 0027. Safe to run twice. It changes no existing data.
--
--   1. response_score_changes: one row per change of an answer's score, so
--      earlier changes are no longer overwritten. Staff read it; rows are
--      added only by the server (service role) in reviewAnswer(), after the
--      audit log entry has been written.
--   2. candidate_assessments: overall_score, feedback_released_at, and a move
--      to status 'scored' can be written directly through the API only by an
--      admin role (hr_admin, org_admin, system_admin). Recruiters and hiring
--      managers keep the one direct write they use: recording a decision
--      (status -> 'reviewed' from submitted/scored/reviewed). The service
--      role (server scoring) and SECURITY DEFINER functions (start/submit,
--      which run as their owner) are not affected.
--   3. Candidates no longer read candidate_responses directly. The rows
--      carry ai_rationale, ai_score and reviewer_note, and old multiple-choice
--      rationales name the correct option. The candidate's PDF reads only
--      what it prints through my_result_responses(), once the result has
--      been reviewed and released.

-- ---------------------------------------------------------------------------
-- 1. Score change history
-- ---------------------------------------------------------------------------

create table if not exists public.response_score_changes (
  id uuid primary key default gen_random_uuid(),
  response_id uuid not null references public.candidate_responses (id) on delete cascade,
  candidate_assessment_id uuid not null references public.candidate_assessments (id) on delete cascade,
  changed_by uuid references public.profiles (id),
  from_score numeric,
  to_score numeric not null,
  note text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_score_changes_response on public.response_score_changes (response_id, created_at);
create index if not exists idx_score_changes_attempt on public.response_score_changes (candidate_assessment_id, created_at);

alter table public.response_score_changes enable row level security;

drop policy if exists "score changes staff read" on public.response_score_changes;
create policy "score changes staff read" on public.response_score_changes for select to authenticated
  using (public.is_staff());
-- No insert/update/delete policy: history is written by the server only and
-- never edited.
revoke insert, update, delete on public.response_score_changes from anon, authenticated;
grant select on public.response_score_changes to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Result columns on candidate_assessments
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER on purpose: current_user is then the caller's database
-- role. Direct API writes run as 'authenticated'; the service role runs as
-- 'service_role'; a SECURITY DEFINER function (start_attempt, begin_submit,
-- log_integrity_event, ...) runs as its owner. Only 'authenticated' and
-- 'anon' are checked.
create or replace function public.guard_ca_result_columns()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if public.is_admin_role() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.overall_score is not null
       or new.feedback_released_at is not null
       or new.status::text in ('scored', 'reviewed') then
      raise exception 'Only an admin can set a result' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.overall_score is distinct from old.overall_score then
    raise exception 'Only an admin can change the overall score' using errcode = '42501';
  end if;
  if new.feedback_released_at is distinct from old.feedback_released_at then
    raise exception 'Only an admin can release feedback' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    if new.status::text = 'scored' then
      raise exception 'Only the server can mark an attempt as scored' using errcode = '42501';
    end if;
    -- Recording a decision (submitReview) moves a finished attempt to
    -- 'reviewed'; any staff member may do that.
    if new.status::text = 'reviewed'
       and not (public.is_staff() and old.status::text in ('submitted', 'scored', 'reviewed')) then
      raise exception 'This attempt cannot be marked as reviewed' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists ca_guard_result_columns on public.candidate_assessments;
create trigger ca_guard_result_columns
  before insert or update on public.candidate_assessments
  for each row execute function public.guard_ca_result_columns();

-- ---------------------------------------------------------------------------
-- 3. Candidates read their answers only through a function
-- ---------------------------------------------------------------------------

drop policy if exists "responses: own or staff read" on public.candidate_responses;
drop policy if exists "responses: staff read" on public.candidate_responses;
create policy "responses: staff read" on public.candidate_responses for select to authenticated
  using (public.is_staff());

-- What the candidate copy of the PDF prints: the answer and its final score.
-- No rationale, no AI score, no reviewer note. Only for the caller's own
-- attempt, and only once it is reviewed and the feedback is released (the
-- same gate as the result page and the PDF route).
create or replace function public.my_result_responses(p_candidate_assessment_id uuid)
returns table (question_id uuid, response_text text, selected_option text, score numeric)
language sql
stable
security definer
set search_path = public
as $$
  select r.question_id, r.response_text, r.selected_option, r.score
  from public.candidate_responses r
  join public.candidate_assessments ca on ca.id = r.candidate_assessment_id
  where r.candidate_assessment_id = p_candidate_assessment_id
    and ca.candidate_id = auth.uid()
    and ca.status::text = 'reviewed'
    and ca.feedback_released_at is not null
  order by r.created_at, r.id;
$$;

revoke all on function public.my_result_responses(uuid) from public, anon;
grant execute on function public.my_result_responses(uuid) to authenticated;
