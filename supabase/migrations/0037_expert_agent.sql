-- 0037: Expert Agent versions and gold examples (Batch 43, quality standard
-- section 8, "What the Super Admin controls").
-- Run after 0036. Safe to run twice. It changes no existing data.
--
-- Each save on /admin/expert-agent adds a new row; exactly one row is active.
-- Rollback makes an older row active again. The writer engine reads the
-- active row on every generation (src/lib/expert-agent.ts):
--   standard_additions  extra rules from the Super Admin, added to the prompt;
--   gold_examples       approved items the writer imitates in quality, never
--                       in content (jsonb array, see GoldExample).
-- Staff read it (generation runs in their session); only the server writes
-- it, after checking the caller is the Super Admin (service role).

create table if not exists public.expert_agent_versions (
  id uuid primary key default gen_random_uuid(),
  version int not null unique,
  standard_additions text not null default '' check (char_length(standard_additions) <= 8000),
  gold_examples jsonb not null default '[]'::jsonb check (jsonb_typeof(gold_examples) = 'array'),
  note text not null default '' check (char_length(note) <= 300),
  active boolean not null default false,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);

create unique index if not exists expert_agent_one_active on public.expert_agent_versions (active) where active;

alter table public.expert_agent_versions enable row level security;

drop policy if exists "expert agent staff read" on public.expert_agent_versions;
create policy "expert agent staff read" on public.expert_agent_versions for select to authenticated
  using (public.is_staff());

revoke all on table public.expert_agent_versions from anon;
revoke insert, update, delete on table public.expert_agent_versions from authenticated;
grant select on public.expert_agent_versions to authenticated;
