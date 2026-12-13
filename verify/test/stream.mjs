import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { Request } from 'tedious';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { select, sqlServer, policy } from '../connectors.mjs';
import { reconcile } from '../reconcile.mjs';

function setup(t, left, right) {
  const dir = mkdtempSync(join(tmpdir(), 's392-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name, data) => {
    const path = join(dir, name);
    writeFileSync(path, data);
    return path;
  };
  const endpoint = (side, data) => ({
    kind: 'csv',
    file: file(side + '.csv', 'id,amount,account\n' + data),
  });
  const p = {
    source: endpoint('a', left),
    target: endpoint('b', right),
    keys: ['id'],
    columns: ['id', 'amount', 'account'],
    tolerances: { amount: '0.01' },
  };
  const parent = file('parents.csv', 'code\nP1\nP2\n');
  p.references = [{ field: 'account', parentField: 'code', source: parent, target: parent }];
  const lines = (r) => readFileSync(join(dir, r.report), 'utf8').trim().split('\n').map(JSON.parse);
  return { p, dir, lines, file };
}

test('unsorted CSV, inclusive signed tolerance, precise deltas and private details', async (t) => {
  const { p, dir, lines } = setup(
    t,
    'a,-1.00,P1\nb,123456789012345678.99,P2',
    'b,123456789012345679.01,P2\na,-0.99,P1',
  );
  const r = await reconcile({ ...p, includeValues: true }, dir);
  assert.equal(r.toleratedFields, 1);
  assert.equal(r.changedRows, 1);
  assert.equal(lines(r)[1].absoluteDelta, '0.02');
  assert.deepEqual(lines(r)[1].key, ['b']);
  assert.equal(lines(r).at(-1).result, 'BLOCK');
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, r.report)).mode & 0o777, 0o600);
});
test('duplicate, missing, extra, references on both sides, redaction and detail cap', async (t) => {
  const { p, dir, lines } = setup(t, 'x,5,P1\nx,6,P2\ny,3,SECRET', 'x,5,P1\nz,4,SECRET');
  const r = await reconcile({ ...p, maxDetails: 2 }, dir);
  assert.deepEqual(r.counts, { DUPLICATE_KEY: 1, MISSING_KEY: 1, EXTRA_KEY: 1, ORPHAN: 2 });
  assert.equal(r.details, 2);
  assert.ok(r.truncated);
  assert.doesNotMatch(JSON.stringify(lines(r)), /SECRET/);
});
test('invalid money, both empty, invalid key and nullable references', async (t) => {
  const { p, dir } = setup(t, ',NaN,', ',NaN,');
  p.references[0].nullable = true;
  assert.deepEqual((await reconcile(p, dir)).counts, { INVALID_KEY: 2, INVALID_AMOUNT: 2 });
  const empty = setup(t, '', '');
  assert.equal((await reconcile(empty.p, empty.dir)).counts.EMPTY_INPUT, 2);
});
test('strict policy rejects SQL fragments, unknown fields and negative tolerances', (t) => {
  const { p } = setup(t, '', '');
  for (const bad of [
    { keys: ['x'] },
    { columns: ['id; DROP'] },
    { sql: 'select 1' },
    { tolerances: { amount: '-1' } },
    { tolerances: { id: '1' } },
  ])
    assert.throws(() => policy.parse({ ...p, ...bad }));
  assert.throws(() => select('sqlserver', { schema: 'dbo', table: 'unsafe]' }, ['id']));
});
test('partial report and index removed on failure or cancellation', async (t) => {
  const { p, dir } = setup(t, 'a,1,P1', 'a,1,P1\nb,1');
  const before = readdirSync(dir);
  await assert.rejects(reconcile(p, dir));
  await assert.rejects(reconcile(p, dir, AbortSignal.abort()));
  assert.deepEqual(readdirSync(dir), before);
});
test('Tedious Request with simulated connection uses encrypted read intent, snapshot and rollback', async () => {
  const log = [];
  class Connection extends EventEmitter {
    constructor(c) {
      super();
      assert.equal(c.options.readOnlyIntent, true);
      assert.equal(c.options.trustServerCertificate, false);
      assert.equal(c.options.encrypt, true);
    }
    connect(fn) {
      fn();
    }
    execSqlBatch(req) {
      log.push(req.sqlTextOrProcedure);
      if (log.length === 2) req.emit('row', [{ value: '1234567890123456789.99' }]);
      req.callback(null);
    }
    close() {
      log.push('closed');
    }
  }
  const sql = select('sqlserver', { schema: 'dbo', table: 'ledger' }, ['amount'], { amount: '0.01' });
  await sqlServer(
    { Connection, Request },
    { localTest: false },
    'test',
    (run) => run(sql, ([v]) => assert.equal(v, '1234567890123456789.99')),
    3000,
  );
  assert.deepEqual(log, [
    'SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRANSACTION',
    'SELECT CONVERT(nvarchar(max),[amount],2) FROM [dbo].[ledger]',
    'ROLLBACK TRANSACTION',
    'closed',
  ]);
});
test('bundled MCP allows only a fixed policy and omits raw exceptions', async (t) => {
  const { p, dir, file } = setup(t, 'privateID,0.99,P1', 'privateID,1.00,P1');
  const client = new Client({ name: 'verify-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(import.meta.dirname, '../plugin/verify.cjs')],
      env: {
        SIGNAL392_VERIFY_POLICY: file('policy.json', JSON.stringify(p)),
        SIGNAL392_VERIFY_REPORTS: dir,
      },
    }),
  );
  t.after(() => client.close());
  const call = (args) => client.callTool({ name: 'reconcile_migration', arguments: args });
  assert.equal((await call({ sql: 'select 1' })).isError, true);
  const result = await call({});
  assert.equal(result.structuredContent.result, 'MATCH');
  assert.doesNotMatch(JSON.stringify(result), /privateID/);
});
test('identical input paths and malformed UTF-8 fail closed', async (t) => {
  const { p, dir } = setup(t, 'x,1,P1', 'x,1,P1');
  await assert.rejects(reconcile({ ...p, target: p.source }, dir));
  writeFileSync(p.target.file, Buffer.from([255]));
  await assert.rejects(reconcile(p, dir));
});
