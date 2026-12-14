// Explicit sandbox integration. Never invoked from release CI or the MCP runtime.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { stripeTest, eventName, dispatch, reconcile } from './meter.mjs';
import { sample } from './sample.mjs';

const product = 'prod_VnjfaANjfiHb1a';
function check(value, reason) {
  if (!value) throw Error(reason);
}
async function poll(read, ok, pause) {
  for (let i = 0; i < 36; i++) {
    const value = await read();
    if (ok(value)) return value;
    await pause(5000);
  }
  throw Error('STRIPE_PENDING');
}
export async function acceptance(db, api, pause = sleep) {
  const p = await api('/v1/products/' + product);
  check(
    p.id === product && p.active && p.livemode === false && p.metadata?.pilot === 'verify_m3',
    'WRONG_SANDBOX',
  );
  const meters = await api('/v1/billing/meters?limit=100');
  check(!meters.has_more, 'REVIEW_METER_PAGINATION');
  const meter =
    meters.data.find((x) => x.event_name === eventName) ??
    (await api(
      '/v1/billing/meters',
      {
        display_name: 'Signal392 Verify signed receipts',
        event_name: eventName,
        'default_aggregation[formula]': 'sum',
        'customer_mapping[type]': 'by_id',
        'customer_mapping[event_payload_key]': 'stripe_customer_id',
        'value_settings[event_payload_key]': 'value',
      },
      'verify_m3_sum_v1',
    ));
  check(
    meter.livemode === false &&
      meter.status === 'active' &&
      meter.default_aggregation?.formula === 'sum' &&
      !meter.event_time_window &&
      meter.customer_mapping?.event_payload_key === 'stripe_customer_id' &&
      meter.value_settings?.event_payload_key === 'value',
    'BAD_METER',
  );
  const prices = await api('/v1/prices?active=true&limit=100&product=' + product);
  check(!prices.has_more, 'REVIEW_PRICE_PAGINATION');
  const price =
    prices.data.find((x) => x.recurring?.meter === meter.id) ??
    (await api(
      '/v1/prices',
      {
        product,
        currency: 'usd',
        unit_amount: '50',
        'recurring[interval]': 'month',
        'recurring[usage_type]': 'metered',
        'recurring[meter]': meter.id,
      },
      'verify_m3_price_' + meter.id,
    ));
  check(
    price.livemode === false &&
      price.active &&
      price.product === product &&
      price.unit_amount === 50 &&
      price.currency === 'usd' &&
      price.recurring?.meter === meter.id &&
      price.recurring.usage_type === 'metered' &&
      price.recurring.interval === 'month' &&
      price.recurring.interval_count === 1,
    'BAD_PRICE',
  );

  // One test clock and synthetic customer per test DB. A persisted seed keeps retries stable.
  await db`insert into verify_usage.m3_run values(true,${randomUUID()},floor(extract(epoch from now()))::bigint-60) on conflict do nothing`;
  const [run] = await db`select * from verify_usage.m3_run`;
  check(Date.now() / 1000 - Number(run.frozen) < 82800, 'REVIEW_STALE_SIMULATION');
  const create = (path, body, name) => api('/v1/' + path, body, run.run + '_' + name);
  const clock = await create(
    'test_helpers/test_clocks',
    { name: 'Verify M3 draft only', frozen_time: String(run.frozen) },
    'clock',
  );
  const customer = await create(
    'customers',
    { name: 'Verify M3 clocked team', test_clock: clock.id, 'metadata[pilot]': 'verify_m3' },
    'team',
  );
  check(customer.livemode === false && customer.test_clock === clock.id, 'BAD_CUSTOMER');
  const sub = await create(
    'subscriptions',
    {
      customer: customer.id,
      'items[0][price]': price.id,
      'billing_mode[type]': 'flexible',
      'automatic_tax[enabled]': 'false',
      'metadata[pilot]': 'verify_m3',
    },
    'subscription',
  );
  const end = sub.items?.data?.[0]?.current_period_end;
  check(
    sub.livemode === false &&
      sub.customer === customer.id &&
      sub.status === 'active' &&
      Number.isSafeInteger(end),
    'BAD_SUBSCRIPTION',
  );
  const [prior] =
    await db`select o.receipt_id as receipt,m.identifier,o.result from verify_usage.operations o
    join verify_usage.meter_outbox m using(account,operation) where m.customer=${customer.id}`;
  const evidence = prior ?? (await sample(db, customer.id, generateKeyPairSync('ed25519')));
  await poll(
    async () => {
      await dispatch(db, api, customer.id);
      const [event] =
        await db`select state from verify_usage.meter_outbox where identifier=${evidence.identifier}`;
      check(event.state !== 'review', 'METER_REVIEW_REQUIRED');
      return event.state;
    },
    (x) => x === 'accepted',
    pause,
  );
  const start = Math.floor(Number(run.frozen) / 60) * 60;
  const summary = await poll(
    () =>
      api(
        '/v1/billing/meters/' +
          meter.id +
          '/event_summaries?customer=' +
          customer.id +
          '&start_time=' +
          start +
          '&end_time=' +
          endTime(),
      ),
    (s) => s.data.length > 0 && s.data[0].aggregated_value > 0,
    pause,
  );
  check(summary.data[0].aggregated_value === 1, 'STOP_UNEXPECTED_USAGE');
  const base = 'test_helpers/test_clocks/' + clock.id;
  const current = await api('/v1/' + base);
  if (current.status === 'ready' && current.frozen_time < end)
    await create(base + '/advance', { frozen_time: String(end + 30) }, 'advance');
  await poll(
    () => api('/v1/' + base),
    (x) => x.status === 'ready' && x.frozen_time >= end,
    pause,
  );
  const invoices = await poll(
    () => api('/v1/invoices?customer=' + customer.id + '&subscription=' + sub.id + '&status=draft'),
    (x) => x.data.length > 0,
    pause,
  );
  check(invoices.data.length === 1 && !invoices.has_more, 'REVIEW_INVOICES');
  const invoice = invoices.data[0];
  const totals = await reconcile(db, {
    customer: customer.id,
    subscription: sub.id,
    price: price.id,
    meter: meter.id,
    summary,
    invoice,
  });
  return {
    sandbox: true,
    ...evidence,
    ...totals,
    invoice: invoice.id.slice(-8),
    status: invoice.status,
  };
}
function endTime() {
  return (Math.floor(Date.now() / 60000) + 1) * 60;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = process.env.VERIFY_BILLING_TEST_PORT;
  check(/^\d+$/.test(port), 'LOCAL_TEST_PORT_REQUIRED');
  const api = stripeTest(process.env.VERIFY_M3_STRIPE_TEST_KEY);
  const db = postgres({
    host: '127.0.0.1',
    port: Number(port),
    database: 'postgres',
    user: 'postgres',
    password: 'verify_test',
    onnotice: () => {},
  });
  try {
    console.log(await acceptance(db, api));
  } finally {
    await db.end();
  }
}
