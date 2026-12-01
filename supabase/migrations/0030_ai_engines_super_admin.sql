-- 0030: AI engines are managed by the Super Admin only (owner decision 6,
-- 30 Nov 2026: "AI model APIs for engine should add by super admin").
-- Run AFTER 0029. Safe to run twice.
--
--  * generation_engines gains provider, model, base_url, extra, created_by,
--    created_at and removed_at, so the Super Admin can add engines from any
--    supported provider without a code change. `key` stays the primary key
--    (a short slug).
--  * The three existing engines are backfilled with exactly the provider,
--    model and URL the code hard-coded before, so nothing changes for them.
--  * Only system_admin may read or change the table, set or clear a key, add
--    or remove an engine. HR admins lose key management.
--  * Staff still see the non-secret fields through engine_policy_for_staff().

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------

alter table public.generation_engines
  add column if not exists provider text,
  add column if not exists model text,
  add column if not exists base_url text,
  add column if not exists extra jsonb not null default '{}'::jsonb,
  add column if not exists created_by uuid references public.profiles (id),
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists removed_at timestamptz;

-- Backfill: the values callEngine and scoring.ts hard-coded until Batch 35.
-- `extra` carries the provider settings each engine used: Claude had thinking
-- switched off; Fugu used reasoning effort high (medium when scoring); Kimi
-- used temperature 0.4 (0.2 when scoring).
update public.generation_engines
  set provider = 'anthropic', model = 'claude-sonnet-5', base_url = null,
      extra = '{"thinking": "disabled"}'::jsonb
  where key = 'claude' and provider is null;
update public.generation_engines
  set provider = 'openai_compatible', model = 'fugu', base_url = 'https://api.sakana.ai/v1',
      extra = '{"reasoning_effort": "high", "scoring_reasoning_effort": "medium"}'::jsonb
  where key = 'fugu' and provider is null;
update public.generation_engines
  set provider = 'openai_compatible', model = 'moonshot-v1-32k', base_url = 'https://api.moonshot.ai/v1',
      extra = '{"temperature": 0.4, "scoring_temperature": 0.2}'::jsonb
  where key = 'kimi' and provider is null;
-- Any other row predates this migration and has no known model. It is
-- switched off and marked as Claude until the Super Admin edits it.
update public.generation_engines
  set provider = 'anthropic', model = 'claude-sonnet-5', enabled = false
  where provider is null;

alter table public.generation_engines alter column provider set not null;
alter table public.generation_engines alter column model set not null;

alter table public.generation_engines drop constraint if exists generation_engines_provider_check;
alter table public.generation_engines add constraint generation_engines_provider_check
  check (provider in ('anthropic', 'openai', 'google', 'openai_compatible'));

alter table public.generation_engines drop constraint if exists generation_engines_base_url_check;
alter table public.generation_engines add constraint generation_engines_base_url_check
  check (
    (provider = 'openai_compatible' and base_url ~ '^https://[^\s/?#]+[^\s?#]*$')
    or (provider <> 'openai_compatible' and base_url is null)
  );

alter table public.generation_engines drop constraint if exists generation_engines_key_check;
alter table public.generation_engines add constraint generation_engines_key_check
  check (key ~ '^[a-z0-9][a-z0-9_-]{1,39}$');

alter table public.generation_engines drop constraint if exists generation_engines_model_check;
alter table public.generation_engines add constraint generation_engines_model_check
  check (length(btrim(model)) between 1 and 120 and model !~ '\s');

alter table public.generation_engines drop constraint if exists generation_engines_name_check;
alter table public.generation_engines add constraint generation_engines_name_check
  check (length(btrim(display_name)) between 1 and 60);

alter table public.generation_engines drop constraint if exists generation_engines_extra_check;
alter table public.generation_engines add constraint generation_engines_extra_check
  check (jsonb_typeof(extra) = 'object');

