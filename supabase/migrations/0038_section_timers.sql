-- 0038: a timer per section (Batch 45, quality standard section 4,
-- "calibrated time pressure").
-- Run after 0037. Safe to run twice. It changes no existing data.
--
--  * assessment_sections.time_limit_minutes (nullable): minutes a candidate
--    has in this section once they first open it. Null = no section limit;
--    the test's overall limit still applies.
--  * candidate_assessments.section_started_at (jsonb): when the candidate
--    first opened each timed section, {section_id: timestamptz}. Written
--    only by start_section(), with the server's clock, so reloading the page
--    or clearing the browser cannot restart a section's time.
--  * get_runner_section_timers(attempt): each timed section's limit and
--    start, for the candidate's open attempt (or staff).
--  * The exam screen locks a section when its time is over. The overall
--    deadline stays enforced on the server as before.

alter table public.assessment_sections
  add column if not exists time_limit_minutes int;

do $$ begin
  alter table public.assessment_sections
    add constraint assessment_sections_time_limit_range check (time_limit_minutes is null or (time_limit_minutes between 1 and 240));
exception when duplicate_object then null;
end $$;

alter table public.candidate_assessments
  add column if not exists section_started_at jsonb not null default '{}'::jsonb;

create or replace function public.start_section(p_candidate_assessment_id uuid, p_section_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_started jsonb;
  v_at timestamptz;
begin
  select ca.section_started_at into v_started
  from public.candidate_assessments ca
  join public.assessment_sections s on s.assessment_id = ca.assessment_id and s.id = p_section_id
  where ca.id = p_candidate_assessment_id
    and ca.candidate_id = auth.uid()
    and ca.status::text = 'in_progress'
  for update of ca;

  if not found then
    raise exception 'not authorized';
  end if;

  if v_started ? p_section_id::text then
    return (v_started ->> p_section_id::text)::timestamptz;
  end if;

  v_at := now();
  update public.candidate_assessments
     set section_started_at = coalesce(section_started_at, '{}'::jsonb) || jsonb_build_object(p_section_id::text, v_at)
   where id = p_candidate_assessment_id;
  return v_at;
end;
$$;

revoke all on function public.start_section(uuid, uuid) from public, anon;
grant execute on function public.start_section(uuid, uuid) to authenticated;

create or replace function public.get_runner_section_timers(p_candidate_assessment_id uuid)
returns table (section_id uuid, time_limit_minutes int, started_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assessment_id uuid;
  v_started jsonb;
begin
  select ca.assessment_id, ca.section_started_at into v_assessment_id, v_started
  from public.candidate_assessments ca
  where ca.id = p_candidate_assessment_id
    and (public.is_staff() or (ca.candidate_id = auth.uid() and ca.status::text in ('invited', 'in_progress')));

  if v_assessment_id is null then
    raise exception 'not authorized';
  end if;

  return query
  select s.id, s.time_limit_minutes, (v_started ->> s.id::text)::timestamptz
  from public.assessment_sections s
  where s.assessment_id = v_assessment_id and s.time_limit_minutes is not null;
end;
$$;

revoke all on function public.get_runner_section_timers(uuid) from public, anon;
grant execute on function public.get_runner_section_timers(uuid) to authenticated;
