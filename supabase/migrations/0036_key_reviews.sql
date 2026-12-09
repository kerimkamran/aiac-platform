-- 0036: expert key check (Batch 42, quality standard section 9).
-- Run after 0035. Safe to run twice. It changes no existing data.
--
-- One row per expert per question: the option the expert picked as most
-- effective (and least effective) BEFORE seeing the key, and a comment.
-- question_hash is the hash of the question text and option texts when the
-- expert answered (src/lib/key-check.ts); a review of older wording no
-- longer counts once the question is edited.
--
-- Staff read every review (the panel's tally is shown to the test's
-- reviewers). A staff member writes only their own row. Candidates never
-- see this table.

create table if not exists public.key_reviews (
  id uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.questions (id) on delete cascade,
  assessment_id uuid not null references public.assessments (id) on delete cascade,
  reviewer_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  best_index int not null check (best_index >= 0 and best_index < 12),
  worst_index int check (worst_index is null or (worst_index >= 0 and worst_index < 12 and worst_index <> best_index)),
  comment text not null default '' check (char_length(comment) <= 1000),
  question_hash text not null check (char_length(question_hash) between 4 and 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (question_id, reviewer_id)
);

create index if not exists idx_key_reviews_assessment on public.key_reviews (assessment_id);

alter table public.key_reviews enable row level security;

drop policy if exists "key reviews staff read" on public.key_reviews;
create policy "key reviews staff read" on public.key_reviews for select to authenticated
  using (public.is_staff());

drop policy if exists "key reviews own insert" on public.key_reviews;
create policy "key reviews own insert" on public.key_reviews for insert to authenticated
  with check (public.is_staff() and reviewer_id = auth.uid());

drop policy if exists "key reviews own update" on public.key_reviews;
create policy "key reviews own update" on public.key_reviews for update to authenticated
  using (public.is_staff() and reviewer_id = auth.uid())
  with check (public.is_staff() and reviewer_id = auth.uid());

drop policy if exists "key reviews own delete" on public.key_reviews;
create policy "key reviews own delete" on public.key_reviews for delete to authenticated
  using (public.is_staff() and reviewer_id = auth.uid());

revoke all on table public.key_reviews from anon;
grant select, insert, update, delete on public.key_reviews to authenticated;

-- The question must belong to the assessment named on the row.
create or replace function public.key_reviews_check_question()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not exists (
    select 1 from public.questions q
    join public.assessment_sections s on s.id = q.section_id
    where q.id = new.question_id and s.assessment_id = new.assessment_id
  ) then
    raise exception 'The question does not belong to this assessment.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists key_reviews_check_question on public.key_reviews;
create trigger key_reviews_check_question before insert or update on public.key_reviews
  for each row execute function public.key_reviews_check_question();