-- ---------------------------------------------------------------------------
-- 2. Who may touch the table: the Super Admin only
-- ---------------------------------------------------------------------------

create or replace function public.is_active_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role::text = 'system_admin' and status::text = 'active'
  );
$$;

revoke all on function public.is_active_super_admin() from public, anon;
grant execute on function public.is_active_super_admin() to authenticated;

drop policy if exists "engines admin" on public.generation_engines;
drop policy if exists "engines super admin" on public.generation_engines;
create policy "engines super admin" on public.generation_engines for all to authenticated
  using (public.is_active_super_admin()) with check (public.is_active_super_admin());

-- ---------------------------------------------------------------------------
-- 3. Keys: set and clear are Super Admin only (same signatures as 0008)
-- ---------------------------------------------------------------------------

create or replace function public.set_engine_api_key(p_engine_key text, p_new_key text)
returns void
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_secret_id uuid;
begin
  if not public.is_active_super_admin() then
    raise exception 'not authorized';
  end if;
  if p_new_key is null or length(btrim(p_new_key)) = 0 then
    raise exception 'empty key';
  end if;

  select api_key_secret_id into v_secret_id from public.generation_engines
  where key = p_engine_key and removed_at is null;
  if not found then
    raise exception 'engine not found';
  end if;

  if v_secret_id is not null then
    perform vault.update_secret(v_secret_id, btrim(p_new_key));
  else
    v_secret_id := vault.create_secret(btrim(p_new_key), 'generation_engine_api_key_' || p_engine_key, 'AI generation engine API key for ' || p_engine_key);
    update public.generation_engines set api_key_secret_id = v_secret_id where key = p_engine_key;
  end if;
end;
$$;

create or replace function public.clear_engine_api_key(p_engine_key text)
returns void
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_secret_id uuid;
begin
  if not public.is_active_super_admin() then
    raise exception 'not authorized';
  end if;

  select api_key_secret_id into v_secret_id from public.generation_engines where key = p_engine_key;
  update public.generation_engines set api_key_secret_id = null where key = p_engine_key;
  if v_secret_id is not null then
    delete from vault.secrets where id = v_secret_id;
  end if;
end;
$$;

