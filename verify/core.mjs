import { constants as flags, openSync, closeSync, fstatSync, lstatSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as csv } from 'csv-parse/sync';
// JSON.parse keeps the last duplicate key. Count member tokens independently
// so an ambiguous export cannot pass. Preserve the original number lexeme.
class Numeric {
  constructor(value) { this.value = value; }
}
function json(text, exact = false) {
  let members = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members++;
  }
  const data = JSON.parse(text, (_, value, context) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) members -= Object.keys(value).length;
    if (exact && typeof value === 'number') {
      check(context?.source);
      return new Numeric(context.source);
    }
    return value;
  });
  check(members === 0);
  return data;
}
import { scenarioById } from '../migration-lab/scenarios.mjs';
import { newRun, verify, recordDecision, approveCorrection, buildReceipt, canonicalJson } from '../migration-lab/engine.mjs';

export const filename = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.(csv|json)$/;
const limit = 2 * 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
function check(condition) {
  if (!condition) throw Error('INVALID_INPUT');
}

// A dedicated, operator-controlled directory. No recursive lookup or paths from tool calls.
export function reader(root) {
  if (!root) return () => { throw Error('ROOT_REQUIRED'); };
  check(isAbsolute(root) && lstatSync(root).isDirectory());
  const base = realpathSync(root);
  return name => {
    check(filename.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name));
    const path = join(base, name);
    const before = lstatSync(path);
    check(before.isFile() && before.nlink === 1 && realpathSync(path) === path);
    const fd = openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    try {
      const a = fstatSync(fd);
      check(a.isFile() && a.ino === before.ino && a.dev === before.dev && a.nlink === 1 && a.size <= limit);
      const data = Buffer.alloc(a.size);
      let offset = 0;
      while (offset < a.size) {
        const n = readSync(fd, data, offset, a.size - offset, null);
        check(n > 0);
        offset += n;
      }
      const b = fstatSync(fd);
      check(a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs);
      return { text: new TextDecoder('utf-8', {fatal:true}).decode(data), sha256:hash(data) };
    } finally { closeSync(fd); }
  };
}

function scalar(value) {
  if (value instanceof Numeric) return 'number:' + value.value;
  check(value === null || typeof value === 'boolean' || typeof value === 'string');
  return typeof value + ':' + value;
}

function index(file, name, keys) {
  let rows, fields;
  if (name.endsWith('.csv')) {
    let cells = 0;
    const data = csv(file.text, { max_record_size:65536, on_record(row) {
      cells += row.length;
      check(row.length <= 128 && cells <= 250128);
      return row;
    }});
    fields = data.shift();
    rows = data;
  } else {
    const data = json(file.text,true);
    check(Array.isArray(data) && data.length && data.length <= 50000);
    fields = Object.keys(data[0]);
    rows = data.map(row => {
      check(row && typeof row === 'object' && !Array.isArray(row) && !(row instanceof Numeric));
      check(Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row,k)));
      return fields.map(k => row[k]);
    });
  }
  check(fields?.length && fields.length <= 128 && new Set(fields).size === fields.length);
  check(fields.every(k => k.trim() && k.length <= 128) && keys.every(k => fields.includes(k)));
  check(rows.length && rows.length <= 50000 && rows.length * fields.length <= 250000);
  const order = [...fields].sort().map(k => fields.indexOf(k));
  const positions = keys.map(k => fields.indexOf(k));
  const values = new Map();
  let duplicates = 0;
  for (const row of rows) {
    const id = JSON.stringify(positions.map(i => {
      check(row[i] !== null && String(row[i]).trim());
      return scalar(row[i]);
    }));
    if (values.has(id)) duplicates++;
    values.set(id, hash(JSON.stringify(order.map(i => scalar(row[i])))));
  }
  return { fields:fields.sort(), values, duplicates, count:rows.length };
}

export function compare(read, {source,target,keys}) {
  check(source.toLowerCase() !== target.toLowerCase() && source.split('.').pop() === target.split('.').pop());
  check(new Set(keys).size === keys.length && keys.length > 0);
  const a = read(source), b = read(target);
  const left = index(a,source,keys), right = index(b,target,keys);
  const schemaMatch = JSON.stringify(left.fields) === JSON.stringify(right.fields);
  const comparable = schemaMatch && !left.duplicates && !right.duplicates;
  let missing = 0, changed = 0;
  for (const [id,digest] of left.values) {
    if (!right.values.has(id)) missing++;
    else if (right.values.get(id) !== digest) changed++;
  }
  const extra = right.values.size - left.values.size + missing;
  return { version:'verify/0.4.1', result:comparable && !missing && !extra && !changed ? 'MATCH':'BLOCK',
    schemaMatch, sourceRows:left.count, targetRows:right.count, duplicateSource:left.duplicates,
    duplicateTarget:right.duplicates, missingKeys:missing, extraKeys:extra, changedRows:comparable ? changed:null,
    sourceSha256:a.sha256, targetSha256:b.sha256, keysSha256:hash(JSON.stringify(keys)) };
}

export async function replay(read,{receipt}) {
  check(receipt.endsWith('.json'));
  const file = read(receipt);
  const input = json(file.text);
  const scenario = scenarioById(input.scenario.id);
  check(scenario && Array.isArray(input.decisionLog) && input.decisionLog.length <= 100);
  let run = newRun(scenario);
  for (const event of input.decisionLog) {
    switch (event.type) {
      case 'evaluation.completed': run = verify(scenario,run); break;
      case 'correction.approved': run = approveCorrection(scenario,run,event.ruleId); break;
      case 'decision.recorded': run = recordDecision(scenario,run,event.reason); break;
      default: throw Error('INVALID_INPUT');
    }
  }
  const expected = await buildReceipt(scenario,run);
  check(new Date(input.generatedAt).toISOString() === input.generatedAt);
  expected.generatedAt = input.generatedAt;
  check(canonicalJson(expected) === canonicalJson(input));
  return { environment:'synthetic-demo', consistent:true, authenticated:false, sha256:file.sha256,
    scenario:scenario.id, gate:expected.regressionResult.after, failedChecks:run.results.filter(r=>!r.pass).length };
}

export async function suite(read, pairs, authorize) {
  await authorize();
  const checks = pairs.map(item => compare(read,item));
  return {result:checks.every(c=>c.result==='MATCH')?'MATCH':'BLOCK',checks};
}
