-- Independent sandbox namespace. Existing M6 spends $4 of the $10 gross pilot.
create extension http with schema verify_m7;
revoke execute on all functions in schema verify_m7 from public,anon,authenticated,service_role;
select vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'verify_m7_worker_auth');
create table verify_m7.jobs(
 slot smallint primary key check(slot between 1 and 3),
 operation uuid unique not null, account uuid not null, agent uuid not null,
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 result text not null check(result in ('MATCH','BLOCK')),
 binding text unique not null default encode(extensions.gen_random_bytes(32),'hex') check(binding ~ '^[a-f0-9]{64}$'),
 payment text unique check(payment ~ '^pi_[A-Za-z0-9]+$'),
 created timestamptz not null default now(),
 unrecoverable boolean not null default false,
 state text not null default 'pending' check(state in ('pending','refunding','issued','refunded','review','failed')),
 refund_started timestamptz, refund text unique check(refund ~ '^re_[A-Za-z0-9]+$'),
 receipt jsonb, checked timestamptz, attempts integer not null default 0,
 check((state='issued')=(receipt is not null)),
 check(state<>'issued' or (payment is not null and refund_started is null and refund is null)),
 check(state<>'refunded' or (refund is not null and refund_started is not null)),
 check(state<>'refunding' or refund_started is not null)
);
create table verify_m7.signer(singleton boolean primary key check(singleton), public_key text not null);
alter table verify_m7.jobs enable row level security;
alter table verify_m7.signer enable row level security;
revoke all on verify_m7.jobs,verify_m7.signer from public,anon,authenticated,service_role;
create function verify_m7.invoke(action text default 'tick') returns int language plpgsql security invoker set search_path=verify_m7,pg_catalog as $$
declare ts text; mac text; code int;
begin
 if action not in ('tick','init','probe','test') then raise exception 'invalid action'; end if;
 ts:=floor(extract(epoch from clock_timestamp()))::bigint::text;
 select encode(extensions.hmac(ts||'.'||action,decrypted_secret,'sha256'),'hex') into strict mac
   from vault.decrypted_secrets where name='verify_m7_worker_auth';
 perform verify_m7.http_set_curlopt('CURLOPT_TIMEOUT_MS','25000');
 select status into code from verify_m7.http(('POST','https://pbqhfqnolomcdloreqjv.supabase.co/functions/v1/verify-m7-worker',
  array[verify_m7.http_header('x-verify-time',ts),verify_m7.http_header('x-verify-auth',mac)],
  'text/plain',action)::verify_m7.http_request);
 return code;
end $$;
create function verify_m7.run_due() returns void language plpgsql security invoker set search_path='' as $$
begin
 if exists(select from verify_m7.jobs where state in ('pending','refunding')) then
   if verify_m7.invoke('tick') is distinct from 204 then raise exception 'M7_WORKER_UNAVAILABLE'; end if;
 end if;
end $$;
revoke execute on all functions in schema verify_m7 from public,anon,authenticated,service_role;
select cron.schedule('verify-m7-test-settlement','* * * * *','select verify_m7.run_due()');