revoke all on function public.set_engine_api_key(text, text) from public, anon;
revoke all on function public.clear_engine_api_key(text) from public, anon;
grant execute on function public.set_engine_api_key(text, text) to authenticated;
grant execute on function public.clear_engine_api_key(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Add and remove an engine
-- ---------------------------------------------------------------------------

-- Adds an engine and, when given, stores its key in Vault in the same
-- transaction, so there is never an engine row whose key failed to save.
create or replace function public.add_engine(
  p_key text,
  p_display_name text,
  p_provider text,
  p_model text,
  p_base_url text,
  p_enabled boolean,
  p_allow_context boolean,
  p_extra jsonb,
  p_api_key text
) returns void
language plpgsql
security definer
set search_path = public, vault
as $$
begin
  if not public.is_active_super_admin() then
    raise exception 'not authorized';
  end if;
  if exists (select 1 from public.generation_engines where key = p_key) then
    raise exception 'engine exists';
  end if;

  insert into public.generation_engines
    (key, display_name, provider, model, base_url, enabled, allow_context, extra, created_by, created_at, updated_by, updated_at)
  values
    (p_key, btrim(p_display_name), p_provider, btrim(p_model), nullif(btrim(coalesce(p_base_url, '')), ''),
     coalesce(p_enabled, false) and p_api_key is not null and length(btrim(p_api_key)) > 0,
     coalesce(p_allow_context, false), coalesce(p_extra, '{}'::jsonb), auth.uid(), now(), auth.uid(), now());

  if p_api_key is not null and length(btrim(p_api_key)) > 0 then
    perform public.set_engine_api_key(p_key, p_api_key);
  end if;
end;
$$;

-- Removes an engine. Refuses when it is the default engine or a draft is
-- still being generated or edited with it. An engine that tests or runs
-- already used is switched off, its key deleted and the row kept (marked
-- removed) so history still names it; an engine nothing used is deleted.
-- Returns 'deleted' or 'removed'.
create or replace function public.delete_engine(p_key text)
returns text
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_default text;
begin
  if not public.is_active_super_admin() then
    raise exception 'not authorized';
  end if;
  if not exists (select 1 from public.generation_engines where key = p_key and removed_at is null) then
    raise exception 'engine not found';
  end if;

  select coalesce(value->>'model', 'claude') into v_default from public.app_settings where key = 'ai';
  if coalesce(v_default, 'claude') = p_key then
    raise exception 'default engine';
  end if;

  if exists (select 1 from public.assessments where engine = p_key and status::text = 'draft')
     or exists (select 1 from public.generation_runs where engine = p_key and status = 'running') then
    raise exception 'engine in use';
  end if;

  perform public.clear_engine_api_key(p_key);

  if exists (select 1 from public.assessments where engine = p_key)
     or exists (select 1 from public.generation_runs where engine = p_key) then
    update public.generation_engines
      set enabled = false, allow_context = false, removed_at = now(), updated_by = auth.uid(), updated_at = now()
      where key = p_key;
    return 'removed';
  end if;

  delete from public.generation_engines where key = p_key;
  return 'deleted';
end;
$$;

revoke all on function public.add_engine(text, text, text, text, text, boolean, boolean, jsonb, text) from public, anon;
revoke all on function public.delete_engine(text) from public, anon;
grant execute on function public.add_engine(text, text, text, text, text, boolean, boolean, jsonb, text) to authenticated;
grant execute on function public.delete_engine(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Reading keys on the server (service role only)
-- ---------------------------------------------------------------------------

-- Same signature as 0012. A removed engine never hands out a key.
create or replace function public.get_engine_api_key_for_scoring(p_engine_key text)
returns text
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_secret_id uuid;
  v_enabled boolean;
  v_value text;
begin
  select api_key_secret_id, enabled into v_secret_id, v_enabled
  from public.generation_engines where key = p_engine_key and removed_at is null;

  if v_secret_id is null or not coalesce(v_enabled, false) then
    return null;
  end if;

  select decrypted_secret into v_value from vault.decrypted_secrets where id = v_secret_id;
  return v_value;
end;
$$;
revoke all on function public.get_engine_api_key_for_scoring(text) from public, anon, authenticated;

-- "Test connection" must work while an engine is still switched off, so the
-- Super Admin can check a key before turning it on. Service role only: the
-- server action checks system_admin before calling it.
create or replace function public.get_engine_api_key_for_test(p_engine_key text)
returns text
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_secret_id uuid;
  v_value text;
begin
  select api_key_secret_id into v_secret_id
  from public.generation_engines where key = p_engine_key and removed_at is null;
  if v_secret_id is null then
    return null;
  end if;
  select decrypted_secret into v_value from vault.decrypted_secrets where id = v_secret_id;
  return v_value;
end;
$$;
revoke all on function public.get_engine_api_key_for_test(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Engine status for staff (non-secret fields only)
-- ---------------------------------------------------------------------------

-- The return type grows, so the old function is dropped first.
drop function if exists public.engine_policy_for_staff();
create function public.engine_policy_for_staff()
returns table (
  key text,
  display_name text,
  enabled boolean,
  configured boolean,
  allow_context boolean,
  provider text,
  model text
)
language sql
stable
security definer
set search_path = public
as $$
  select e.key, e.display_name, e.enabled, (e.api_key_secret_id is not null), e.allow_context, e.provider, e.model
  from public.generation_engines e
  where public.is_staff() and e.removed_at is null
  order by e.display_name;
$$;

revoke all on function public.engine_policy_for_staff() from public, anon;
grant execute on function public.engine_policy_for_staff() to authenticated;
