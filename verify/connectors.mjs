import { verifyPermissions, verifyIsolation } from './safeguards.mjs';
import { createRequire } from 'node:module';
import { resolve, isAbsolute } from 'node:path';
import { createReadStream, lstatSync } from 'node:fs';
import { parse } from 'csv-parse';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
const location = z.string().refine((value) => isAbsolute(value));
const csv = z.strictObject({ kind: z.literal('csv'), file: location });
const database = z
  .strictObject({
    kind: z.enum(['postgres', 'sqlserver']),
    host: z.string().regex(/^[a-zA-Z0-9.-]+$/),
    port: z.number().int().min(1).max(65535),
    database: name,
    user: z.string().min(1),
    passwordEnv: z.string().regex(/^SIGNAL392_DB_[A-Z0-9_]+$/),
    schema: name,
    table: name,
    watermark: z.strictObject({ schema: name, table: name, field: name }).optional(),
    localTest: z.boolean().default(false),
  })
  .refine((c) => !c.localTest || c.host === '127.0.0.1');
const endpoint = z.union([csv, database]);
export const decimal = /^[+-]?\d{1,64}(?:\.\d{1,38})?$/;
const fields = z.array(name).min(1).max(128);
export const policy = z
  .strictObject({
    source: endpoint,
    target: endpoint,
    columns: fields,
    keys: fields.max(8),
    tolerances: z
      .record(
        name,
        z
          .string()
          .regex(decimal)
          .refine((v) => !v.startsWith('-')),
      )
      .default({}),
    references: z
      .array(
        z.strictObject({
          field: name,
          parentField: name,
          nullable: z.boolean().default(false),
          source: z.union([location, z.strictObject({ schema: name, table: name })]),
          target: z.union([location, z.strictObject({ schema: name, table: name })]),
        }),
      )
      .max(16)
      .default([]),
    includeValues: z.boolean().default(false),
    maxDetails: z.number().int().min(1).max(1000000).default(10000),
    timeoutSeconds: z.number().int().min(1).max(7200).default(600),
  })
  .refine((p) => {
    const unique = (a) => new Set(a.map((s) => s.toLowerCase())).size === a.length;
    const money = Object.keys(p.tolerances);
    const a = p.source,
      b = p.target;
    const same =
      a.kind === b.kind &&
      (a.kind === 'csv'
        ? a.file === b.file
        : ['host', 'port', 'database', 'schema', 'table'].every((k) => a[k] === b[k]));
    return (
      !same &&
      (a.kind === 'csv' || b.kind === 'csv' || (a.watermark && b.watermark)) &&
      unique(p.columns) &&
      unique(p.keys) &&
      p.columns.every((c) => !Object.hasOwn(Object.prototype, c)) &&
      [...p.keys, ...money].every((k) => p.columns.includes(k)) &&
      money.every((k) => !p.keys.includes(k)) &&
      p.references.every(
        (r) =>
          p.columns.includes(r.field) &&
          ['source', 'target'].every((s) => (typeof r[s] === 'string') === (p[s].kind === 'csv')),
      )
    );
  });

export function select(kind, relation, columns, money = {}) {
  const pg = kind === 'postgres';
  const quote = (x) => (pg ? '"' + name.parse(x) + '"' : '[' + name.parse(x) + ']');
  const projection = columns.map((c) =>
    pg
      ? quote(c) + '::text'
      : 'CONVERT(nvarchar(max),' + quote(c) + ',' + (Object.hasOwn(money, c) ? 2 : 126) + ')',
  );
  return (
    'SELECT ' + projection.join(',') + ' FROM ' + quote(relation.schema) + '.' + quote(relation.table)
  );
}

async function* strictUtf8(chunks) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of chunks) yield decoder.decode(chunk, { stream: true });
  yield decoder.decode();
}

async function csvRead(file, columns, accept) {
  const before = lstatSync(file);
  if (!before.isFile()) throw Error('INPUT');
  let positions;
  await pipeline(
    createReadStream(file),
    strictUtf8,
    parse({ bom: true, max_record_size: 1048576 }),
    async (rows) => {
      for await (const row of rows) {
        if (!positions) {
          positions = columns.map((c) => row.indexOf(c));
          if (new Set(row).size !== row.length || positions.includes(-1)) throw Error('HEADER');
        } else accept(positions.map((i) => row[i]));
      }
    },
  );
  if (!positions) throw Error('HEADER');
  const after = lstatSync(file);
  if (before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs)
    throw Error('INPUT_CHANGED');
}

