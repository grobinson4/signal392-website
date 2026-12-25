create extension if not exists pg_cron;
create schema verify_m7;
revoke all on schema verify_m7 from public,anon,authenticated,service_role;
create table verify_m7.inbox(
 event_id text primary key check(event_id ~ '^evt_[a-zA-Z0-9]+$'),
 payment text not null check(payment ~ '^pi_[a-zA-Z0-9]+$'),
 binding text not null check(binding ~ '^[0-9a-f]{64}$'),
 kind text not null check(kind in ('paid','failed','refund_pending','refunded','review')),
 refund text check(refund ~ '^re_[a-zA-Z0-9]+$'),
 received timestamptz not null default now(), processed timestamptz,
 check(kind not in ('refunded','refund_pending') or refund is not null)
);
create index on verify_m7.inbox(binding);
create index on verify_m7.inbox(received) where processed is null;
create table verify_m7.recovery(
 binding text primary key, payment text not null, state text not null,
 updated timestamptz not null default now()
);
alter table verify_m7.inbox enable row level security;
alter table verify_m7.recovery enable row level security;
revoke all on all tables in schema verify_m7 from public,anon,authenticated,service_role;
create function verify_m7.drain() returns integer language plpgsql security invoker set search_path='' as $$
declare ids text[]; n integer;
begin
 if not pg_try_advisory_xact_lock(739207) then return 0; end if;
 select array_agg(event_id) into ids from (select event_id from verify_m7.inbox
   where processed is null order by received limit 100 for update skip locked) q;
 if ids is null then return 0; end if;
 insert into verify_m7.recovery(binding,payment,state)
 select binding,min(payment),case
   when count(distinct payment)>1 or count(distinct refund)>1 or bool_or(kind='review')
     or bool_or(exists(select from verify_m7.inbox j where j.payment=i.payment and j.binding<>i.binding))
     then 'review'
   when bool_or(kind='refunded') and bool_or(kind='paid') then 'refunded'
   when bool_or(kind='refunded') then 'await_payment'
   when bool_or(kind='refund_pending') then 'refund_pending'
   when bool_or(kind='paid') then 'paid_check_delivery'
   else 'check_failure' end
 from verify_m7.inbox i where binding in (select binding from verify_m7.inbox
  where payment in (select payment from verify_m7.inbox where event_id=any(ids)))
 group by binding
 on conflict(binding) do update set payment=excluded.payment,state=excluded.state,updated=now();
 update verify_m7.inbox set processed=now() where event_id=any(ids);
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function verify_m7.drain() from public,anon,authenticated,service_role;
select cron.schedule('verify-m7-test-recovery','* * * * *','select verify_m7.drain()');
