import { scratchCipher } from './safeguards.mjs';
import { createHash, randomUUID, randomBytes, createHmac } from 'node:crypto';
import {
  closeSync,
  openSync,
  writeFileSync,
  mkdtempSync,
  unlinkSync,
  fsyncSync,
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
  const cipher = scratchCipher();
  const output = join(directory, id + '.jsonl');
  const marks = [];
  let db, fd;
  try {
    db = new DatabaseSync(join(temp, 'index.db'));
    db.exec(
      'PRAGMA temp_store=MEMORY; PRAGMA cache_size=-8192; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN',
    );
    db.exec('CREATE TABLE reports (seq INTEGER PRIMARY KEY, record BLOB NOT NULL)');
    const save = db.prepare('INSERT INTO reports VALUES(?,?)');
    let entries = 0;
    const report = (record) => {
      entries++;
      save.run(entries, cipher.seal('report:' + entries, JSON.stringify(record)));
    };
    const summary = {
      version: '0.4.2',
      assurance: { scratch: 'AES-256-GCM', watermark: 'not-applicable', databases: {} },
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
      db.exec('CREATE TABLE ' + side + ' (k TEXT PRIMARY KEY, payload BLOB, n INTEGER) WITHOUT ROWID');
      const insert = db.prepare(
        'INSERT INTO ' + side + ' VALUES(?,?,1) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n',
      );
      const refs = [];
      const evidence = await streamSide(
        endpoint,
        async (read) => {
          for (const [i, r] of p.references.entries()) {
            const table = side + 'ref' + i;
            db.exec('CREATE TABLE ' + table + ' (k TEXT PRIMARY KEY) WITHOUT ROWID');
            const put = db.prepare('INSERT OR IGNORE INTO ' + table + ' VALUES(?)');
            await read(r[side], [r.parentField], ([v]) => {
              check();
              if (v !== null && v !== '') put.run(cipher.token('ref', JSON.stringify(v)));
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
              else {
                const token = cipher.token('row', key);
                if (insert.get(token, cipher.seal(side + ':' + token, JSON.stringify(row))).n > 1)
                  issue('DUPLICATE_KEY', side, key, { ordinal });
              }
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
                if (blank ? r.nullable : r.find.get(cipher.token('ref', JSON.stringify(v)))) continue;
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
      if (endpoint.kind !== 'csv') {
        summary.assurance.databases[side] = {
          engine: endpoint.kind,
          selectOnlyRelations: evidence.checked,
          isolation: endpoint.kind === 'postgres' ? 'repeatable read, read only' : 'snapshot',
        };
        marks.push(evidence.watermark);
      }
      if (!summary[side + 'Rows']) issue('EMPTY_INPUT', side, '[]');
    }
    if (marks.length === 2) {
      if (!marks[0] || marks[0] !== marks[1]) throw Error('WATERMARK_MISMATCH');
      summary.assurance.watermark = 'matched';
    }
    db.exec('COMMIT');
    function decode(side, token, data) {
      const row = JSON.parse(cipher.open(side + ':' + token, data));
      const key = JSON.stringify(indices.map((i) => row[i]));
      return { row, key };
    }
    const rows = db.prepare(
      'SELECT s.k,s.payload a,t.payload b,s.n sn,t.n tn FROM source s LEFT JOIN target t ON s.k=t.k',
    );
    let count = 0;
    for (const { k, a, b, sn, tn } of rows.iterate()) {
      if (++count % 2048 === 0) await new Promise((resolve) => setImmediate(resolve));
      check();
      const { row: left, key } = decode('source', k, a);
      if (b === null) {
        issue('MISSING_KEY', 'target', key);
        continue;
      }
      const { row: right } = decode('target', k, b);
      if (sn !== 1 || tn !== 1) continue;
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
        issue('FIELD_MISMATCH', 'both', key, context, values);
        changed = true;
      }
      if (changed) summary.changedRows++;
    }
    for (const { k, payload } of db
      .prepare('SELECT t.k,t.payload FROM target t LEFT JOIN source s ON t.k=s.k WHERE s.k IS NULL')
      .iterate()) {
      if (++count % 2048 === 0) await new Promise((resolve) => setImmediate(resolve));
      check();
      issue('EXTRA_KEY', 'target', decode('target', k, payload).key);
    }
    check();
    summary.finishedAt = new Date().toISOString();
    report({ type: 'summary', ...summary });
    fd = openSync(output, 'wx', 0o600);
    let published = 0;
    for (const { seq, record } of db.prepare('SELECT seq,record FROM reports ORDER BY seq').iterate()) {
      if (++published !== seq) throw Error('REPORT_INTEGRITY');
      writeFileSync(fd, cipher.open('report:' + seq, record) + '\n');
    }
    if (published !== entries) throw Error('REPORT_INTEGRITY');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return summary;
  } finally {
    try {
      cipher.dispose();
      if (fd !== undefined) {
        closeSync(fd);
        unlinkSync(output);
      }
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
