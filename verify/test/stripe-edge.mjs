import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import postgres from 'postgres';
import sandbox from '../stripe/sandbox.json' with { type: 'json' };

// Fresh loopback PostgreSQL only. CREATE SCHEMA intentionally fails on an existing installation.
const port = process.env.VERIFY_BILLING_TEST_PORT;
for (const live of [false, true])
  test(
    'Signed Stripe events against PostgreSQL ' + (live ? 'production fixtures' : 'sandbox'),
    { skip: !port },
    async (t) => {
      const offer = live
        ? { productId: 'prod_VniZgUICPHmA1c', variantId: 'price_1Um78kPGi2RlHkFGs74diW0W' }
        : sandbox;
      const secretName = live ? 's392_stripe_live_webhook_v1' : 's392_stripe_test_webhook_v1';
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
 create view vault.decrypted_secrets as select '${secretName}' as name,'fixture' as decrypted_secret;
 create function verify_private.sign_payload(text,bytea) returns bytea language sql as 'select $2';`);
        if (live) {
          await tx.unsafe(read('live/schema.sql'));
          await tx`update verify_live.settings set payment_link='plink_fixture'`;
          return;
        }
        await tx.unsafe(read('sandbox.sql'));
        await tx.unsafe(read('042.sql'));
      });
      t.after(async () => {
        await db.unsafe(
          'drop schema if exists verify_live cascade;drop schema verify_private cascade; drop schema vault cascade; drop role anon,authenticated,service_role',
        );
        await db.end();
      });
      let handle;
      const { code } = await transform(
        read(live ? 'live/index.ts' : 'index.ts').replace(/^import postgres .*$/m, ''),
        {
          loader: 'ts',
        },
      );
      new Function('Deno', 'postgres', code)(
        { env: { get: () => '' }, serve: (f) => (handle = f) },
        () => db,
      );
      const now = Math.floor(Date.now() / 1000),
        end = now + 3600;
      let seq = 0;
      const key = (n) => (live ? 'svl_' : 'svt_') + String(n).repeat(64);
      const hash = (n) => createHash('sha256').update(key(n)).digest('hex');
      async function send(type, obj, id = 'evt_' + ++seq, created = now) {
        const body = JSON.stringify({
          id,
          type,
          created,
          livemode: live,
          data: { object: { livemode: live, ...obj } },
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
        if (status === 200) {
          const payload = JSON.parse((await res.json()).payload);
          assert.equal(payload.test, !live);
          return payload;
        }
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
                period: { start: Math.min(now, until - 3600), end: until },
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
      const bind = (n) =>
        send('checkout.session.completed', {
          customer,
          subscription: 'sub_' + n,
          payment_link: 'plink_fixture',
          payment_status: 'paid',
          mode: 'subscription',
          client_reference_id: 's392_' + hash(n),
        });
      async function activate(n) {
        if (live) await bind(n);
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
          if (live) await bind(4);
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

      if (live)
        await t.test(
          'production requires checkout binding and handles failed renewal, recovery and disputes',
          async () => {
            await sub(7);
            await invoice(7);
            await link(7);
            await check(7, 403);
            await bind(7);
            await check(7);
            await send('invoice.payment_failed', {
              customer,
              subscription: 'sub_7',
              status: 'open',
            });
            await check(7, 403);
            await invoice(7);
            await check(7);
            const d = { id: 'dp_fixture', payment_intent: 'pi_7' };
            await send('charge.dispute.created', d);
            await check(7, 403);
            await send('charge.dispute.closed', { ...d, status: 'won' });
            await send('charge.dispute.created', d);
            await check(7);
            await sub(
              7,
              {
                current_period_end: end + 3600,
                items: {
                  data: [
                    {
                      quantity: 1,
                      current_period_end: end + 3600,
                      price: { id: offer.variantId, product: offer.productId },
                    },
                  ],
                },
              },
              now + 1,
            );
            await check(7, 403);
            await invoice(7, 8, end + 3600);
            await link(8);
            await check(7);
          },
        );
    },
  );
