// Private sandbox publisher. No live endpoints, bearer credentials or receipt data in logs.
import { setTimeout as sleep } from 'node:timers/promises';
export const eventName = 'verify_receipt_issued';
export function stripeTest(key, send = fetch) {
  if (!/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)) throw Error('SANDBOX_KEY_REQUIRED');
  return async (path, fields, identifier) => {
    if (!/^\/v1\/[a-zA-Z0-9_/?=&%-]+$/.test(path) &&
        !(!fields && /^\/v2\/core\/events\?object_id=mtr_test_[A-Za-z0-9]+$/.test(path)))
      throw Error('BAD_PATH');
    const headers = { Authorization: 'Bearer ' + key, 'Stripe-Version': '2026-11-18.endive' };
    if (fields) {
      if (!identifier) throw Error('IDEMPOTENCY_REQUIRED');
      headers['Idempotency-Key'] = identifier;
    }
    const response = await send('https://api.stripe.com' + path, {
      method: fields ? 'POST' : 'GET',
      headers,
      body: fields ? new URLSearchParams(fields) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      const e = Error('STRIPE_HTTP_' + response.status);
      e.permanent = response.status < 500 && ![408, 409, 429].includes(response.status);
      throw e;
    }
    const result = await response.json();
    if (result.livemode === true) throw Object.assign(Error('LIVE_RESPONSE'), { permanent: true });
    return result;
  };
}
export function eventFields(row) {
  return {
    event_name: eventName,
    identifier: row.identifier,
    timestamp: String(row.issued),
    'payload[stripe_customer_id]': row.customer,
    'payload[value]': '1',
  };
}

// Claim in one statement, then do network I/O outside the transaction. A crashed
// publisher loses its lease. Its replacement reuses both Stripe deduplication keys.
export async function dispatch(db, request, customer) {
  if (!/^cus_[A-Za-z0-9]+$/.test(customer)) throw Error('CUSTOMER_REQUIRED');
  const [row] = await db`with next as (
    select identifier from verify_usage.meter_outbox where customer=${customer}
    and state in ('queued','sending') and due<=clock_timestamp()
    order by due,identifier limit 1 for update skip locked)
    update verify_usage.meter_outbox m set attempts=attempts+1,
      state=case when issued<=extract(epoch from now())-82800 or attempts>=10 then 'review' else 'sending' end,
      due=clock_timestamp()+interval '60 seconds'
    from next where m.identifier=next.identifier returning m.*`;
  if (!row) return 'idle';
  if (row.state === 'review') return 'review';
  let status;
  try {
    const result = await request('/v1/billing/meter_events', eventFields(row), row.identifier);
    status =
      result.livemode === false &&
      result.identifier === row.identifier &&
      result.event_name === eventName &&
      result.payload?.stripe_customer_id === row.customer &&
      String(result.payload?.value) === '1'
        ? 'accepted'
        : 'review';
  } catch (err) {
    status = err.permanent || row.attempts >= 10 ? 'review' : 'queued';
  }
  const [saved] = await db`update verify_usage.meter_outbox set state=${status},
    accepted=case when ${status}::text='accepted' then clock_timestamp() else null end,
    due=clock_timestamp()+${Math.min(600, 2 ** row.attempts)} * interval '1 second'
    where identifier=${row.identifier} and attempts=${row.attempts} and state='sending' returning state`;
  return saved?.state ?? 'superseded';
}

export async function runWorker(db, request, customer, signal) {
  while (!signal.aborted) {
    const status = await dispatch(db, request, customer);
    if (status === 'review') throw Error('METER_REVIEW_REQUIRED');
    if (status === 'idle')
      await sleep(1000, undefined, { signal }).catch((e) => {
        if (!signal.aborted) throw e;
      });
  }
}

// Strict M3 acceptance: one fresh synthetic account, one monthly price, no other invoice items.
export async function reconcile(db, { customer, subscription, price, meter, summary, invoice }) {
  const [ledger] = await db`select count(*)::int as units,sum(o.cents)::int as cents,
    count(m.accepted)::int as accepted from verify_usage.operations o
    join verify_usage.accounts a on a.id=o.account
    left join verify_usage.meter_outbox m using(account,operation)
    where a.customer=${customer} and o.state='issued' and o.route='metered'`;
  const line = invoice.lines?.data?.[0];
  const total = summary.data?.[0];
  if (
    ledger.units !== 1 ||
    ledger.accepted !== 1 ||
    ledger.cents !== 50 ||
    summary.has_more !== false ||
    summary.data.length !== 1 ||
    total.meter !== meter ||
    total.livemode !== false ||
    total.aggregated_value !== 1 ||
    invoice.livemode !== false ||
    invoice.status !== 'draft' ||
    !/^in_(?!upcoming)/.test(invoice.id) ||
    invoice.customer !== customer ||
    (invoice.parent?.subscription_details?.subscription ?? invoice.subscription) !== subscription ||
    invoice.currency !== 'usd' ||
    invoice.subtotal !== 50 ||
    invoice.lines.has_more !== false ||
    invoice.lines.data.length !== 1 ||
    (line.pricing?.price_details?.price ?? line.price?.id) !== price ||
    line.quantity !== 1 ||
    line.amount !== 50
  )
    throw Error('M3_NOT_RECONCILED');
  return {
    units: ledger.units,
    accepted: ledger.accepted,
    ledgerCents: ledger.cents,
    meterUnits: total.aggregated_value,
    invoiceCents: invoice.subtotal,
  };
}
