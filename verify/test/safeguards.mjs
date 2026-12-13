import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scratchCipher, verifyIsolation, verifyPermissions } from '../safeguards.mjs';
import { reconcile } from '../reconcile.mjs';
import { policy } from '../connectors.mjs';

test('authenticated encryption rejects modification, wrong context, wrong run and disposed keys', () => {
  const a = scratchCipher(),
    b = scratchCipher();
  const text = 'secret payload',
    sealed = a.seal('source:1', text);
  assert.equal(a.open('source:1', sealed), text);
  assert.notDeepEqual(a.seal('source:1', text), sealed);
  assert.notEqual(a.token('row', text), b.token('row', text));
  assert.notEqual(a.token('row', text), a.token('ref', text));
  assert.throws(() => a.open('target:1', sealed));
  assert.throws(() => b.open('source:1', sealed));
  sealed[14] ^= 1;
  assert.throws(() => a.open('source:1', sealed));
  a.dispose();
  b.dispose();
  assert.throws(() => a.seal('source:1', text), /KEY_DISPOSED/);
});

test('on-disk index, references and pending raw report contain no plaintext fixture values', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-encryption-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = 'UNIQUE-RAW-KEY-22117',
    parent = 'UNIQUE-PARENT-90112',
    secret = 'RESTRICTED-VALUE-883211';
  const save = (file, contents) => {
    const path = join(dir, file);
    writeFileSync(path, contents);
    return path;
  };
  const endpoint = (file, amount) => ({
    kind: 'csv',
    file: save(file, 'id,ref,value,amount\n' + [key, parent, secret, amount].join(',')),
  });
  const parents = save('parents.csv', 'code\n' + parent);
  const config = {
    source: endpoint('a.csv', 'badmoney'),
    target: endpoint('b.csv', '1.00'),
    keys: ['id'],
    columns: ['id', 'ref', 'value', 'amount'],
    tolerances: { amount: '0' },
    includeValues: true,
    references: [{ field: 'ref', parentField: 'code', source: parents, target: parents }],
  };
  let inspected = false;
  const report = await reconcile(config, dir, {
    throwIfAborted() {
      const temp = join(
        dir,
        readdirSync(dir).find((x) => x.startsWith('.verify-')),
      );
      for (const file of readdirSync(temp)) {
        const data = readFileSync(join(temp, file));
        if (data.length < 4096) continue;
        inspected = true;
        for (const value of [key, parent, secret, 'badmoney']) assert.ok(!data.includes(value));
      }
    },
  });
  assert.ok(inspected);
  assert.ok(readFileSync(join(dir, report.report), 'utf8').includes(key));
  assert.ok(!readdirSync(dir).some((f) => f.startsWith('.verify-')));
});

test('missing or ambiguous proof of isolation and access fails closed', async () => {
  for (const kind of ['postgres', 'sqlserver']) {
    for (const run of [
      async () => {},
      async (_, accept) => accept([0]),
      async (_, accept) => {
        accept([1]);
        accept([1]);
      },
    ]) {
      await assert.rejects(verifyIsolation(run, kind), /SNAPSHOT_REQUIRED/);
      await assert.rejects(
        verifyPermissions(run, kind, { schema: 'dbo', table: 'a' }),
        /SELECT_ONLY_REQUIRED/,
      );
    }
  }
});
test('database pairs require an explicit snapshot marker on both sides', () => {
  const sample = JSON.parse(readFileSync(new URL('../examples/database-policy.json', import.meta.url)));
  policy.parse(sample);
  delete sample.target.watermark;
  assert.throws(() => policy.parse(sample));
});
