-- 0033: answer formats for multiple-choice items (Batch 38).
-- Run AFTER 0032. Safe to run twice.
--
--  * questions.response_format: 'single' (pick the best, as before),
--    'rate_all' (rate every option on the 4-point scale: 1 counterproductive,
--    2 ineffective, 3 partly effective, 4 effective) or 'best_worst' (pick the
--    most and the least effective). Owner decision: best_worst at entry level,
--    rate_all at senior levels; the app picks the default for new drafts. Only a multiple-choice question ('mcq') may use a
--    format other than 'single'. Null (every existing row) means 'single', so
--    old drafts and published tests behave exactly as before. question_type
--    stays 'mcq'; the unused 'rating' enum value is not reused.
--  * The key is the graded key from 0031: a 0-100 score per option, exactly
--    one worth 100. rate_all keys each option from its score (0-24 → 1,
--    25-49 → 2, 50-74 → 3, 75-100 → 4); best_worst keys the 100 option as
--    best and the uniquely lowest-scored option as worst
--    (src/lib/response-format.ts).
--  * publish_assessment() is restated from 0031 with the format rules: a
--    rate_all or best_worst item has at least 4 options, every option has its
--    own score; a best_worst item has exactly one lowest score; a rate_all
--    key is stretched (one option scored 75+ and one scored 24 or less).
--  * get_runner_questions() gains a response_format column. Its return type
--    changes, so it is dropped and created again. Options are still rebuilt
--    as {key, text} only: no score, flag, failure type, rationale or derived
--    rating reaches a candidate. The format name itself is not a secret.
--  * Candidate answers keep their shape (one string per question, see
--    src/lib/response-format.ts), so save_attempt_draft (0021), the submit
--    path and candidate_responses.selected_option are unchanged.

-- ---------------------------------------------------------------------------
-- 1. The column
-- ---------------------------------------------------------------------------

alter table public.questions
  add column if not exists response_format text default 'single';

alter table public.questions
  drop constraint if exists questions_response_format_check;

alter table public.questions
  add constraint questions_response_format_check
  check (
    response_format is null
    or response_format = 'single'
    or (response_format in ('rate_all', 'best_worst') and question_type = 'mcq')
  );

comment on column public.questions.response_format is
  'Answer format of a multiple-choice question: single (pick the best), rate_all (rate every option 1-4) or best_worst (pick the most and least effective). Null = single.';

-- ---------------------------------------------------------------------------
-- 2. Publish check: the 0031 rules plus the format rules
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
  v_bad_format integer;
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

  -- Rate-every-option and best-and-worst items (mirrors formatKeyProblem in
  -- src/lib/response-format.ts). Options without text are not counted.
  select count(*) into v_bad_format
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = p_assessment_id
    and q.question_type = 'mcq'
    and coalesce(q.response_format, 'single') in ('rate_all', 'best_worst')
    and (
      (select count(*) from jsonb_array_elements(q.options) o where coalesce(btrim(o ->> 'text'), '') <> '') < 4
      or exists (
        select 1 from jsonb_array_elements(q.options) o
        where coalesce(btrim(o ->> 'text'), '') <> '' and jsonb_typeof(o -> 'score') is distinct from 'number'
      )
      or (
        q.response_format = 'best_worst'
        and (
          select count(*) from jsonb_array_elements(q.options) o
          where coalesce(btrim(o ->> 'text'), '') <> ''
            and (o ->> 'score')::numeric = (
              select min((o2 ->> 'score')::numeric) from jsonb_array_elements(q.options) o2
              where coalesce(btrim(o2 ->> 'text'), '') <> ''
            )
        ) <> 1
      )
      or (
        -- A stretched key: one option keyed 4 (75+) and one keyed 1 (0-24).
        q.response_format = 'rate_all'
        and (
          not exists (
            select 1 from jsonb_array_elements(q.options) o
            where coalesce(btrim(o ->> 'text'), '') <> '' and (o ->> 'score')::numeric >= 75
          )
          or not exists (
            select 1 from jsonb_array_elements(q.options) o
            where coalesce(btrim(o ->> 'text'), '') <> '' and (o ->> 'score')::numeric < 25
          )
        )
      )
    );

  if v_bad_format > 0 then
    raise exception '% rate-every-option or best-and-worst question(s) need at least 4 options with a score on each; best and worst needs one option scored lower than all the others; rate every option needs one option scored 75 or more and one scored 24 or less', v_bad_format;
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
-- 3. Runner questions: the 0031 function plus response_format
-- ---------------------------------------------------------------------------

drop function if exists public.get_runner_questions(uuid);

create function public.get_runner_questions(p_candidate_assessment_id uuid)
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
  options jsonb,
  response_format text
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
    end,
    case
      when q.question_type = 'mcq' and q.response_format in ('rate_all', 'best_worst') then q.response_format
      else 'single'
    end
  from public.assessment_sections s
  join public.questions q on q.section_id = s.id
  where s.assessment_id = v_assessment_id
  order by s.sequence, q.sequence;
end;
$$;

revoke all on function public.get_runner_questions(uuid) from public;
grant execute on function public.get_runner_questions(uuid) to authenticated;
