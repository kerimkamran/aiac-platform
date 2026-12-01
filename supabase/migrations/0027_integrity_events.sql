-- Live integrity flags (Batch 31: UAT U2 camera turned off, U3 left the test
-- screen). Safe to run twice. Run after 0026.
--
--   * integrity_events: one row per thing the reviewer may want to look at
--     (screen left, window switched, camera lost/covered/restored, full
--     screen closed, paste into an answer), with the time, how long it lasted
--     and which question was open. Flags are for human review only: nothing
--     here changes a score.
--   * Candidates never write the table directly. They call
--     log_integrity_event(), which checks the attempt is theirs and still in
--     progress (same shape as save_attempt_draft in 0021), validates the
--     input, caps the number of rows per attempt, and keeps
--     candidate_assessments.tab_switch_count in step on the server, so the
--     count no longer comes from the submit form.
--   * Staff read through RLS (is_staff()), and through integrity_event_counts
--     for per-attempt totals.

create table if not exists public.integrity_events (
  id uuid primary key default gen_random_uuid(),
  candidate_assessment_id uuid not null references public.candidate_assessments (id) on delete cascade,
  kind text not null check (kind in (
    'screen_left', 'window_blur', 'camera_lost', 'camera_covered', 'camera_restored', 'fullscreen_exit', 'paste'
  )),
  occurred_at timestamptz not null default now(),
  duration_ms integer,
  question_index integer,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_integrity_events_attempt
  on public.integrity_events (candidate_assessment_id, occurred_at);

alter table public.integrity_events enable row level security;

drop policy if exists "integrity events staff read" on public.integrity_events;
create policy "integrity events staff read" on public.integrity_events for select to authenticated
  using (public.is_staff());
-- No insert/update/delete policy: candidates write only through the function
-- below, and staff have no reason to edit evidence.

-- Per-attempt totals for the report page, the candidates list and the exports.
-- security_invoker: the caller's own RLS applies, so only staff see rows.
create or replace view public.integrity_event_counts
with (security_invoker = true) as
select candidate_assessment_id, kind, count(*)::int as n
from public.integrity_events
group by candidate_assessment_id, kind;

grant select on public.integrity_event_counts to authenticated;

-- Logs one event for the caller's own attempt.
--
--   p_details->>'phase' = 'end' closes the latest open event of the same kind
--   (screen_left / window_blur: the candidate came back) by filling in its
--   duration instead of adding a second row, so one leave counts once. An
--   'end' with no open event does nothing.
--
-- Returns {"inserted": bool, "notify": bool}. notify is true only for the
-- first camera problem (camera_lost or camera_covered) or the first
-- screen_left of the attempt, so staff get one notification per attempt per
-- kind. Row locking on the attempt makes "first" exact under concurrency.
create or replace function public.log_integrity_event(
  p_candidate_assessment_id uuid,
  p_kind text,
  p_duration_ms integer default null,
  p_question_index integer default null,
  p_details jsonb default '{}'::jsonb
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_row public.candidate_assessments%rowtype;
  v_duration integer := p_duration_ms;
  v_question integer := p_question_index;
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_total integer;
  v_open uuid;
  v_group text[];
  v_notify boolean := false;
begin
  if p_kind is null or p_kind not in (
    'screen_left', 'window_blur', 'camera_lost', 'camera_covered', 'camera_restored', 'fullscreen_exit', 'paste'
  ) then
    raise exception 'invalid integrity event';
  end if;

  select * into v_row from public.candidate_assessments
  where id = p_candidate_assessment_id for update;

  if not found or v_row.candidate_id <> auth.uid() then
    raise exception 'not authorized';
  end if;
  if not exists (select 1 from public.profiles where id = auth.uid() and status::text = 'active') then
    raise exception 'account is not active';
  end if;
  if v_row.status <> 'in_progress' then
    return jsonb_build_object('inserted', false, 'notify', false);
  end if;

  -- Bounds: anything odd is dropped to null / empty rather than refused.
  if v_duration is not null and (v_duration < 0 or v_duration > 86400000) then
    v_duration := null;
  end if;
  if v_question is not null and (v_question < 0 or v_question > 10000) then
    v_question := null;
  end if;
  if jsonb_typeof(v_details) <> 'object' or length(v_details::text) > 2000 then
    v_details := '{}'::jsonb;
  end if;

  -- "Came back": fill in the duration of the open leave, if there is one.
  -- An 'end' never adds a row, bumps a count or notifies, even when no open
  -- leave is found (a replayed or forged 'end' must not create a flag).
  if v_details->>'phase' = 'end' then
    if p_kind in ('screen_left', 'window_blur') then
      select id into v_open from public.integrity_events
      where candidate_assessment_id = v_row.id and kind = p_kind and duration_ms is null
      order by occurred_at desc
      limit 1;
      if v_open is not null then
        update public.integrity_events set duration_ms = v_duration where id = v_open;
      end if;
    end if;
    return jsonb_build_object('inserted', false, 'notify', false);
  end if;

  -- Rate limit: a broken or hostile client cannot flood the table.
  select count(*) into v_total from public.integrity_events where candidate_assessment_id = v_row.id;
  if v_total >= 200 then
    return jsonb_build_object('inserted', false, 'notify', false);
  end if;

  if p_kind in ('camera_lost', 'camera_covered') then
    v_group := array['camera_lost', 'camera_covered'];
  elsif p_kind = 'screen_left' then
    v_group := array['screen_left'];
  end if;
  if v_group is not null then
    v_notify := not exists (
      select 1 from public.integrity_events
      where candidate_assessment_id = v_row.id and kind = any (v_group)
    );
  end if;

  insert into public.integrity_events (candidate_assessment_id, kind, duration_ms, question_index, details)
  values (v_row.id, p_kind, v_duration, v_question, v_details - 'phase');

  if p_kind = 'screen_left' then
    update public.candidate_assessments
       set tab_switch_count = (
         select count(*) from public.integrity_events
         where candidate_assessment_id = v_row.id and kind = 'screen_left'
       )
     where id = v_row.id;
  end if;

  return jsonb_build_object('inserted', true, 'notify', v_notify);
end;
$$;
revoke all on function public.log_integrity_event(uuid, text, integer, integer, jsonb) from public, anon;
grant execute on function public.log_integrity_event(uuid, text, integer, integer, jsonb) to authenticated;

-- Live updates for staff screens. The publication exists on hosted Supabase
-- but may be missing on a bare local Postgres, so only add when it exists.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'integrity_events'
     ) then
    execute 'alter publication supabase_realtime add table public.integrity_events';
  end if;
end;
$$;
