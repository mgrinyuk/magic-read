begin;
create table if not exists public.news (like public.announcements including all,
 audience text not null default 'all' check(audience in ('all','existing','free','pro','expired')),
 template text check(template='free-v3'));
create table if not exists public.news_devices (
 endpoint text primary key, user_id uuid not null references auth.users(id) on delete cascade,
 keys jsonb not null, lang text not null);
create table if not exists public.news_keys (
 id int primary key check(id=1), "publicKey" text not null, "privateKey" text not null);
alter table public.news enable row level security;
alter table public.news_devices enable row level security;
alter table public.news_keys enable row level security;
revoke all on public.news,public.news_devices,public.news_keys from public,anon,authenticated;
grant select,insert,update on public.news to service_role;
grant select,insert,update,delete on public.news_devices to service_role;
grant select,insert on public.news_keys to service_role;
commit;

-- One multilingual release announcement, only for accounts created before publication.
insert into public.news(id,title,body,cta_label,cta_action,audience,template)
values('80b7d192-ae35-4a4d-b2ef-efa2325f86d9','More ways to learn for free',
'Read 2 texts and check your pronunciation 5 times a day. Save 3 texts and up to 50 cards across 2 decks. Watch 1 YouTube video a week. Add pictures to your cards and try writing Chinese characters with your finger in Cards → Write.',
'Explore cards','cards','existing','free-v3') on conflict(id) do nothing;
