begin;

create function quiz_private.is_quiz_regional_language(p_language text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_language in ('hi', 'kn', 'ta', 'bn', 'mr', 'ml', 'te', 'or', 'gu', 'as'), false);
$$;

revoke all on function quiz_private.is_quiz_regional_language(text)
  from public, anon, authenticated, service_role;

alter table quiz_private.quizzes
  drop constraint quizzes_language_check,
  add constraint quizzes_language_check
    check (language = 'none' or quiz_private.is_quiz_regional_language(language));

create or replace function quiz_private.localized_valid(p_value jsonb, p_limit integer)
returns boolean language plpgsql immutable set search_path = '' as $$
begin
  if jsonb_typeof(p_value) is distinct from 'object' then
    return false;
  end if;

  return not exists (
    select 1
    from jsonb_each(p_value) as translation(language, content)
    where (language <> 'en' and not quiz_private.is_quiz_regional_language(language))
       or jsonb_typeof(content) <> 'string'
       or length(content #>> '{}') > p_limit
  );
end;
$$;

-- Keep the session-protected public wrapper and its existing grants.
create or replace function quiz_private.quiz_admin_save(p_quiz jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  quiz_id uuid;
  quiz_status text := p_quiz->>'status';
  quiz_language text := p_quiz->>'language';
  minutes numeric;
  questions jsonb;
begin
  perform quiz_private.require_admin();
  if jsonb_typeof(p_quiz) is distinct from 'object'
     or octet_length(p_quiz::text) > 3000000
     or not quiz_private.localized_valid(p_quiz->'title', 160)
     or not quiz_private.has_text(p_quiz #>> '{title,en}')
     or not quiz_private.localized_valid(p_quiz->'description', 4000)
     or (quiz_language is distinct from 'none' and not quiz_private.is_quiz_regional_language(quiz_language))
     or quiz_status is null or quiz_status not in ('draft', 'live', 'closed')
     or jsonb_typeof(p_quiz->'duration_minutes') is distinct from 'number' then
    raise exception 'quiz_invalid_details' using errcode = '22023';
  end if;
  minutes := (p_quiz->>'duration_minutes')::numeric;
  if minutes not between 1 and 600 or minutes <> trunc(minutes) then
    raise exception 'quiz_invalid_details' using errcode = '22023';
  end if;

  quiz_id := coalesce((p_quiz->>'id')::uuid, gen_random_uuid());
  questions := quiz_private.question_set(p_quiz->'questions', quiz_status = 'live');
  insert into quiz_private.quizzes (id, title, description, language, duration_minutes, status, questions)
  values (quiz_id, p_quiz->'title', p_quiz->'description', quiz_language, minutes::integer, quiz_status, questions)
  on conflict (id) do update set
    title = excluded.title, description = excluded.description, language = excluded.language,
    duration_minutes = excluded.duration_minutes, status = excluded.status,
    questions = excluded.questions, updated_at = clock_timestamp();
  return quiz_id;
exception when invalid_text_representation then
  raise exception 'quiz_invalid_details' using errcode = '22023';
end;
$$;

commit;
