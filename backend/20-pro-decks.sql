-- Run once in Supabase SQL Editor. Existing copy links stay independent.
begin;
create table if not exists public.pro_deck_links (
  token text primary key,
  deck_id uuid not null references public.flashcard_decks(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists pro_deck_owner on public.pro_deck_links(owner_id);
create table if not exists public.pro_deck_members (
  token text not null references public.pro_deck_links(token) on delete cascade,
  guest uuid not null references auth.users(id) on delete cascade,
  nickname text not null,
  primary key(token, guest)
);
alter table public.pro_deck_links enable row level security;
alter table public.pro_deck_members enable row level security;
revoke all on public.pro_deck_links, public.pro_deck_members from public, anon, authenticated;
grant select,insert,delete on public.pro_deck_links, public.pro_deck_members to service_role;

-- Serialize admission across all the owner's links. Rejoining is free.
create or replace function public.join_pro_deck(p_token text, p_guest uuid, p_name text)
returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
declare host uuid;
begin
  select owner_id into host from public.pro_deck_links where token=p_token
    and (expires_at is null or expires_at>now()) for share;
  if host is null or host=p_guest then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(host::text, 0));
  if (select count(distinct m.guest) from public.pro_deck_members m
    join public.pro_deck_links l using(token)
    where l.owner_id=host and (l.expires_at is null or l.expires_at>now())
      and m.guest<>p_guest) >= 5 then return false; end if;
  insert into public.pro_deck_members(token,guest,nickname)
    values(p_token,p_guest,left(p_name,60)) on conflict do nothing;
  return true;
end $$;
revoke all on function public.join_pro_deck(text,uuid,text) from public,anon,authenticated;
grant execute on function public.join_pro_deck(text,uuid,text) to service_role;
commit;
