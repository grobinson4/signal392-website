import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { Connection, Request } from 'tedious';
import { streamSide } from '../connectors.mjs';
import { reconcile } from '../reconcile.mjs';

const host = '127.0.0.1',
  pgPort = Number(process.env.SIGNAL392_TEST_PG_PORT),
  sqlPort = Number(process.env.SIGNAL392_TEST_SQL_PORT);
const enabled = pgPort && sqlPort && process.env.SIGNAL392_TEST_SQL_PASSWORD;
if (process.env.SIGNAL392_REQUIRE_LIVE === '1' && !enabled)
  throw Error('Both disposable engines are required');

async function sqlAdmin() {
  const c = new Connection({
    server: host,
    authentication: {
      type: 'default',
      options: { userName: 'sa', password: process.env.SIGNAL392_TEST_SQL_PASSWORD },
    },
    options: { port: sqlPort, database: 'master', trustServerCertificate: true, encrypt: true },
  });
  await new Promise((ok, no) => c.connect((err) => (err ? no(err) : ok())));
  function query(sql) {
    return new Promise((ok, no) => {
      const rows = [];
      const req = new Request(sql, (err) => (err ? no(err) : ok(rows)));
      req.on('row', (cells) => rows.push(cells.map((x) => x.value)));
      c.execSqlBatch(req);
    });
  }
  return { query, close: () => c.close() };
}

