import { acceptance } from '../usage/acceptance.mjs';
import { dispatch, reconcile, stripeTest } from '../usage/meter.mjs';
import { sample } from '../usage/sample.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { operator, agents, sandboxWorker } from '../usage/service.mjs';
import { quote, policy } from '../usage/policy.mjs';

test('pilot-1 billing matrix and fail-closed routing', () => {
  assert.equal(policy.version, 'pilot-1');
  for (const [route, cents] of Object.entries({ pro: 0, metered: 50, direct: 200 }))
    assert.deepEqual(quote(route), { route, cents, version: 'pilot-1', currency: 'USD' });
  for (const route of ['unknown', 'suspended', null, 'time_out', 'toString'])
    assert.throws(() => quote(route), /BILLING_UNAVAILABLE/);
});
const port = process.env.VERIFY_BILLING_TEST_PORT;
test('pilot billing in isolated PostgreSQL', { skip: !port }, async (t) => {
  assert.match(port, /^\d+$/);
  const db = postgres({
    host: '127.0.0.1',
    port: Number(port),
    user: 'postgres',
    password: 'verify_test',
    database: 'postgres',
    max: 15,
    onnotice: () => {},
  });
  const migration = async (name) => {
    const conn = await db.reserve();
    try {
      await conn.unsafe(
        readFileSync(new URL('../usage/' + name + '.sql', import.meta.url), 'utf8'),
      );
    } finally {
      conn.release();
    }
  };
  t.after(() => db.end());
  await migration('up');
  const admin = operator(db),
    api = agents(db);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const work = sandboxWorker(db, privateKey);
  const request = (result = 'MATCH') => ({
    operation: randomUUID(),
    digest: 'a'.repeat(64),
    result,
  });
  const newAgent = async (account, perCall = 200, daily = 1000) => {
    const agent = await admin.agent(account, { perCall, daily });
    return { account, agent, ...(await admin.issue(agent, 'issue', 3600)) };
  };
  let seq = 0;
  const setup = async (
    route = 'metered',
    monthly = 2500,
    perCall = 200,
    daily = 1000,
    proAccess = route === 'pro' ? 'included' : 'excluded',
  ) =>
    newAgent(
      await admin.enroll({ customer: 'cus_Test' + ++seq, route, monthly, proAccess }),
      perCall,
      daily,
    );
  await t.test('10 concurrent calls share $1 across two agents, only two admitted', async () => {
    const a = await setup('metered', 100),
      b = await newAgent(a.account);
    const calls = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => api.reserve(i % 2 ? a.token : b.token, request())),
    );
    assert.equal(calls.filter((x) => x.status === 'fulfilled').length, 2);
    assert.equal(calls.filter((x) => x.reason?.message === 'MONTH_LIMIT').length, 8);
    const [row] =
      await db`select count(*)::int as reservations,sum(cents)::int as held_cents from verify_usage.operations where account=${a.account}`;
    assert.deepEqual({ ...row }, { reservations: 2, held_cents: 100 });
    t.diagnostic(JSON.stringify({ ...row, denied: 8 }));
  });
  await t.test(
    '100 replays return one durable, signed BLOCK receipt, one record and one issuance',
    async () => {
      const a = await setup(),
        r = request('BLOCK');
      assert.equal((await api.reserve(a.token, r)).state, 'reserved');
      const receipts = await Promise.all(
        Array.from({ length: 10 }, () => work(a.account, r.operation, 'complete')),
      );
      const first = receipts[0];
      for (const item of receipts) assert.deepEqual(item, first);
      assert.ok(
        verify(
          null,
          Buffer.from(first.receipt.payload),
          publicKey,
          Buffer.from(first.receipt.signature, 'base64'),
        ),
      );
      assert.equal(JSON.parse(first.receipt.payload).test, true);
      for (const x of await Promise.all(Array.from({ length: 100 }, () => api.reserve(a.token, r))))
        assert.deepEqual(x, first);
      const [row] =
        await db`select count(*)::int as records,count(receipt_id)::int as receipts,sum(cents)::int as issued_cents from verify_usage.operations where account=${a.account}`;
      assert.deepEqual({ ...row }, { records: 1, receipts: 1, issued_cents: 50 });
      t.diagnostic(JSON.stringify({ ...row, retries: 100 }));
      const states =
        await db`select state from verify_usage.transitions where account=${a.account} order by seq`;
      assert.deepEqual(
        states.map((x) => x.state),
        ['reserved', 'issued'],
      );
      for (const diff of [{ digest: 'f'.repeat(64) }, { result: 'MATCH' }])
        await assert.rejects(api.reserve(a.token, { ...r, ...diff }), /CONFLICT/);
    },
  );
  await t.test('credential scope, rotation, expiry, revocation and tenant isolation', async () => {
    const a = await setup(),
      b = await setup(),
      c = await newAgent(a.account),
      r = request();
    await api.reserve(a.token, r);
    const read = await admin.issue(a.agent, 'read', 300);
    await api.read(read.token, r.operation);
    await assert.rejects(api.reserve(read.token, r), /DENIED/);
    for (const other of [b, c])
      await assert.rejects(api.read(other.token, r.operation), /NOT_FOUND/);
    await assert.rejects(api.reserve(c.token, r), /NOT_FOUND/);
    await assert.rejects(
      api.reserve(a.token, { ...r, cents: 1, account: b.account, route: 'pro' }),
    );
    const rotated = await admin.issue(a.agent, 'issue', 300);
    await admin.revoke(a.fingerprint);
    await assert.rejects(api.reserve(a.token, request()), /DENIED/);
    await api.read(rotated.token, r.operation);
    await db`update verify_usage.credentials set expires=now() where digest=${rotated.fingerprint}`;
    await assert.rejects(api.read(rotated.token, r.operation), /DENIED/);
    await assert.rejects(api.price('invalid'), /DENIED/);
    assert.equal(Object.hasOwn(api, 'issue'), false);
  });
  await t.test(
    'Pro included, quotes free, unavailable rights never fall back to paid',
    async () => {
      const a = await setup('pro', 0, 0, 0),
        r = request();
      assert.equal((await api.price(a.token)).cents, 0);
      await api.reserve(a.token, r);
      assert.equal((await work(a.account, r.operation, 'complete')).cents, 0);
      const included = await setup('direct', 0, 0, 0, 'included');
      assert.equal((await api.reserve(included.token, request())).route, 'pro');
      const unavailable = await setup('metered', 2500, 200, 1000, 'unavailable');
      await assert.rejects(api.reserve(unavailable.token, request()), /BILLING_UNAVAILABLE/);
      for (const route of ['unknown', 'suspended']) {
        const b = await setup(route);
        await assert.rejects(api.reserve(b.token, request()), /BILLING_UNAVAILABLE/);
      }
    },
  );
  await t.test('call, day, month and expired holds. Failure releases only once', async () => {
    const a = await setup('metered', 100, 50, 50),
      r = request(),
      b = await newAgent(a.account, 49);
    await assert.rejects(api.reserve(b.token, r), /CALL_LIMIT/);
    await api.reserve(a.token, r);
    await assert.rejects(api.reserve(a.token, request()), /DAY_LIMIT/);
    await work(a.account, r.operation, 'failed');
    assert.equal((await work(a.account, r.operation, 'complete')).state, 'failed');
    const next = request();
    await api.reserve(a.token, next);
    await db`update verify_usage.operations set deadline=now() where operation=${next.operation}`;
    assert.equal((await api.read(a.token, next.operation)).state, 'failed');
    const ok = request();
    await api.reserve(a.token, ok);
    await work(a.account, ok.operation, 'complete');
    await assert.rejects(api.reserve(a.token, request()), /DAY_LIMIT/);
    await db`update verify_usage.operations set settled=now()-interval '32 days' where operation=${ok.operation}`;
    await api.reserve(a.token, request());
  });
  await t.test('unknown payment survives expiry, cannot double settle or reuse proof', async () => {
    const a = await setup('direct', 400),
      r = request(),
      s = request(),
      ref = 'sim_attempt1';
    await api.reserve(a.token, r);
    await assert.rejects(work(a.account, r.operation, 'complete'), /INVALID_TRANSITION/);
    await work(a.account, r.operation, 'attempt', ref);
    await db`update verify_usage.operations set deadline=now()-interval '2 days' where operation=${r.operation}`;
    assert.equal((await work(a.account, r.operation, 'unknown', ref)).state, 'pending');
    const queue = await admin.reviewQueue();
    assert.equal(queue.length, 1);
    assert.equal(queue[0].review_by - queue[0].attempted, 86400000);
    await api.reserve(a.token, s);
    await assert.rejects(api.reserve(a.token, request()), /MONTH_LIMIT/);
    await assert.rejects(work(a.account, r.operation, 'paid', 'sim_other'), /REFERENCE_MISMATCH/);
    await assert.rejects(work(a.account, s.operation, 'attempt', ref), { code: '23505' });
    const paid = await work(a.account, r.operation, 'paid', ref);
    assert.equal(paid.state, 'issued');
    assert.equal((await admin.reviewQueue()).length, 0);
    assert.deepEqual(await work(a.account, r.operation, 'paid', ref), paid);
    await work(a.account, s.operation, 'attempt', 'sim_2');
    assert.equal((await work(a.account, s.operation, 'refunded', 'sim_2')).state, 'refunded');
    await api.reserve(a.token, request());
  });
  await t.test('direct pilot cap spans agents and suspension blocks new work', async () => {
    const a = await setup('direct'),
      b = await newAgent(a.account);
    for (let n = 0; n < 5; n++) await api.reserve(a.token, request());
    await assert.rejects(api.reserve(b.token, request()), /PILOT_LIMIT/);
    await admin.suspend(a.account);
    await assert.rejects(api.reserve(b.token, request()), /BILLING_UNAVAILABLE/);
  });
  await t.test('tokens are hashed, policy ceilings enforced, data stays private', async () => {
    const a = await setup();
    const [stored] = await db`select * from verify_usage.credentials where agent=${a.agent}`;
    assert.equal(stored.digest, a.fingerprint);
    assert.ok(!JSON.stringify(stored).includes(a.token));
    await assert.rejects(admin.agent(a.account, { perCall: 201, daily: 1000 }));
    await assert.rejects(admin.agent(a.account, { perCall: 50, daily: 1001 }));
    await assert.rejects(admin.issue(a.agent, 'admin', 100));
    await assert.rejects(admin.issue(a.agent, 'issue', 0));
    await assert.rejects(setup('metered', 2501));
    await assert.rejects(api.reserve(a.token, { ...request(), rawReport: 'private' }));
    await db.begin(async (tx) => {
      await tx.unsafe('create role usage_test_reader nologin');
      const [acl] =
        await tx`select has_schema_privilege('usage_test_reader','verify_usage','usage') as allowed`;
      assert.equal(acl.allowed, false);
      await tx.unsafe('drop role usage_test_reader');
    });
  });
  await t.test(
    'concurrent identical requests create one hold and spend is stable across token rotation',
    async () => {
      const a = await setup('metered', 2500, 50, 50),
        r = request();
      const results = await Promise.all(Array.from({ length: 10 }, () => api.reserve(a.token, r)));
      for (const result of results) assert.deepEqual(result, results[0]);
      const rotated = await admin.issue(a.agent, 'issue', 300);
      await assert.rejects(api.reserve(rotated.token, request()), /DAY_LIMIT/);
      await admin.suspend(a.account);
      await assert.rejects(work(a.account, r.operation, 'complete'), /BILLING_UNAVAILABLE/);
      await work(a.account, r.operation, 'failed');
      assert.equal((await api.read(rotated.token, r.operation)).state, 'failed');
    },
  );
  await migration('meter-up');
  await t.test(
    'M3 synthetic CSV, lost response, Stripe timeout, one reconciled draft fixture',
    async () => {
      const customer = 'cus_M3';
      const evidence = await sample(db, customer, { privateKey, publicKey });
      assert.equal(evidence.result, 'BLOCK');
      const requests = [];
      const send = async (url, params) => {
        assert.equal(url, 'https://api.stripe.com/v1/billing/meter_events');
        const body = Object.fromEntries(params.body);
        assert.equal(params.headers['Idempotency-Key'], evidence.identifier);
        assert.equal(body.identifier, evidence.identifier);
        assert.deepEqual(Object.keys(body).sort(), [
          'event_name',
          'identifier',
          'payload[stripe_customer_id]',
          'payload[value]',
          'timestamp',
        ]);
        requests.push(body);
        if (requests.length === 1) throw Error('response lost');
        return Response.json({
          ...body,
          livemode: false,
          payload: { stripe_customer_id: customer, value: '1' },
        });
      };
      const publish = stripeTest('sk_test_fixture', send);
      assert.equal(await dispatch(db, publish, customer), 'queued');
      await db`update verify_usage.meter_outbox set due=now() where customer=${customer}`;
      const results = await Promise.all(
        Array.from({ length: 8 }, () => dispatch(db, publish, customer)),
      );
      assert.equal(results.filter((x) => x === 'accepted').length, 1);
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0], requests[1]);
      const subscription = 'sub_fixture',
        meter = 'mtr_fixture',
        price = 'price_fixture';
      const summary = { data: [{ meter, livemode: false, aggregated_value: 1 }], has_more: false };
      const invoice = {
        id: 'in_fixture',
        customer,
        status: 'draft',
        currency: 'usd',
        subtotal: 50,
        livemode: false,
        parent: { subscription_details: { subscription } },
        lines: {
          has_more: false,
          data: [{ quantity: 1, amount: 50, pricing: { price_details: { price } } }],
        },
      };
      const input = { customer, subscription, price, meter, summary, invoice };
      const totals = await reconcile(db, input);
      t.diagnostic(JSON.stringify({ source: 'local fixture', ...evidence, ...totals }));
      for (const diff of [
        { subtotal: 100 },
        { livemode: true },
        { customer: 'cus_wrong' },
        { status: 'paid' },
        { id: 'in_upcoming_42' },
      ])
        await assert.rejects(
          reconcile(db, { ...input, invoice: { ...invoice, ...diff } }),
          /M3_NOT_RECONCILED/,
        );
      await assert.rejects(
        reconcile(db, { ...input, summary: { ...summary, data: [] } }),
        /M3_NOT_RECONCILED/,
      );
    },
  );
  await t.test(
    'M3 no event for Pro, direct, failed work or reservations and atomic insert failure',
    async () => {
      for (const route of ['pro', 'direct', 'metered']) {
        const a = await setup(route),
          r = request();
        await api.reserve(a.token, r);
        if (route === 'direct') {
          await work(a.account, r.operation, 'attempt', 'sim_m3');
          await work(a.account, r.operation, 'paid', 'sim_m3');
        } else await work(a.account, r.operation, route === 'pro' ? 'complete' : 'failed');
      }
      const a = await setup(),
        r = request();
      await api.reserve(a.token, r);
      await db`update verify_usage.operations set version='unmapped' where operation=${r.operation}`;
      await assert.rejects(work(a.account, r.operation, 'complete'), /unmapped/);
      assert.equal((await api.read(a.token, r.operation)).state, 'reserved');
      assert.equal((await db`select count(*)::int as n from verify_usage.meter_outbox`)[0].n, 1);
    },
  );
  await t.test('M3 expired retries and permanent rejection require manual review', async () => {
    assert.throws(() => stripeTest('sk_live_rejected'), /SANDBOX_KEY_REQUIRED/);
    for (const customer of ['cus_Stale', 'cus_Invalid']) {
      await sample(db, customer, { privateKey, publicKey });
      if (customer === 'cus_Stale')
        await db`update verify_usage.meter_outbox set issued=issued-86400 where customer=${customer}`;
      let called = 0;
      const transport = stripeTest('sk_test_fixture', async () => {
        called++;
        return new Response(null, { status: 400 });
      });
      assert.equal(await dispatch(db, transport, customer), 'review');
      assert.equal(called, customer === 'cus_Stale' ? 0 : 1);
      assert.equal(await dispatch(db, transport, customer), 'idle');
    }
    // Remove only synthetic rejected fixtures before exercising guarded teardown.
    await db`delete from verify_usage.meter_outbox where state='review'`;
  });
  await t.test(
    'M3 sandbox runner with asynchronous provider fixtures and repeat invocation',
    async () => {
      let posted = 0,
        reads = 0,
        advanced = false;
      const product = 'prod_VnjfaANjfiHb1a';
      const api = async (path, body, key) => {
        if (body) assert.ok(key);
        const base = { livemode: false };
        if (path.startsWith('/v1/products/'))
          return { ...base, id: product, active: true, metadata: { pilot: 'verify_m3' } };
        if (path.includes('?limit=') || path.startsWith('/v1/prices?'))
          return { data: [], has_more: false };
        if (path === '/v1/billing/meters')
          return {
            ...base,
            id: 'mtr_fixture',
            status: 'active',
            default_aggregation: { formula: 'sum' },
            customer_mapping: { event_payload_key: 'stripe_customer_id' },
            value_settings: { event_payload_key: 'value' },
          };
        if (path === '/v1/prices')
          return {
            ...base,
            id: 'price_test',
            product,
            active: true,
            unit_amount: 50,
            currency: 'usd',
            recurring: {
              meter: 'mtr_fixture',
              usage_type: 'metered',
              interval: 'month',
              interval_count: 1,
            },
          };
        if (path === '/v1/test_helpers/test_clocks') return { id: 'clock_test' };
        if (path === '/v1/customers')
          return { ...base, id: 'cus_Clock', test_clock: body.test_clock };
        if (path === '/v1/subscriptions')
          return {
            ...base,
            id: 'sub_test',
            customer: body.customer,
            status: 'active',
            items: { data: [{ current_period_end: 2000000000 }] },
          };
        if (path === '/v1/billing/meter_events') {
          posted++;
          return { ...base, ...body, payload: { stripe_customer_id: 'cus_Clock', value: '1' } };
        }
        if (path.includes('/event_summaries?'))
          return {
            has_more: false,
            data: reads++ ? [{ ...base, meter: 'mtr_fixture', aggregated_value: 1 }] : [],
          };
        if (path.endsWith('/advance')) {
          advanced = true;
          return {};
        }
        if (path.endsWith('/clock_test'))
          return { status: 'ready', frozen_time: advanced ? 2000000030 : 1 };
        if (path.startsWith('/v1/invoices?') && advanced)
          return {
            has_more: false,
            data: [
              {
                ...base,
                id: 'in_clock',
                customer: 'cus_Clock',
                status: 'draft',
                currency: 'usd',
                subtotal: 50,
                subscription: 'sub_test',
                lines: {
                  has_more: false,
                  data: [{ price: { id: 'price_test' }, quantity: 1, amount: 50 }],
                },
              },
            ],
          };
        throw Error(path);
      };
      const first = await acceptance(db, api, async () => {});
      assert.equal(first.invoiceCents, 50);
      assert.deepEqual(await acceptance(db, api, async () => {}), first);
      assert.equal(posted, 1);
    },
  );
  await migration('recovery-up');
  await t.test('M4 two isolated teams, 100 units, 20 retries, 10 failures and recovery', async () => {
    const { record, comparePeriod, usagePage } = await import('../usage/recovery.mjs');
    const seen = new Set();
    const send = async (_, fields, key) => {
      seen.add(key);
      return { livemode:false, identifier:key, event_name:fields.event_name,
        payload:{stripe_customer_id:fields['payload[stripe_customer_id]'],value:'1'} };
    };
    let total=0;
    for (let team=0; team<2; team++) {
      const a=await setup(), account=a.account;
      const [{customer}]=await db`select customer from verify_usage.accounts where id=${account}`;
      const roster=[a,await newAgent(account),await newAgent(account)];
      const start=Math.floor(Date.now()/60000)*60, end=start+3600;
      const scope={account,customer,start,end,meter:'mtr_test',price:'price_test',subscription:'sub_'+team};
      for(let i=0;i<5;i++){
        const r=request();
        await api.reserve(a.token,r);
        await work(account,r.operation,'failed');
      }
      const requests=[];
      for(let i=0;i<50;i++){
        const r=request(), agent=roster[i%3];
        requests.push(r);
        await api.reserve(agent.token,r);
        const result=await work(account,r.operation,'complete');
        if(i<10)assert.deepEqual(await api.reserve(agent.token,r),result);
      }
      await assert.rejects(api.reserve(a.token,request()),/MONTH_LIMIT/);
      const page=await usagePage(api,a.token);
      assert.match(page,/17 signed receipts/);
      assert.match(page,/Team remaining this month \$0\.00/);
      assert.equal((page.match(/download=/g)||[]).length,17);
      assert.ok(!page.includes((await api.read(roster[1].token,requests[1].operation)).receipt.id));
      const [claim]=await db`update verify_usage.meter_outbox set state='sending',attempts=1,
        due=now()-interval '1 second' where account=${account} and operation=${requests[0].operation} returning identifier`;
      seen.add(claim.identifier); // provider committed, worker died before acknowledgement
      for(let i=0;i<50;i++)assert.equal(await dispatch(db,send,customer),'accepted');
      assert.equal(seen.size,50*(team+1));
      const summary={has_more:false,data:[{livemode:false,meter:scope.meter,start_time:start,end_time:end,aggregated_value:50}]};
      const invoice={id:'in_test'+team,customer,subscription:scope.subscription,livemode:false,status:'draft',
        currency:'usd',subtotal:2500,lines:{has_more:false,data:[{price:{id:scope.price},period:{start,end},quantity:50,amount:2500}]}};
      const check=(changes={})=>comparePeriod(db,scope,{summary,invoice,phase:'preflight',...changes});
      assert.equal((await check({invoice:null})).status,'quarantine');
      assert.equal((await check({invoice:{...invoice,subtotal:2550}})).status,'quarantine');
      assert.equal((await check({invoice:{...invoice,customer:'cus_Other'}})).status,'quarantine');
      assert.equal((await check({invoice:null,phase:'daily'})).status,'matched');
      if(team===0){
        const event=(kind,props)=>record(db,account,{event:'evt_'+kind,kind,customer,livemode:false,...props});
        const op={operation:requests[0].operation};
        await event('rejected',op);
        assert.deepEqual((await check()).reasons,['delivery']);
        await event('corrected',op);
        assert.equal(await event('corrected',op),'duplicate');
        await assert.rejects(event('corrected',{operation:requests[1].operation}),/REVIEW_REQUIRED/);
        await assert.rejects(event('failed',{invoice:invoice.id,livemode:true}));
        await event('failed',{invoice:invoice.id});
        assert.deepEqual((await check()).reasons,['unpaid']);
        await event('paid',{invoice:invoice.id});
        assert.equal(await event('failed',{invoice:invoice.id}),'duplicate');
        await event('credit',{...op,invoice:invoice.id,event:'cn_test'});
        assert.equal((await check()).creditCents,50);
      }
      const report=await check();
      assert.equal(report.status,'matched');
      total+=report.invoiceCents;
      t.diagnostic(JSON.stringify(report));
      await admin.revoke(a.fingerprint);
      await assert.rejects(usagePage(api,a.token),/DENIED/);
    }
    assert.equal(total,5000);
    const p=await setup('pro'), r=request();
    await api.reserve(p.token,r);
    await work(p.account,r.operation,'complete');
    assert.equal((await api.usage(p.token)).estimatedCents,0);
    assert.equal((await db`select * from verify_usage.meter_outbox where account=${p.account}`).length,0);
    const b=await setup();
    const [{customer}]=await db`select customer from verify_usage.accounts where id=${b.account}`;
    const change=(kind,invoice,event)=>record(db,b.account,{kind,invoice,event,customer,livemode:false});
    await change('failed','in_first','evt_first');
    await change('paid','in_other','evt_other');
    await assert.rejects(api.reserve(b.token,request()),/PAYMENT_REQUIRED/);
    await change('paid','in_first','evt_restore');
    const next=request();
    await api.reserve(b.token,next);
    await work(b.account,next.operation,'failed');
  });
  await migration('recovery-down');
  await migration('meter-down');
  await migration('down');
  await migration('up');
  await migration('down');
  assert.equal((await db`select to_regnamespace('verify_usage') as schema`)[0].schema, null);
});
