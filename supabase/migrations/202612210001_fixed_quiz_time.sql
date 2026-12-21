begin;

update quiz_private.quizzes
set duration_minutes = 30
where duration_minutes <> 30;

alter table quiz_private.quizzes
  alter column duration_minutes set default 30,
  add constraint quizzes_fixed_duration check (duration_minutes = 30);

create function quiz_private.fix_quiz_duration()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.duration_minutes := 30;
  return new;
end;
$$;

revoke all on function quiz_private.fix_quiz_duration()
  from public, anon, authenticated, service_role;

-- Older admin clients can continue to submit a duration with their edits.
create trigger quizzes_fix_duration
before insert or update of duration_minutes on quiz_private.quizzes
for each row execute function quiz_private.fix_quiz_duration();

-- The optional legacy argument remains accepted. New attempts use a fixed
-- deadline, and retries return the existing attempt with its original timing.
create or replace function public.quiz_start(
  p_quiz_id uuid, p_attempt_id uuid, p_token uuid, p_name text,
  p_time_multiplier integer default 1
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result quiz_private.attempts;
  selected quiz_private.quizzes;
  start_time timestamptz;
begin
  if p_attempt_id is null or p_token is null then
    raise exception 'quiz_invalid_attempt' using errcode = '22023';
  end if;
  if not quiz_private.has_text(p_name) or length(p_name) > 120 then
    raise exception 'quiz_invalid_name' using errcode = '22023';
  end if;

  select * into result from quiz_private.attempts where id = p_attempt_id;
  if not found then
    select * into selected
    from quiz_private.quizzes where id = p_quiz_id and status = 'live'
    for share;
    if not found then
      raise exception 'quiz_not_live' using errcode = 'P0002';
    end if;

    start_time := clock_timestamp();
    insert into quiz_private.attempts (
      id, quiz_id, token_hash, name, quiz, time_multiplier, started_at, deadline_at
    )
    values (
      p_attempt_id, selected.id, sha256(convert_to(p_token::text, 'UTF8')), btrim(p_name),
      quiz_private.summary(selected) || jsonb_build_object('questions', selected.questions),
      1, start_time, start_time + interval '30 minutes'
    )
    on conflict (id) do nothing;
    select * into result from quiz_private.attempts where id = p_attempt_id;
  end if;
  if result.quiz_id is distinct from p_quiz_id then
    raise exception 'quiz_attempt_not_found' using errcode = 'P0002';
  end if;
  return quiz_private.attempt_action(p_attempt_id, p_token, 'read', null, null);
end;
$$;

notify pgrst, 'reload schema';

commit;