test('live SQL Server to PostgreSQL acceptance', { skip: !enabled, timeout: 90000 }, async (t) => {
  const root = resolve(import.meta.dirname, '..'),
    dir = mkdtempSync(join(tmpdir(), 'verify-accept-'));
  const id = 'verify' + randomBytes(6).toString('hex'),
    secret = 'X!8a' + randomBytes(16).toString('hex');
  const sql = await sqlAdmin(),
    pg = new Client({
      host,
      port: pgPort,
      user: 'postgres',
      database: 'postgres',
      password: process.env.SIGNAL392_TEST_PG_PASSWORD,
    });
  await pg.connect();
  t.after(async () => {
    try {
      await sql.query(
        `USE master; IF DB_ID('${id}') IS NOT NULL BEGIN ALTER DATABASE [${id}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${id}]; END; IF SUSER_ID('${id}') IS NOT NULL DROP LOGIN [${id}];`,
      );
    } finally {
      sql.close();
      try {
        await pg.query('DROP SCHEMA IF EXISTS ' + id + ' CASCADE; DROP ROLE IF EXISTS ' + id);
      } finally {
        await pg.end();
        rmSync(dir, { force: true, recursive: true });
      }
    }
  });
  await sql.query('CREATE DATABASE [' + id + ']');
  await sql.query('ALTER DATABASE [' + id + '] SET ALLOW_SNAPSHOT_ISOLATION ON');
  await sql.query(`CREATE LOGIN [${id}] WITH PASSWORD='${secret}', DEFAULT_DATABASE=[${id}]`);
  await sql.query(`USE [${id}]; CREATE USER [${id}] FOR LOGIN [${id}];
    CREATE TABLE dbo.batch (revision varchar(32)); INSERT dbo.batch VALUES('release-42');
    CREATE TABLE dbo.accounts (account int); INSERT dbo.accounts VALUES(11),(12);
    CREATE TABLE dbo.ledger (id int,amount decimal(30,4),account int,label nvarchar(100));
    INSERT dbo.ledger VALUES (1,9007199254740993.0100,11,N'café'),(2,-101.2500,12,NULL),(3,0.0000,11,N'three');
    GRANT SELECT ON dbo.ledger TO [${id}]; GRANT SELECT ON dbo.accounts TO [${id}]; GRANT SELECT ON dbo.batch TO [${id}];`);
  await pg.query(`CREATE SCHEMA ${id}; SET search_path TO ${id}; CREATE ROLE ${id} LOGIN PASSWORD '${secret}';
    CREATE TABLE batch (revision text); INSERT INTO batch VALUES('release-42');
    CREATE TABLE accounts (account integer); INSERT INTO accounts VALUES(11),(12);
    CREATE TABLE ledger(id integer,amount numeric(30,4),account integer,label text);
    GRANT USAGE ON SCHEMA ${id} TO ${id}; GRANT SELECT ON ALL TABLES IN SCHEMA ${id} TO ${id};`);
  const migrated = await sql.query(
    'SELECT id,CONVERT(varchar(60),amount),account,label FROM dbo.ledger ORDER BY id DESC',
  );
  for (const values of migrated) await pg.query('INSERT INTO ledger VALUES ($1,$2,$3,$4)', values);
  const source = {
    kind: 'sqlserver',
    host,
    port: sqlPort,
    database: id,
    schema: 'dbo',
    user: id,
    table: 'ledger',
    localTest: true,
    passwordEnv: 'SIGNAL392_DB_FIXTURE',
    watermark: { schema: 'dbo', table: 'batch', field: 'revision' },
  };
  const target = {
    ...source,
    kind: 'postgres',
    port: pgPort,
    database: 'postgres',
    schema: id,
    watermark: { ...source.watermark, schema: id },
  };
  const p = {
    source,
    target,
    keys: ['id'],
    columns: ['id', 'amount', 'account', 'label'],
    tolerances: { amount: '0.01' },
    references: [
      {
        field: 'account',
        parentField: 'account',
        source: { schema: 'dbo', table: 'accounts' },
        target: { schema: id, table: 'accounts' },
      },
    ],
  };
  process.env.SIGNAL392_VERIFY_DRIVERS = root;
  process.env.SIGNAL392_DB_FIXTURE = secret;
  const path = join(dir, 'policy.json');
  writeFileSync(path, JSON.stringify(p));
  const check = () => reconcile(p, dir);
  await t.test('exact values including large decimal, Unicode and NULL', async () => {
    const report = await check();
    assert.equal(report.result, 'MATCH');
    assert.equal(report.assurance.watermark, 'matched');
    assert.equal(report.assurance.databases.source.selectOnlyRelations, 3);
    assert.equal(report.assurance.databases.target.selectOnlyRelations, 3);
  });
  for (const [engine, c, change] of [
    ['SQL Server', source, (v) => sql.query("UPDATE dbo.batch SET revision='" + v + "'")],
    ['PostgreSQL', target, (v) => pg.query('UPDATE batch SET revision=$1', [v])],
  ])
    await t.test(engine + ' snapshot survives a concurrent committed update', async () => {
      try {
        const values = [];
        await streamSide(
          c,
          async (scan) => {
            const read = () => scan(c.watermark, ['revision'], ([v]) => values.push(v));
            await read();
            await change('release-43');
            await read();
          },
          15000,
        );
        assert.deepEqual(values, ['release-42', 'release-42']);
        const before = readdirSync(dir);
        await assert.rejects(check(), /WATERMARK_MISMATCH/);
        assert.deepEqual(readdirSync(dir), before);
      } finally {
        await change('release-42');
      }
    });
  await t.test('SQL Server column update grant rejected', async () => {
    await sql.query('GRANT UPDATE ON dbo.ledger(amount) TO [' + id + ']');
    try {
      await assert.rejects(check(), /SELECT_ONLY_REQUIRED/);
    } finally {
      await sql.query('REVOKE UPDATE ON dbo.ledger(amount) FROM [' + id + ']');
    }
  });
  await t.test('PostgreSQL parent write grant rejected', async () => {
    await pg.query('GRANT DELETE ON accounts TO ' + id);
    try {
      await assert.rejects(check(), /SELECT_ONLY_REQUIRED/);
    } finally {
      await pg.query('REVOKE DELETE ON accounts FROM ' + id);
    }
  });
  await t.test('ambiguous PostgreSQL cutover marker fails closed', async () => {
    await pg.query("INSERT INTO batch VALUES ('extra')");
    try {
      await assert.rejects(check(), /INVALID_WATERMARK/);
    } finally {
      await pg.query("DELETE FROM batch WHERE revision='extra'");
    }
  });
  await t.test('SQL Server refuses the run with snapshot isolation disabled', async () => {
    await sql.query('ALTER DATABASE [' + id + '] SET ALLOW_SNAPSHOT_ISOLATION OFF');
    try {
      await assert.rejects(check(), (e) => e.message === 'SNAPSHOT_REQUIRED' || e.number === 3952);
    } finally {
      await sql.query('ALTER DATABASE [' + id + '] SET ALLOW_SNAPSHOT_ISOLATION ON');
    }
  });
  await t.test('bundled CLI blocks changed, missing, extra and orphaned rows', async () => {
    await pg.query(
      'UPDATE ledger SET amount=amount+0.01 WHERE id=1; UPDATE ledger SET amount=amount-0.02 WHERE id=2; UPDATE ledger SET id=4,account=99 WHERE id=3',
    );
    const run = await promisify(execFile)(
      process.execPath,
      [join(root, 'plugin/verify.cjs'), 'reconcile'],
      {
        env: {
          PATH: process.env.PATH,
          SIGNAL392_DB_FIXTURE: secret,
          SIGNAL392_VERIFY_POLICY: path,
          SIGNAL392_VERIFY_REPORTS: dir,
          SIGNAL392_VERIFY_DRIVERS: root,
        },
      },
    ).catch((e) => e);
    assert.equal(run.code, 1, run.stderr);
    const r = JSON.parse(run.stdout);
    assert.equal(r.toleratedFields, 1);
    assert.deepEqual(r.counts, { FIELD_MISMATCH: 1, MISSING_KEY: 1, EXTRA_KEY: 1, ORPHAN: 1 });
  });
});
