import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import postgres from 'postgres';
import offer from '../offer.json' with { type: 'json' };

// Fresh loopback PostgreSQL only. CREATE SCHEMA intentionally fails on an existing installation.
const port = process.env.VERIFY_BILLING_TEST_PORT;
test('Signed Stripe events against PostgreSQL', { skip: !port }, async (t) => {
  assert.match(port, /^\d+$/);
  const db = postgres({
    host: '127.0.0.1',
    port: Number(port),
    user: 'postgres',
    password: 'verify_test',
    database: 'postgres',
    prepare: false,
    onnotice: () => {},
  });
  // Close after schema cleanup.
  const read = (name) => readFileSync(new URL('../stripe/' + name, import.meta.url), 'utf8');
  await db.begin(async (tx) => {
    await tx.unsafe(`create schema verify_private; create schema vault;
 create role anon; create role authenticated; create role service_role;
 create view vault.decrypted_secrets as select 's392_stripe_test_webhook_v1' as name,'fixture' as decrypted_secret;
 create function verify_private.sign_payload(text,bytea) returns bytea language sql as 'select $2';`);
    await tx.unsafe(read('sandbox.sql'));
    await tx.unsafe(read('042.sql'));
  });
  t.after(async () => {
    await db.unsafe(
      'drop schema verify_private cascade; drop schema vault cascade; drop role anon,authenticated,service_role',
    );
    await db.end();
  });
  let handle;
  const { code } = await transform(read('index.ts').replace(/^import postgres .*$/m, ''), {
    loader: 'ts',
  });
  new Function('Deno', 'postgres', code)(
    { env: { get: () => '' }, serve: (f) => (handle = f) },
    () => db,
  );
  const now = Math.floor(Date.now() / 1000),
    end = now + 3600;
  let seq = 0;
  const key = (n) => 'svt_' + String(n).repeat(64);
  const hash = (n) => createHash('sha256').update(key(n)).digest('hex');
  async function send(type, obj, id = 'evt_' + ++seq, created = now) {
    const body = JSON.stringify({
      id,
      type,
      created,
      livemode: false,
      data: { object: { livemode: false, ...obj } },
    });
    const sig = createHmac('sha256', 'fixture')
      .update(now + '.' + body)
      .digest('hex');
    const res = await handle(
      new Request('https://example.com/stripe', {
        method: 'POST',
        body,
        headers: { 'stripe-signature': 't=' + now + ',v1=' + sig },
      }),
    );
    assert.equal(res.status, 200, type);
  }
  async function check(n, status = 200) {
    const res = await handle(
      new Request('https://example.com/v1/entitlement', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key(n) },
        body: JSON.stringify({ nonce: 'a'.repeat(48), reportHash: null }),
      }),
    );
    assert.equal(res.status, status);
    if (status === 200) return JSON.parse((await res.json()).payload);
  }
  const customer = 'cus_shared';
  const sub = (n, extra = {}, at = now) =>
    send(
      'customer.subscription.updated',
      {
        customer,
        id: 'sub_' + n,
        metadata: { verify_license: 's392_' + hash(n) },
        status: 'active',
        items: {
          data: [
            {
              quantity: 1,
              current_period_end: end,
              price: { id: offer.variantId, product: offer.productId },
            },
          ],
        },
        ...extra,
      },
      undefined,
      at,
    );
  const invoice = (n, i = n, until = end) =>
    send('invoice.paid', {
      id: 'in_' + i,
      customer,
      parent: { subscription_details: { subscription: 'sub_' + n } },
      status: 'paid',
      amount_paid: 2900,
      currency: 'usd',
      lines: {
        data: [
          {
            pricing: { price_details: { price: offer.variantId } },
            period: { start: until - 3600, end: until },
          },
        ],
      },
    });
  const link = (i) =>
    send('invoice_payment.paid', {
      invoice: 'in_' + i,
      status: 'paid',
      payment: { payment_intent: 'pi_' + i, type: 'payment_intent' },
    });
  const refund = (i, full = true) =>
    send(
      'charge.refunded',
      {
        customer,
        refunded: full,
        amount: 2900,
        amount_refunded: full ? 2900 : 500,
        payment_intent: 'pi_' + i,
      },
      'evt_refund' + i + full,
    );
  async function activate(n) {
    await sub(n);
    await invoice(n);
    await link(n);
    await check(n);
  }
  await t.test('CAT-01 full refund revokes only its own grant despite replay', async () => {
    await activate(1);
    await activate(2);
    await refund(1);
    await refund(1);
    await invoice(1);
    await check(2);
    await check(1, 403);
  });
  await t.test(
    'CAT-02 portal date, resumption, flag, cutoff and immediate cancellation',
    async () => {
      await activate(3);
      await sub(3, { cancel_at: end, cancel_at_period_end: false }, now + 1);
      const p = await check(3);
      assert.equal(p.status, 'cancelled');
      assert.equal(Date.parse(p.through), end * 1000);
      await sub(3, {}, now + 2);
      assert.equal((await check(3)).status, 'active');
      await sub(3, { cancel_at_period_end: true }, now + 3);
      assert.equal((await check(3)).status, 'cancelled');
      await sub(3, { cancel_at: now - 1 }, now + 4);
      await check(3, 403);
      await sub(3, { status: 'canceled' }, now + 5);
      await sub(3, {}, now + 6);
      await check(3, 403);
    },
  );
  await t.test(
    'refund before invoice or link and missing payment mapping fail closed',
    async () => {
      await refund(4);
      await invoice(4);
      await sub(4);
      await check(4, 403);
      await link(4);
      await check(4, 403);
    },
  );
  await t.test('partial and prior period refunds preserve a paid renewal', async () => {
    await activate(5);
    await refund(5, false);
    await check(5);
    await invoice(5, 6, now);
    await link(6);
    await refund(6);
    await check(5);
  });
});
