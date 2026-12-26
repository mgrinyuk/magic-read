begin;
create or replace function public.enforce_free_saved_text_cap() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if public.is_effective_pro(new.user_id) then return new; end if;
 perform pg_advisory_xact_lock(hashtext(new.user_id::text));
 if (select count(*) from public.saved_texts where user_id=new.user_id)>=3 then raise exception 'FREE_PLAN: 3 saved texts'; end if;
 return new;
end $$;
create or replace function public.enforce_free_deck_cap() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if public.is_effective_pro(new.user_id) then return new; end if;
 perform pg_advisory_xact_lock(hashtext(new.user_id::text));
 if (select count(*) from public.flashcard_decks where user_id=new.user_id)>=2 then raise exception 'FREE_PLAN: 2 decks'; end if;
 return new;
end $$;
create or replace function public.enforce_free_card_cap() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if public.is_effective_pro(new.user_id) or public.assignment_allows_card(new.user_id,new.word) then return new; end if;
 perform pg_advisory_xact_lock(hashtext(new.user_id::text));
 if (select count(*) from public.flashcards where user_id=new.user_id)>=50 then raise exception 'FREE_PLAN: 50 cards'; end if;
 return new;
end $$;
create table if not exists public.free_media_usage(
 user_id uuid primary key references auth.users(id) on delete cascade,
 speech_day date, checks int default 0, video_week date, video_id text);
alter table public.free_media_usage enable row level security;
revoke all on public.free_media_usage from public,anon,authenticated;
grant select on public.free_media_usage to service_role;
create or replace function public.claim_free_media(uid uuid, video text default null) returns boolean language plpgsql security definer set search_path=public as $$
declare today date := (now() at time zone 'UTC')::date;
 monday date := date_trunc('week',today::timestamp)::date;
begin
 if video is null then
  insert into public.free_media_usage as u(user_id,speech_day,checks) values(uid,today,1)
  on conflict(user_id) do update set speech_day=today,checks=case when u.speech_day=today then u.checks+1 else 1 end
  where u.speech_day is distinct from today or u.checks<5;
 else
  insert into public.free_media_usage as u(user_id,video_week,video_id) values(uid,monday,video)
  on conflict(user_id) do update set video_week=monday,video_id=video
  where u.video_week is distinct from monday or u.video_id=video;
 end if;
 return found;
end $$;
revoke all on function public.claim_free_media(uuid,text) from public,anon,authenticated;
grant execute on function public.claim_free_media(uuid,text) to service_role;
commit;
