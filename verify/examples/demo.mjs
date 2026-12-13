import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = mkdtempSync(join(tmpdir(), 'signal392-demo-'));
function save(name, content) {
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}
const header = 'payment_id,account_id,amount\n';
const parents = save('parents.csv', 'account_id\nA1\nA2\n');
const policy = {
  source: {
    kind: 'csv',
    file: save('before.csv', header + '101,A1,12.00\n102,A2,20.00\n103,A1,8.00\n'),
  },
  target: { kind: 'csv', file: save('after.csv', header + '102,A2,20.02\n101,A1,12.01\n103,A9,8.00\n') },
  columns: ['payment_id', 'account_id', 'amount'],
  keys: ['payment_id'],
  tolerances: { amount: '0.01' },
  references: [{ field: 'account_id', parentField: 'account_id', source: parents, target: parents }],
  includeValues: true,
};
const path = save('policy.json', JSON.stringify(policy, null, 2));
const run = spawnSync(
  process.execPath,
  [resolve(import.meta.dirname, '../plugin/verify.cjs'), 'reconcile'],
  {
    env: {
      ...process.env,
      SIGNAL392_VERIFY_POLICY: path,
      SIGNAL392_VERIFY_REPORTS: dir,
      SIGNAL392_VERIFY_ROOT: '',
    },
    encoding: 'utf8',
  },
);
if (run.status !== 1) throw Error(run.stderr || 'Expected a blocked demonstration');
const report = JSON.parse(run.stdout);
console.log(run.stdout, 'Synthetic policy:', path, '\nReport:', join(dir, report.report));
