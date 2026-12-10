begin;

create table public.frequency_applications (
  email text primary key check (email = lower(trim(email))),
  name text not null,
  applicant_role text not null,
  decision text not null,
  status text not null default 'pending' check (status in ('pending','waitlisted','approved','active','revoked')),
  member_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index frequency_member_identity on public.frequency_applications (member_id) where member_id is not null;
create table public.frequency_admins (user_id uuid primary key references auth.users(id) on delete cascade);
create table public.frequency_issues (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title text not null,
  sections jsonb not null check (jsonb_typeof(sections) = 'array'),
  published_at timestamptz
);
create table public.frequency_cases (
  id uuid primary key default gen_random_uuid(),
  submitted_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (length(trim(title)) between 1 and 120),
  body text not null check (length(trim(body)) between 1 and 2000),
  published boolean not null default false,
  created_at timestamptz not null default now()
);
create table public.frequency_roundtables (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  starts_at timestamptz not null,
  details text not null,
  published boolean not null default false
);

alter table public.frequency_applications enable row level security;
alter table public.frequency_admins enable row level security;
alter table public.frequency_issues enable row level security;
alter table public.frequency_cases enable row level security;
alter table public.frequency_roundtables enable row level security;

create function public.frequency_is_admin() returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.frequency_admins where user_id = auth.uid()) $$;

create function public.frequency_is_active() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.frequency_applications a join auth.users u on u.id = a.member_id
    where u.id = auth.uid() and u.email_confirmed_at is not null
      and lower(u.email) = a.email and a.status = 'active'
  )
$$;

create function public.frequency_request(full_name text, applicant_email text, requested_role text, workflow_decision text)
returns void language plpgsql security definer set search_path = ''
as $$
declare normalized text := lower(trim(applicant_email));
begin
  if normalized is null or normalized !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    or length(normalized) > 254
    or coalesce(length(trim(full_name)), 0) not between 1 and 120
    or coalesce(length(trim(requested_role)), 0) not between 1 and 120
    or coalesce(length(trim(workflow_decision)), 0) not between 1 and 1500 then
    raise exception 'Invalid application';
  end if;
  insert into public.frequency_applications (email, name, applicant_role, decision)
    values (normalized, trim(full_name), trim(requested_role), trim(workflow_decision))
    on conflict (email) do nothing;
end;
$$;

create function public.frequency_activate() returns text
language plpgsql security definer set search_path = ''
as $$
declare result text;
declare address text;
begin
  select lower(email) into address from auth.users
    where id = auth.uid() and email_confirmed_at is not null;
  if address is null then return 'unverified'; end if;
  update public.frequency_applications set status = 'active', member_id = auth.uid()
    where email = address and status = 'approved'
      and (member_id is null or member_id = auth.uid());
  select case when status = 'active' and member_id is distinct from auth.uid() then 'unverified' else status end
    into result from public.frequency_applications where email = address;
  return coalesce(result, 'missing');
end;
$$;

create function public.frequency_review(applicant_email text, next_status text)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not public.frequency_is_admin() then raise exception 'Access denied' using errcode = '42501'; end if;
  update public.frequency_applications set status = next_status
    where email = lower(trim(applicant_email))
      and ((next_status in ('approved','waitlisted') and status in ('pending','waitlisted'))
        or (next_status = 'revoked' and status in ('approved','active')));
  if not found then raise exception 'Application changed or transition is unavailable'; end if;
end;
$$;

revoke all on function public.frequency_request(text,text,text,text) from public, anon, authenticated;
revoke all on function public.frequency_activate(), public.frequency_is_admin(), public.frequency_is_active(), public.frequency_review(text,text) from public, anon, authenticated;
grant execute on function public.frequency_request(text,text,text,text) to anon, authenticated;
grant execute on function public.frequency_activate(), public.frequency_is_admin(), public.frequency_is_active(), public.frequency_review(text,text) to authenticated;
revoke all on public.frequency_applications, public.frequency_admins, public.frequency_issues, public.frequency_cases, public.frequency_roundtables from anon, authenticated;
grant select on public.frequency_applications, public.frequency_issues, public.frequency_cases, public.frequency_roundtables to authenticated;
grant insert (title, body) on public.frequency_cases to authenticated;

create policy "Admin reads applications" on public.frequency_applications for select to authenticated using (public.frequency_is_admin());
create policy "Members read released issues" on public.frequency_issues for select to authenticated
  using (public.frequency_is_active() and published_at <= now());
create policy "Members read shared or own cases" on public.frequency_cases for select to authenticated
  using (public.frequency_is_active() and (published or submitted_by = auth.uid()));
create policy "Members submit own draft cases" on public.frequency_cases for insert to authenticated
  with check (public.frequency_is_active() and not published and submitted_by = auth.uid());
create policy "Members read publicized roundtables" on public.frequency_roundtables for select to authenticated
  using (public.frequency_is_active() and published);
commit;
