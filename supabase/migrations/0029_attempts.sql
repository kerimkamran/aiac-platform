-- Batch 34 (UAT U7): sending the same test again.
--
-- Until now there was one candidate_assessments row per (test, person), so
-- sending a test again hit the unique rule and nothing happened. Owner
-- decision (30 Nov 2026):
--   * an attempt that is not finished (invited / in_progress) is re-sent:
--     same row, new notice and email, new deadline if one was given;
--   * a finished attempt (submitted / scored / reviewed) stays as it is, and
--     staff may open a NEW attempt for the same test. The old result stays in
--     history.
--
-- Data model:
--   * attempt_no (1, 2, 3...) per (test, person);
--   * unique (assessment_id, candidate_id, attempt_no);
--   * at most ONE open attempt per (test, person) (partial unique index);
--   * attempt 2+ is created only by public.start_new_attempt (staff only,
--     only when every earlier attempt is finished, written to the audit log).
--
-- Everything else (start_attempt, begin_submit, save_attempt_draft,
-- log_integrity_event, get_runner_questions,
-- submit_mcq_answer, the RLS policies on responses / scores / recordings /
-- integrity events, the reminder and close-expired crons, the result gate)
-- already works on a single attempt id (candidate_assessments.id) and never
-- looks a row up by (test, person), so it stays correct with several rows per
-- pair. The two places that do look across a pair are the assessment lock
-- (any attempt not 'invited' locks the questions: still right) and the
-- candidate "assessments read" policy (any assigned attempt: still right).
--
-- Idempotent: safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Column
-- ---------------------------------------------------------------------------
alter table public.candidate_assessments
  add column if not exists attempt_no integer not null default 1;

do $$ begin
  alter table public.candidate_assessments
    add constraint candidate_assessments_attempt_no_positive check (attempt_no >= 1);
exception when duplicate_object then null;
end $$;

-- If the old unique rule was never added (0019 skipped it when duplicates
-- existed), number the duplicates 1, 2, 3... by invitation date so the new
-- rule below can be added.
with numbered as (
  select id, row_number() over (partition by assessment_id, candidate_id order by invited_at, id) as n
  from public.candidate_assessments
)
update public.candidate_assessments ca
   set attempt_no = numbered.n
  from numbered
 where numbered.id = ca.id
   and ca.attempt_no is distinct from numbered.n
   and exists (
     select 1 from public.candidate_assessments d
     where d.assessment_id = ca.assessment_id and d.candidate_id = ca.candidate_id and d.id <> ca.id
   );

-- ---------------------------------------------------------------------------
-- 2. Unique rules
-- ---------------------------------------------------------------------------
-- The old rule (one row per pair) may be absent; drop it only if it is there.
alter table public.candidate_assessments drop constraint if exists candidate_assessments_unique_pair;

do $$ begin
  alter table public.candidate_assessments
    add constraint candidate_assessments_unique_attempt unique (assessment_id, candidate_id, attempt_no);
exception
  when duplicate_object then null;
  when duplicate_table then null;
end $$;

-- At most one open attempt per (test, person).
do $$ begin
  create unique index if not exists candidate_assessments_one_open_attempt
    on public.candidate_assessments (assessment_id, candidate_id)
    where status in ('invited', 'in_progress');
exception when unique_violation then
  raise notice 'Some (test, person) pairs have more than one open attempt; the one-open-attempt rule was not added. Close the extra attempts and run this file again.';
end $$;

-- ---------------------------------------------------------------------------
-- 3. Only the server function may number attempts
-- ---------------------------------------------------------------------------
-- Direct API writes (role 'authenticated' / 'anon') can only create attempt 1
-- and can never renumber an attempt. SECURITY DEFINER functions run as their
-- owner and the service role runs as 'service_role'; neither is checked.
create or replace function public.guard_ca_attempt_no()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if coalesce(new.attempt_no, 1) <> 1 then
      raise exception 'A new attempt can only be opened with start_new_attempt' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.attempt_no is distinct from old.attempt_no then
    raise exception 'The attempt number cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists ca_guard_attempt_no on public.candidate_assessments;
create trigger ca_guard_attempt_no
  before insert or update on public.candidate_assessments
  for each row execute function public.guard_ca_attempt_no();

-- ---------------------------------------------------------------------------
-- 4. Opening a new attempt
-- ---------------------------------------------------------------------------
-- Staff only, and never for the caller's own attempts. Refused while any
-- attempt for the pair is still open, or when there is no earlier attempt
-- (the first one is an ordinary assignment).
-- Writes the audit log in the same transaction: no record, no attempt.
create or replace function public.start_new_attempt(
  p_assessment_id uuid,
  p_candidate_id uuid,
  p_due_at timestamptz default null
)
returns table (new_id uuid, new_attempt_no integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_latest public.candidate_assessments%rowtype;
  v_new_id uuid;
  v_new_no integer;
begin
  if not public.is_staff() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  -- Staff cannot open a new attempt at a test for themselves.
  if p_candidate_id = auth.uid() then
    raise exception 'You cannot open a new attempt for yourself.' using errcode = '42501';
  end if;
  if p_due_at is not null and p_due_at < now() then
    raise exception 'The deadline must be in the future.';
  end if;
  if not exists (select 1 from public.assessments a where a.id = p_assessment_id and a.status::text = 'published') then
    raise exception 'Only a published test can be sent.';
  end if;

  -- Lock every attempt of the pair so two clicks cannot both pass the checks.
  perform 1 from public.candidate_assessments ca
   where ca.assessment_id = p_assessment_id and ca.candidate_id = p_candidate_id
   for update;

  select * into v_latest from public.candidate_assessments ca
   where ca.assessment_id = p_assessment_id and ca.candidate_id = p_candidate_id
   order by ca.attempt_no desc, ca.invited_at desc
   limit 1;

  if not found then
    raise exception 'This person has no earlier attempt at this test. Send it as a normal invitation.';
  end if;
  if exists (
    select 1 from public.candidate_assessments ca
    where ca.assessment_id = p_assessment_id and ca.candidate_id = p_candidate_id
      and ca.status::text in ('invited', 'in_progress')
  ) then
    raise exception 'This person still has an open attempt at this test. Send that one again instead.';
  end if;

  select coalesce(max(ca.attempt_no), 0) + 1 into v_new_no
    from public.candidate_assessments ca
   where ca.assessment_id = p_assessment_id and ca.candidate_id = p_candidate_id;

  insert into public.candidate_assessments (assessment_id, candidate_id, status, due_at, attempt_no)
  values (p_assessment_id, p_candidate_id, 'invited', p_due_at, v_new_no)
  returning candidate_assessments.id into v_new_id;

  insert into public.admin_audit_log (actor_id, module, action, target_type, target_id, target_user_id, details)
  values (
    auth.uid(), 'assessments', 'new_attempt', 'candidate_assessment', v_new_id::text, p_candidate_id,
    jsonb_build_object(
      'assessment_id', p_assessment_id,
      'candidate_id', p_candidate_id,
      'attempt_no', v_new_no,
      'previous_attempt_id', v_latest.id,
      'previous_status', v_latest.status::text,
      'due_at', p_due_at
    )
  );

  return query select v_new_id, v_new_no;
end;
$$;

revoke all on function public.start_new_attempt(uuid, uuid, timestamptz) from public, anon;
grant execute on function public.start_new_attempt(uuid, uuid, timestamptz) to authenticated;
