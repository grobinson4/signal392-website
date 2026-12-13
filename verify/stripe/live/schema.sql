create schema verify_live;
revoke all on schema verify_live from public,anon,authenticated,service_role;
create table verify_live.stripe_events(
  id text primary key, kind text not null, created bigint not null, received timestamptz not null default now()
);
create table verify_live.subscriptions(
  subscription_id text primary key, customer_id text, license_hash text unique,
  state text not null default 'pending', period_end bigint not null default 0,
  paid boolean not null default false, cancelled boolean not null default false,
  last_change bigint not null default 0, last_payment bigint not null default 0,
  revoked boolean not null default false, updated timestamptz not null default now()
);
alter table verify_live.stripe_events enable row level security;
alter table verify_live.subscriptions enable row level security;
revoke all on verify_live.stripe_events, verify_live.subscriptions from public,anon,authenticated,service_role;
create table verify_live.paid_invoices (
 invoice_id text primary key,
 subscription_id text not null references verify_live.subscriptions,
 starts bigint not null, ends bigint not null check (ends > starts)
);
create index paid_invoice_period on verify_live.paid_invoices(subscription_id, ends);
create table verify_live.invoice_payments (
 payment_intent text primary key, invoice_id text not null
);
create index invoice_payments_invoice on verify_live.invoice_payments(invoice_id);
create table verify_live.full_refunds (
 payment_intent text primary key, refunded_at bigint not null
);
alter table verify_live.paid_invoices enable row level security;
alter table verify_live.invoice_payments enable row level security;
alter table verify_live.full_refunds enable row level security;
revoke all on verify_live.paid_invoices, verify_live.invoice_payments,
 verify_live.full_refunds from public, anon, authenticated, service_role;

create table verify_live.settings (
 singleton boolean primary key default true check(singleton), payment_link text check(payment_link ~ '^plink_[A-Za-z0-9]+$')
);
insert into verify_live.settings default values;
create table verify_live.disputes (
 id text primary key, payment_intent text not null, closed boolean not null, won boolean not null
);
create index disputed_payment on verify_live.disputes(payment_intent);
alter table verify_live.settings enable row level security;
alter table verify_live.disputes enable row level security;
revoke all on verify_live.settings,verify_live.disputes from public,anon,authenticated,service_role;
create view verify_live.current_grants with (security_invoker=true) as
 select s.* from verify_live.subscriptions s
 where state='active' and paid and not revoked and period_end>extract(epoch from now())
 and exists (
   select 1 from verify_live.paid_invoices i
   join verify_live.invoice_payments p using(invoice_id)
   left join verify_live.full_refunds r using(payment_intent)
   where i.subscription_id=s.subscription_id and i.starts<=extract(epoch from now())
     and i.ends>=s.period_end and r.payment_intent is null
     and not exists (select 1 from verify_live.disputes d where d.payment_intent=p.payment_intent and not d.won)
 );
revoke all on verify_live.current_grants from public, anon, authenticated, service_role;
