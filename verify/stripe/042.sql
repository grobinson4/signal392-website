-- Apply after sandbox.sql. Existing active subscriptions require payment history
-- backfill before cutover. The Verify sandbox had zero active grants at migration.
create table verify_private.paid_invoices (
 invoice_id text primary key,
 subscription_id text not null references verify_private.subscriptions,
 starts bigint not null, ends bigint not null check (ends > starts)
);
create index paid_invoice_period on verify_private.paid_invoices(subscription_id, ends);
-- Both sides can arrive before the invoice. Keep each signed fact independently.
create table verify_private.invoice_payments (
 payment_intent text primary key, invoice_id text not null
);
create index invoice_payments_invoice on verify_private.invoice_payments(invoice_id);
create table verify_private.full_refunds (
 payment_intent text primary key, refunded_at bigint not null
);
alter table verify_private.paid_invoices enable row level security;
alter table verify_private.invoice_payments enable row level security;
alter table verify_private.full_refunds enable row level security;
revoke all on verify_private.paid_invoices, verify_private.invoice_payments,
 verify_private.full_refunds from public, anon, authenticated, service_role;

create view verify_private.current_grants with (security_invoker=true) as
 select s.* from verify_private.subscriptions s
 where state='active' and paid and not revoked and period_end>extract(epoch from now())
 and exists (
   select 1 from verify_private.paid_invoices i
   join verify_private.invoice_payments p using(invoice_id)
   left join verify_private.full_refunds r using(payment_intent)
   where i.subscription_id=s.subscription_id and i.starts<=extract(epoch from now())
     and i.ends>=s.period_end and r.payment_intent is null
 );
revoke all on verify_private.current_grants from public, anon, authenticated, service_role;
