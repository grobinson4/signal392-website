create role frequency_publisher nologin noinherit nocreatedb nocreaterole noreplication nobypassrls;
create role frequency_release_executor nologin noinherit nocreatedb nocreaterole noreplication nobypassrls;
grant frequency_publisher, frequency_release_executor to postgres;
create schema frequency_editorial;
revoke all on schema frequency_editorial from public, anon, authenticated;
grant usage on schema frequency_editorial to frequency_publisher;
grant usage, create on schema frequency_editorial to frequency_release_executor;
grant usage on schema public to frequency_release_executor;
create table public.frequency_previews (
 slug text primary key references public.frequency_issues(slug) on delete cascade,
 title text not null check (length(trim(title)) between 1 and 240),
 subtitle text not null check (length(trim(subtitle)) between 1 and 500),
 category text not null check (length(trim(category)) between 1 and 100),
 preview text not null check (length(trim(preview)) between 300 and 6000),
 issue_type text not null check (issue_type in ('daily','weekly','monthly','quarterly')),
 published_at timestamptz not null
);
alter table public.frequency_previews enable row level security;
revoke all on public.frequency_previews from public, anon, authenticated;
grant select on public.frequency_previews to anon, authenticated;
create policy "Public reads released previews" on public.frequency_previews for select to anon, authenticated using (published_at <= now());
create table frequency_editorial.publication_receipts (
 run_key text primary key check (run_key ~ '^(daily|weekly|monthly|quarterly)-[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
 slug text not null unique,
 editorial_score integer not null check (editorial_score between 90 and 100),
 source_urls jsonb not null check (jsonb_typeof(source_urls) = 'array'),
 published_at timestamptz not null,
 execution_role text not null
);
alter table frequency_editorial.publication_receipts enable row level security;
revoke all on frequency_editorial.publication_receipts from public, anon, authenticated, frequency_publisher;
grant insert on public.frequency_issues, public.frequency_previews, frequency_editorial.publication_receipts to frequency_release_executor;
create policy "Release executor inserts issues" on public.frequency_issues for insert to frequency_release_executor with check (published_at is not null and published_at <= now());
create policy "Release executor inserts previews" on public.frequency_previews for insert to frequency_release_executor with check (published_at <= now());
create policy "Release executor records receipts" on frequency_editorial.publication_receipts for insert to frequency_release_executor with check (true);
grant select on frequency_editorial.publication_receipts to frequency_publisher;
create policy "Publisher reads receipts" on frequency_editorial.publication_receipts for select to frequency_publisher using (true);
create function frequency_editorial.publish_issue(p_run_key text,p_slug text,p_title text,p_subtitle text,p_category text,p_preview text,p_sections jsonb,p_score integer,p_sources jsonb,p_gate_passed boolean)
returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare released timestamptz := now(); kind text := split_part(p_run_key,'-',1);
begin
 if p_gate_passed is distinct from true or p_score is null or p_score not between 90 and 100 then raise exception 'Editorial gate failed'; end if;
 if p_run_key is null or p_run_key !~ '^(daily|weekly|monthly|quarterly)-[0-9]{4}-[0-9]{2}-[0-9]{2}$' or p_slug is null or length(p_slug)>100 or p_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then raise exception 'Invalid publication identity'; end if;
 if p_sections is null or jsonb_typeof(p_sections) <> 'array' then raise exception 'Invalid article sections'; end if;
 if jsonb_array_length(p_sections)<3 or jsonb_array_length(p_sections)>100 or octet_length(p_sections::text)>500000 or exists(select 1 from jsonb_array_elements(p_sections) x where jsonb_typeof(x)<>'object') then raise exception 'Invalid article sections'; end if;
 if p_sources is null or jsonb_typeof(p_sources)<>'array' then raise exception 'Invalid sources'; end if;
 if jsonb_array_length(p_sources)<3 or jsonb_array_length(p_sources)>100 or exists(select 1 from jsonb_array_elements(p_sources) x where jsonb_typeof(x)<>'string' or (x #>> '{}') !~ '^https?://[^[:space:]]+$') then raise exception 'Require at least three source URLs'; end if;
 if (select count(distinct x) from jsonb_array_elements_text(p_sources) x)<3 then raise exception 'Require distinct sources'; end if;
 if p_preview is null or cardinality(regexp_split_to_array(trim(p_preview),'[[:space:]]+')) not between 180 and 450 then raise exception 'Public preview must contain 180 to 450 words'; end if;
 insert into public.frequency_issues(slug,title,sections,published_at) values(p_slug,p_title,p_sections,released);
 insert into public.frequency_previews(slug,title,subtitle,category,preview,issue_type,published_at) values(p_slug,p_title,p_subtitle,p_category,p_preview,kind,released);
 insert into frequency_editorial.publication_receipts(run_key,slug,editorial_score,source_urls,published_at,execution_role) values(p_run_key,p_slug,p_score,p_sources,released,'frequency_publisher');
 return jsonb_build_object('slug',p_slug,'run_key',p_run_key,'published_at',released);
end; $fn$;
alter function frequency_editorial.publish_issue(text,text,text,text,text,text,jsonb,integer,jsonb,boolean) owner to frequency_release_executor;
revoke create on schema frequency_editorial from frequency_release_executor;
revoke all on function frequency_editorial.publish_issue(text,text,text,text,text,text,jsonb,integer,jsonb,boolean) from public, anon, authenticated;
grant execute on function frequency_editorial.publish_issue(text,text,text,text,text,text,jsonb,integer,jsonb,boolean) to frequency_publisher;
