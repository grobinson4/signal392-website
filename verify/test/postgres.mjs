import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const port = Number(process.env.SIGNAL392_TEST_PG_PORT);
test('PostgreSQL cursor, SELECT-only role and bundled CLI', { skip: !port }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-pg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = '127.0.0.1',
    database = 'postgres',
    schema = 'v' + randomBytes(6).toString('hex');
  const admin = new Client({
    host,
    port,
    user: 'postgres',
    password: process.env.SIGNAL392_TEST_PG_PASSWORD,
    database,
  });
  const secret = 'V!5' + randomBytes(16).toString('hex');
  await admin.connect();
  t.after(async () => {
    try {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE; DROP ROLE IF EXISTS ' + schema);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE ROLE ${schema} LOGIN PASSWORD '${secret}';
    CREATE TABLE ${schema}.legacy AS SELECT i AS id, i%3 AS account, 9007199254740993.02::numeric AS amount FROM generate_series(1,2000) i;
    CREATE TABLE ${schema}.migrated AS SELECT id,account,amount+CASE WHEN id=10 THEN 0.02 ELSE 0.01 END AS amount FROM ${schema}.legacy ORDER BY id DESC;
    CREATE TABLE ${schema}.batch AS SELECT 42 AS revision; CREATE TABLE ${schema}.parents AS SELECT generate_series(0,2) AS id;
    GRANT USAGE ON SCHEMA ${schema} TO ${schema};
    GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${schema};`);
  const source = {
    kind: 'postgres',
    database,
    schema,
    host,
    port,
    user: schema,
    table: 'legacy',
    watermark: { schema, table: 'batch', field: 'revision' },
    localTest: true,
    passwordEnv: 'SIGNAL392_DB_TEST',
  };
  const parent = { schema, table: 'parents' };
  const path = join(dir, 'policy.json');
  writeFileSync(
    path,
    JSON.stringify({
      source,
      target: { ...source, table: 'migrated' },
      keys: ['id'],
      columns: ['id', 'account', 'amount'],
      tolerances: { amount: '0.01' },
      references: [{ field: 'account', parentField: 'id', source: parent, target: parent }],
    }),
  );
  const root = resolve(import.meta.dirname, '..');
  const result = await promisify(execFile)(
    process.execPath,
    [join(root, 'plugin/verify.cjs'), 'reconcile'],
    {
      env: {
        ...process.env,
        SIGNAL392_VERIFY_POLICY: path,
        SIGNAL392_VERIFY_DRIVERS: root,
        SIGNAL392_VERIFY_REPORTS: dir,
        SIGNAL392_DB_TEST: secret,
      },
    },
  ).catch((e) => e);
  assert.equal(result.code, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.sourceRows, 2000);
  assert.equal(report.changedRows, 1);
  assert.equal(report.toleratedFields, 1999);
  assert.equal(report.exceptions, 1);
  assert.ok(!readFileSync(join(dir, report.report), 'utf8').includes('9007199'));
});
