-- Run once in the dedicated Verify project after private key provisioning.
create table verify_private.stripe_events(
  id text primary key, kind text not null, created bigint not null, received timestamptz not null default now()
);
create table verify_private.subscriptions(
  subscription_id text primary key, customer_id text, license_hash text unique,
  state text not null default 'pending', period_end bigint not null default 0,
  paid boolean not null default false, cancelled boolean not null default false,
  last_change bigint not null default 0, last_payment bigint not null default 0,
  revoked boolean not null default false, updated timestamptz not null default now()
);
alter table verify_private.stripe_events enable row level security;
alter table verify_private.subscriptions enable row level security;
revoke all on verify_private.stripe_events, verify_private.subscriptions from public,anon,authenticated,service_role;