async function postgres(load, c, password, work, timeout) {
  const { Client } = load('pg'),
    Cursor = load('pg-query-stream');
  const client = new Client({
    host: c.host,
    port: c.port,
    database: c.database,
    user: c.user,
    password,
    ssl: c.localTest ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000,
    statement_timeout: timeout,
    idle_in_transaction_session_timeout: timeout,
  });
  let broken;
  client.on('error', (err) => {
    broken = err;
  });
  try {
    await client.connect();
    await client.query('SET search_path TO pg_catalog');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const evidence = await work(async (sql, accept) => {
      const cursor = client.query(new Cursor(sql, [], { rowMode: 'array', batchSize: 256 }));
      for await (const row of cursor) accept(row);
    });
    if (broken) throw broken;
    await client.query('ROLLBACK');
    return evidence;
  } finally {
    await client.end();
  }
}

export async function sqlServer(driver, c, password, work, timeout) {
  const { Connection, Request } = driver;
  const conn = new Connection({
    server: c.host,
    authentication: { type: 'default', options: { userName: c.user, password } },
    options: {
      database: c.database,
      port: c.port,
      encrypt: true,
      trustServerCertificate: c.localTest,
      readOnlyIntent: true,
      connectTimeout: 10000,
      requestTimeout: timeout,
      rowCollectionOnRequestCompletion: false,
    },
  });
  let fail;
  conn.on('error', (e) => fail?.(e));
  try {
    await new Promise((ok, no) => {
      fail = no;
      conn.connect((err) => (err ? no(err) : ok()));
    });
    const run = (sql, accept) =>
      new Promise((ok, no) => {
        fail = no;
        const req = new Request(sql, (err) =>
          err ? no(err.number === 3952 ? Error('SNAPSHOT_REQUIRED') : err) : ok(),
        );
        req.on('row', (cells) => {
          try {
            accept(cells.map((cell) => cell.value));
          } catch (e) {
            no(e);
            req.cancel();
          }
        });
        conn.execSqlBatch(req);
      });
    try {
      await run('SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRANSACTION');
    } catch {
      throw Error('SNAPSHOT_REQUIRED');
    }
    const evidence = await work(run);
    await run('ROLLBACK TRANSACTION');
    return evidence;
  } finally {
    conn.close();
  }
}

// Only the operator's policy selects a connection, table and projection.
export async function streamSide(c, work, timeout) {
  if (c.kind === 'csv') return work((table, columns, accept) => csvRead(table, columns, accept));
  const password = process.env[c.passwordEnv];
  if (!password) throw Error('DB_CREDENTIAL_REQUIRED');
  const root = process.env.SIGNAL392_VERIFY_DRIVERS;
  if (!root || !isAbsolute(root)) throw Error('DB_DRIVERS_REQUIRED');
  const load = createRequire(resolve(root, 'package.json'));
  const read = async (run) => {
    await verifyIsolation(run, c.kind);
    const checked = new Set();
    const scan = async (table, columns, accept, money) => {
      await verifyPermissions(run, c.kind, table);
      checked.add(table.schema + '.' + table.table);
      await run(select(c.kind, table, columns, money), accept);
    };
    let watermark;
    if (c.watermark) {
      let count = 0;
      await scan(c.watermark, [c.watermark.field], ([value]) => {
        if (++count > 1 || typeof value !== 'string' || !value.trim() || value.length > 256)
          throw Error('INVALID_WATERMARK');
        watermark = value;
      });
      if (count !== 1) throw Error('INVALID_WATERMARK');
    }
    await work(scan);
    await verifyIsolation(run, c.kind);
    return { watermark, checked: checked.size };
  };
  if (c.kind === 'postgres') return postgres(load, c, password, read, timeout);
  return sqlServer(load('tedious'), c, password, read, timeout);
}
