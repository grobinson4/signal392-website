import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, cpSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { billingServer, subscription } from '../billing.mjs';
import { requirePro, verifyReceipt, digest } from '../license.mjs';
import { signRelease, checkRelease } from '../release.mjs';
import { parseReport } from '../dashboard/report.mjs';

const base = resolve(import.meta.dirname, '..');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const product = {
  storeId: 1,
  productId: 2,
  variantId: 3,
  testMode: true,
  serviceOrigin: 'https://verify.example.org',
  publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
};
const meta = {
  store_id: 1,
  product_id: 2,
  variant_id: 3,
  order_item_id: 4,
  order_id: 5,
  customer_id: 6,
};
const key = 'SYNTHETIC_TEST',
  future = new Date(Date.now() + 86400000).toISOString(),
  past = '2020-01-01T00:00:00.000Z';
function provider(changes = {}, license = {}, valid = true) {
  return async (url, options) => {
    if (url.endsWith('/licenses/validate')) {
      assert.equal(options.body.toString(), 'license_key=' + key);
      assert.equal(options.headers.Authorization, undefined);
      return Response.json({
        valid,
        meta,
        license_key: { status: 'inactive', expires_at: null, ...license },
      });
    }
    assert.ok(url.endsWith('subscriptions?filter[order_item_id]=4'));
    assert.equal(options.headers.Authorization, 'Bearer PRIVATE');
    return Response.json({
      data: [
        { attributes: { ...meta, status: 'active', test_mode: true, renews_at: future, ...changes } },
      ],
    });
  };
}
test('purchase, trial and paid-through cancellation, expiry and revocation', async () => {
  const check = (...args) => subscription(key, product, 'PRIVATE', provider(...args));
  assert.equal((await check()).status, 'active');
  assert.equal((await check({ status: 'cancelled', ends_at: future })).status, 'cancelled');
  assert.equal((await check({ status: 'on_trial', trial_ends_at: future })).status, 'on_trial');
  for (const status of ['paused', 'expired', 'unpaid', 'past_due', 'unknown'])
    assert.equal(await check({ status }), null);
  for (const change of [
    { status: 'cancelled', ends_at: past },
    { renews_at: past },
    { order_id: 77 },
    { customer_id: 19 },
    { store_id: 7 },
    { variant_id: 77 },
    { test_mode: false },
  ])
    assert.equal(await check(change), null);
  assert.equal(await check({}, { expires_at: past }), null);
  assert.equal(await check({}, { status: 'disabled' }), null);
  assert.equal(await check({}, {}, false), null);
});
test('real HTTP service verifies nonce and product, signs digest, rejects replays and outages', async (t) => {
  let backend = provider();
  const server = billingServer({
    product,
    privateKey,
    origin: 'https://example.org',
    token: 'PRIVATE',
    request: (...args) => backend(...args),
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const local = 'http://127.0.0.1:' + server.address().port + '/v1/entitlement';
  const request = (_, opts) => fetch(local, opts);
  const hash = digest('test-report');
  const stamp = await requirePro(key, product, request, hash);
  assert.equal(verifyReceipt(stamp, product).reportHash, hash);
  assert.ok(!JSON.stringify(stamp).includes(key));
  assert.throws(() => verifyReceipt({ ...stamp, payload: stamp.payload + ' ' }, product));
  assert.throws(() => verifyReceipt(stamp, { ...product, testMode: false }));
  await assert.rejects(
    requirePro(key, product, async () => Response.json(stamp), hash),
    /REJECTED/,
  );
  assert.equal(
    (await fetch(local, { method: 'POST', headers: { origin: 'https://invalid.example' } })).status,
    403,
  );
  assert.equal((await fetch(local, { method: 'POST' })).status, 401);
  backend = provider({ status: 'unpaid' });
  await assert.rejects(requirePro(key, product, request), /REJECTED/);
  backend = async () => {
    throw Error('provider error');
  };
  await assert.rejects(requirePro(key, product, request), /UNAVAILABLE/);
  await assert.rejects(requirePro('', product, request), /REQUIRED/);
});
test('dashboard refuses incomplete, conflicting or falsely clean reports and discards raw keys', () => {
  const p = { type: 'policy', includeValues: true };
  const finding = {
    type: 'ORPHAN',
    side: 'target',
    key: ['private456'],
    value: 'private456',
    keyToken: 'f'.repeat(64),
  };
  const s = {
    type: 'summary',
    runId: randomUUID(),
    finishedAt: future,
    result: 'BLOCK',
    counts: { ORPHAN: 1 },
    details: 1,
    truncated: false,
    exceptions: 1,
    changedRows: 0,
    sourceRows: 11,
    targetRows: 11,
    toleratedFields: 0,
  };
  const lines = (...records) => records.map((v) => JSON.stringify(v)).join('\n');
  assert.ok(!JSON.stringify(parseReport(lines(p, finding, s))).includes('private456'));
  for (const file of [
    lines(p, finding),
    lines(p, s),
    lines(p, finding, { ...s, result: 'MATCH' }),
    lines(p, finding, { ...s, exceptions: 3 }),
  ])
    assert.throws(() => parseReport(file));
});
test('temporary signed release and CI gate reject altered files, unknown pins and incomplete runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [
    'release',
    'plugin',
    'dashboard',
    'offer.json',
    'package.json',
    'package-lock.json',
    'billing.mjs',
    'license.mjs',
    'ci.mjs',
    'release.mjs',
  ])
    cpSync(join(base, path), join(dir, path), { recursive: true });
  signRelease(dir, privateKey);
  const pin = digest(publicKey.export({ type: 'spki', format: 'der' }));
  assert.equal(checkRelease(dir, pin), pin);
  assert.throws(() => checkRelease(dir, 'untrusted'));
  const policy = join(dir, 'run.json'),
    output = join(dir, 'outputs');
  const env = {
    PATH: process.env.PATH,
    VERIFY_RELEASE_PIN: pin,
    SIGNAL392_VERIFY_POLICY: policy,
    SIGNAL392_VERIFY_REPORTS: dir,
    GITHUB_OUTPUT: output,
  };
  const gate = () => spawnSync(process.execPath, [join(dir, 'ci.mjs')], { env, encoding: 'utf8' });
  assert.equal(gate().status, 2);
  const csv = (file) => ({ kind: 'csv', file: join(base, 'examples', file + '.csv') });
  const configure = (name) =>
    writeFileSync(
      policy,
      JSON.stringify({
        source: csv('source'),
        target: csv(name),
        columns: ['id', 'amount'],
        keys: ['id'],
      }),
    );
  configure('target');
  assert.equal(gate().status, 1);
  configure('corrected');
  assert.equal(gate().status, 0);
  assert.match(readFileSync(output, 'utf8'), /decision=BLOCK.*decision=MATCH/s);
  appendFileSync(join(dir, 'plugin/verify.cjs'), ' ');
  assert.throws(() => checkRelease(dir, pin));
  assert.equal(gate().status, 2);
});
