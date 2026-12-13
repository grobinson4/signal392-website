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
  await migration('down');
  await migration('up');
  await migration('down');
  assert.equal((await db`select to_regnamespace('verify_usage') as schema`)[0].schema, null);
});
