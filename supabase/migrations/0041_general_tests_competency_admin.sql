-- 0041: general tests, competency management and the company strategy
-- (Batch 48). Run after 0040. Safe to run twice. It changes no existing data.
--
--  * assessments.test_type: 'position' (built for one job title, as before)
--    or 'general' (competencies only, no job title). Existing tests stay
--    'position'.
--  * competencies: priority (1 high, 2 normal, 3 low), sort_order (order
--    within a priority), active (false = removed: hidden from new tests, kept
--    for old tests and scores), updated_at.
--  * Competencies and their indicators are now written by admins only (HR
--    admin, org admin, super admin), as job families already are (0026).
--    Everyone signed in still reads them.
--  * org_strategy: one row with the company strategy the AI focuses on and
--    uses to rank competencies. Staff read it; admins write it.

alter table public.assessments add column if not exists test_type text not null default 'position';
do $$ begin
  alter table public.assessments add constraint assessments_test_type_check check (test_type in ('position', 'general'));
exception when duplicate_object then null;
end $$;

alter table public.competencies add column if not exists priority smallint not null default 2;
alter table public.competencies add column if not exists sort_order integer not null default 0;
alter table public.competencies add column if not exists active boolean not null default true;
alter table public.competencies add column if not exists updated_at timestamptz not null default now();
do $$ begin
  alter table public.competencies add constraint competencies_priority_range check (priority between 1 and 3);
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.competencies add constraint competencies_name_length check (char_length(btrim(name)) between 2 and 120);
exception when duplicate_object or check_violation then null;
end $$;

drop policy if exists "competencies write" on public.competencies;
create policy "competencies write" on public.competencies for all to authenticated
  using (public.is_admin_role()) with check (public.is_admin_role());

drop policy if exists "indicators write" on public.competency_indicators;
create policy "indicators write" on public.competency_indicators for all to authenticated
  using (public.is_admin_role()) with check (public.is_admin_role());

do $$ begin
  alter table public.competency_indicators add constraint competency_indicators_text_length check (char_length(btrim(indicator_text)) between 2 and 500);
exception when duplicate_object or check_violation then null;
end $$;

create table if not exists public.org_strategy (
  id smallint primary key default 1 check (id = 1),
  strategy text not null default '' check (char_length(strategy) <= 6000),
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);

alter table public.org_strategy enable row level security;

drop policy if exists "org strategy staff read" on public.org_strategy;
create policy "org strategy staff read" on public.org_strategy for select to authenticated using (public.is_staff());
drop policy if exists "org strategy admin write" on public.org_strategy;
create policy "org strategy admin write" on public.org_strategy for all to authenticated
  using (public.is_admin_role()) with check (public.is_admin_role());

revoke all on public.org_strategy from anon;
grant select, insert, update on public.org_strategy to authenticated;
