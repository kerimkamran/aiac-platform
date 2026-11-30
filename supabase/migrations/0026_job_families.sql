-- 0026_job_families.sql
-- UAT U8: Functional competencies grouped by job family in the new-test wizard.
--
-- Adds job families and a many-to-many link to competencies. No families and
-- no mappings are seeded: which Functional competency belongs to which family
-- is HR's decision, entered in Settings by an HR admin, org admin or super
-- admin. Staff can read both tables; only those admin roles can write.
--
-- Idempotent. Changes no existing data.

create table if not exists public.job_families (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  sort_order integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create unique index if not exists job_families_name_unique on public.job_families (lower(btrim(name)));

create table if not exists public.competency_job_families (
  competency_id uuid not null references public.competencies (id) on delete cascade,
  job_family_id uuid not null references public.job_families (id) on delete cascade,
  primary key (competency_id, job_family_id)
);

create index if not exists competency_job_families_family_idx on public.competency_job_families (job_family_id);

alter table public.job_families enable row level security;
alter table public.competency_job_families enable row level security;

drop policy if exists "job families staff read" on public.job_families;
create policy "job families staff read" on public.job_families for select to authenticated
  using (public.is_staff());

drop policy if exists "job families admin write" on public.job_families;
create policy "job families admin write" on public.job_families for all to authenticated
  using (public.is_admin_role()) with check (public.is_admin_role());

drop policy if exists "competency job families staff read" on public.competency_job_families;
create policy "competency job families staff read" on public.competency_job_families for select to authenticated
  using (public.is_staff());

drop policy if exists "competency job families admin write" on public.competency_job_families;
create policy "competency job families admin write" on public.competency_job_families for all to authenticated
  using (public.is_admin_role()) with check (public.is_admin_role());

revoke all on public.job_families from anon;
revoke all on public.competency_job_families from anon;
grant select, insert, update, delete on public.job_families to authenticated;
grant select, insert, delete on public.competency_job_families to authenticated;
