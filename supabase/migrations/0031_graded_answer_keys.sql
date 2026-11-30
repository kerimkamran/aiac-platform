-- 0031: graded answer keys with partial credit (Batch 36, first step of the
-- question-quality engine; owner decision 7, 30 Nov 2026).
-- Run AFTER 0030. Safe to run twice.
--
--  * questions.options items may now carry a per-option score:
--      {key, text, correct, score (0-100 integer), failure_type?, rationale?}
--    Exactly one option is the best: score 100 and correct = true. Rows
--    without scores keep working: the correct option counts 100, others 0.
--  * publish_assessment() accepts graded keys: at least 2 options, every
--    score (where present) a whole number 0-100, exactly one option marked
--    correct, exactly one option worth 100, and they are the same option.
--    Everything else in the function is unchanged from 0013.
--  * get_runner_questions() is restated from 0013: it rebuilds each option as
--    {key, text} only, so correct, score, failure_type and rationale never
--    reach a candidate, and a candidate (not staff) gets questions only while
--    the attempt is invited or in progress.
--  * candidate_responses.scored_with records what scored each answer
--    ("answer_key", an engine name, "heuristic"). Staff only: candidates have
--    no read of candidate_responses at all (0028).
--  * submit_mcq_answer() (0012/0019) stays revoked from every client role
--    (0021); grading happens in src/lib/score-attempt.ts.

-- ---------------------------------------------------------------------------
-- 1. Option score helpers (mirrored in src/lib/answer-key.ts)
-- ---------------------------------------------------------------------------

-- True when the option has no score, or a whole-number score from 0 to 100.
create or replace function public.option_score_valid(o jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case
    when o -> 'score' is null or jsonb_typeof(o -> 'score') = 'null' then true
    when jsonb_typeof(o -> 'score') <> 'number' then false
    else (o ->> 'score')::numeric between 0 and 100
         and (o ->> 'score')::numeric = trunc((o ->> 'score')::numeric)
  end;
$$;

-- True when the option is marked as the best (correct) answer. The builder
-- writes a real boolean; legacy rows may hold the string "true", accepted too
-- (mirrored by isCorrectFlag in src/lib/answer-key.ts).
create or replace function public.option_is_correct(o jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select coalesce(o ->> 'correct', '') = 'true';
$$;

-- The points an option earns: its score, or 100/0 from the legacy flag.
create or replace function public.option_effective_score(o jsonb)
returns numeric
language sql
immutable
set search_path = public
as $$
  select case
    when jsonb_typeof(o -> 'score') = 'number' then (o ->> 'score')::numeric
    when public.option_is_correct(o) then 100
    else 0
  end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Publish check accepts graded keys
-- ---------------------------------------------------------------------------

create or replace function public.publish_assessment(p_assessment_id uuid, p_reviewed boolean default false)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_assessment public.assessments%rowtype;
  v_is_ai boolean;
  v_questions integer;
  v_bad integer;
begin
  select p.role::text into v_role
  from public.profiles p
  where p.id = auth.uid() and p.status::text = 'active';

  if v_role is null or v_role not in ('recruiter', 'hiring_manager', 'hr_admin', 'org_admin', 'system_admin') then
    raise exception 'not authorized';
  end if;

  select * into v_assessment from public.assessments where id = p_assessment_id for update;
  if not found then
    raise exception 'assessment not found';
  end if;
  if v_assessment.status = 'archived' then
    raise exception 'restore this assessment to draft before publishing it';
  end if;

  v_is_ai := v_assessment.generated_by is not null;
  if v_is_ai then
    if v_role not in ('hr_admin', 'org_admin', 'system_admin') then
      raise exception 'only an HR admin can publish an AI-generated draft';
    end if;
    if not coalesce(p_reviewed, false) then
      raise exception 'confirm that you reviewed every question before publishing';
    end if;
  end if;

  select count(*) into v_questions
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = p_assessment_id;

  if v_questions = 0 then
    raise exception 'add at least one question before publishing';
  end if;

  select count(*) into v_bad
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = p_assessment_id
    and q.question_type = 'mcq'
    and (
      q.options is null
      or jsonb_typeof(q.options) <> 'array'
      or jsonb_array_length(q.options) < 2
      or exists (select 1 from jsonb_array_elements(q.options) o where not public.option_score_valid(o))
      or (select count(*) from jsonb_array_elements(q.options) o where public.option_is_correct(o)) <> 1
      or (select count(*) from jsonb_array_elements(q.options) o where public.option_effective_score(o) = 100) <> 1
      or exists (
        select 1 from jsonb_array_elements(q.options) o
        where public.option_is_correct(o) and public.option_effective_score(o) <> 100
      )
    );

  if v_bad > 0 then
    raise exception '% multiple-choice question(s) need at least 2 options, scores from 0 to 100, and exactly one best answer worth 100', v_bad;
  end if;

  perform set_config('app.publish_via_rpc', 'on', true);
  update public.assessments
     set status = 'published',
         reviewed_by = case when v_is_ai then auth.uid() else reviewed_by end,
         reviewed_at = case when v_is_ai then now() else reviewed_at end,
         updated_at = now()
   where id = p_assessment_id;
  perform set_config('app.publish_via_rpc', 'off', true);
end;
$$;

revoke all on function public.publish_assessment(uuid, boolean) from public, anon;
grant execute on function public.publish_assessment(uuid, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Runner questions: options rebuilt as {key, text} only; open attempts only
-- ---------------------------------------------------------------------------

create or replace function public.get_runner_questions(p_candidate_assessment_id uuid)
returns table (
  section_id uuid,
  section_title text,
  section_sequence int,
  section_competency_id uuid,
  question_id uuid,
  question_type public.question_type,
  prompt text,
  question_sequence int,
  weight numeric,
  question_competency_id uuid,
  options jsonb
)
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
    and (
      public.is_staff()
      -- A candidate sees the questions only while the attempt is open.
      or (ca.candidate_id = auth.uid() and ca.status::text in ('invited', 'in_progress'))
    )
    and a.status <> 'draft';

  if v_assessment_id is null then
    raise exception 'not authorized';
  end if;

  return query
  select
    s.id, s.title, s.sequence, s.competency_id,
    q.id, q.question_type, q.prompt, q.sequence, q.weight, q.competency_id,
    case
      when q.options is null then null
      else (
        -- A new object with only key and text: correct, score, failure_type
        -- and rationale are never copied.
        select jsonb_agg(jsonb_build_object('key', t.elem ->> 'key', 'text', t.elem ->> 'text') order by t.ord)
        from jsonb_array_elements(q.options) with ordinality as t(elem, ord)
      )
    end
  from public.assessment_sections s
  join public.questions q on q.section_id = s.id
  where s.assessment_id = v_assessment_id
  order by s.sequence, q.sequence;
end;
$$;

revoke all on function public.get_runner_questions(uuid) from public;
grant execute on function public.get_runner_questions(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. What scored each answer (staff only)
-- ---------------------------------------------------------------------------

alter table public.candidate_responses
  add column if not exists scored_with text;

comment on column public.candidate_responses.scored_with is
  'What scored this answer: answer_key (multiple choice), an AI engine name (with a note when the default engine stood in for a switched-off or removed one), heuristic, or no answer. Staff only.';
