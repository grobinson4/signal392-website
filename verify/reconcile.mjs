import { createHash, randomUUID, randomBytes, createHmac } from 'node:crypto';
import {
  closeSync,
  openSync,
  writeFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  lstatSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { policy, streamSide, decimal } from './connectors.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
function units(s) {
  if (typeof s !== 'string' || !decimal.test(s)) throw Error('INVALID_DECIMAL');
  const [whole, fraction = ''] = s.split('.');
  return BigInt(whole + fraction.padEnd(38, '0'));
}
function display(value) {
  const n = value.toString().padStart(39, '0');
  return (n.slice(0, -38) + '.' + n.slice(-38)).replace(/\.?0+$/, '');
}
const sides = ['source', 'target'];
export async function reconcile(raw, directory, signal) {
  const p = policy.parse(raw);
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) throw Error('REPORT_DIRECTORY');
  const { DatabaseSync } = await import('node:sqlite');
  if (p.source.kind === 'csv' && p.target.kind === 'csv') {
    const a = lstatSync(p.source.file),
      b = lstatSync(p.target.file);
    if (a.dev === b.dev && a.ino === b.ino) throw Error('SAME_FILE');
  }
  const start = Date.now(),
    id = randomUUID();
  const check = () => {
    signal?.throwIfAborted();
    if (Date.now() - start > p.timeoutSeconds * 1000) throw Error('DEADLINE');
  };
  const temp = mkdtempSync(join(directory, '.verify-'));
  const stage = join(temp, 'pending.jsonl');
  let db, fd;
  try {
    db = new DatabaseSync(join(temp, 'index.db'));
    db.exec('PRAGMA cache_size=-8192; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN');
    fd = openSync(stage, 'wx', 0o600);
    const report = (record) => writeFileSync(fd, JSON.stringify(record) + '\n');
    const summary = {
      version: '0.2.0',
      runId: id,
      policySha256: sha(JSON.stringify(p)),
      startedAt: new Date(start).toISOString(),
      result: 'MATCH',
      sourceRows: 0,
      targetRows: 0,
      changedRows: 0,
      toleratedFields: 0,
      exceptions: 0,
      counts: {},
      details: 0,
      truncated: false,
      report: id + '.jsonl',
    };
    const salt = randomBytes(32);
    report({
      type: 'policy',
      columns: p.columns,
      keys: p.keys,
      tolerances: p.tolerances,
      references: p.references.map(({ field, parentField, nullable }) => ({
        field,
        parentField,
        nullable,
      })),
      includeValues: p.includeValues,
    });
    function issue(type, side, key, context = {}, values = {}) {
      summary.result = 'BLOCK';
      summary.exceptions++;
      summary.counts[type] = (summary.counts[type] || 0) + 1;
      if (summary.details >= p.maxDetails) {
        summary.truncated = true;
        return;
      }
      summary.details++;
      report({
        type,
        side,
        keyToken: createHmac('sha256', salt).update(key).digest('hex'),
        ...context,
        ...(p.includeValues ? { key: JSON.parse(key), ...values } : {}),
      });
    }
    const indices = p.keys.map((c) => p.columns.indexOf(c));
    const limits = new Map(
      Object.entries(p.tolerances).map(([k, v]) => [p.columns.indexOf(k), units(v)]),
    );
    for (const side of sides) {
      const endpoint = p[side];
      db.exec('CREATE TABLE ' + side + ' (k TEXT PRIMARY KEY, payload TEXT, n INTEGER) WITHOUT ROWID');
      const insert = db.prepare(
        'INSERT INTO ' + side + ' VALUES(?,?,1) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n',
      );
      const refs = [];
      await streamSide(
        endpoint,
        async (read) => {
          for (const [i, r] of p.references.entries()) {
            const table = side + 'ref' + i;
            db.exec('CREATE TABLE ' + table + ' (k TEXT PRIMARY KEY) WITHOUT ROWID');
            const put = db.prepare('INSERT OR IGNORE INTO ' + table + ' VALUES(?)');
            await read(r[side], [r.parentField], ([v]) => {
              check();
              if (v !== null && v !== '') put.run(JSON.stringify(v));
            });
            refs.push({
              ...r,
              index: p.columns.indexOf(r.field),
              find: db.prepare('SELECT 1 FROM ' + table + ' WHERE k=?'),
            });
          }
          await read(
            endpoint.file ?? endpoint,
            p.columns,
            (row) => {
              check();
              if (
                row.length !== p.columns.length ||
                row.some((v) => v !== null && typeof v !== 'string')
              )
                throw Error('INVALID_ROW');
              const ordinal = ++summary[side + 'Rows'];
              const parts = indices.map((i) => row[i]),
                key = JSON.stringify(parts);
              if (parts.some((v) => !v?.trim())) issue('INVALID_KEY', side, key, { ordinal });
              else if (insert.get(key, JSON.stringify(row)).n > 1)
                issue('DUPLICATE_KEY', side, key, { ordinal });
              for (const i of limits.keys()) {
                if (row[i] !== null && !decimal.test(row[i]))
                  issue(
                    'INVALID_AMOUNT',
                    side,
                    key,
                    { ordinal, field: p.columns[i] },
                    { value: row[i] },
                  );
              }
              for (const r of refs) {
                const v = row[r.index],
                  blank = v === null || v === '';
                if (blank ? r.nullable : r.find.get(JSON.stringify(v))) continue;
                issue(
                  'ORPHAN',
                  side,
                  key,
                  { ordinal, field: r.field, parentField: r.parentField },
                  { value: v },
                );
              }
            },
            p.tolerances,
          );
        },
        p.timeoutSeconds * 1000,
      );
      if (!summary[side + 'Rows']) issue('EMPTY_INPUT', side, '[]');
    }
    db.exec('COMMIT');
    const rows = db.prepare(
      'SELECT s.k,s.payload a,t.payload b,s.n sn,t.n tn FROM source s LEFT JOIN target t ON s.k=t.k',
    );
    let count = 0;
    for (const { k, a, b, sn, tn } of rows.iterate()) {
      if (++count % 2048 === 0) await new Promise((resolve) => setImmediate(resolve));
      check();
      if (b === null) {
        issue('MISSING_KEY', 'target', k);
        continue;
      }
      if (sn !== 1 || tn !== 1 || a === b) continue;
      const left = JSON.parse(a),
        right = JSON.parse(b);
      let changed = false;
      for (let i = 0; i < left.length; i++) {
        const x = left[i],
          y = right[i];
        if (x === y) continue;
        const context = { field: p.columns[i] },
          values = { source: x, target: y };
        if (limits.has(i) && x !== null && y !== null) {
          if (!decimal.test(x) || !decimal.test(y)) continue;
          const delta = units(x) - units(y),
            abs = delta < 0n ? -delta : delta;
          if (abs <= limits.get(i)) {
            if (abs) summary.toleratedFields++;
            continue;
          }
          context.tolerance = p.tolerances[p.columns[i]];
          values.absoluteDelta = display(abs);
        }
        issue('FIELD_MISMATCH', 'both', k, context, values);
        changed = true;
      }
      if (changed) summary.changedRows++;
    }
    for (const { k } of db
      .prepare('SELECT t.k FROM target t LEFT JOIN source s ON t.k=s.k WHERE s.k IS NULL')
      .iterate()) {
      if (++count % 2048 === 0) await new Promise((resolve) => setImmediate(resolve));
      check();
      issue('EXTRA_KEY', 'target', k);
    }
    check();
    summary.finishedAt = new Date().toISOString();
    report({ type: 'summary', ...summary });
    closeSync(fd);
    fd = undefined;
    db.close();
    db = undefined;
    renameSync(stage, join(directory, summary.report));
    return summary;
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
      db?.close();
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }
}

let running = false;
export async function configured(signal) {
  if (running) throw Error('VERIFY_BUSY');
  const path = process.env.SIGNAL392_VERIFY_POLICY,
    dir = process.env.SIGNAL392_VERIFY_REPORTS;
  if (!path || !dir || !isAbsolute(path) || !lstatSync(path).isFile() || lstatSync(path).size > 65536)
    throw Error('POLICY_REQUIRED');
  running = true;
  try {
    return await reconcile(JSON.parse(readFileSync(path, 'utf8')), dir, signal);
  } finally {
    running = false;
  }
}
