// Runs only against operator-provided loopback disposable fixtures.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
for (const key of ['SIGNAL392_TEST_SQL_PORT', 'SIGNAL392_TEST_PG_PORT']) {
  const port = Number(process.env[key]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid or missing ' + key);
}
if (!process.env.SIGNAL392_TEST_SQL_PASSWORD) throw Error('Disposable SQL Server credentials required');
const tests = readdirSync('test')
  .filter((f) => f.endsWith('.mjs'))
  .map((f) => 'test/' + f);
const result = spawnSync(process.execPath, ['--test', ...tests, '../tests/migration-lab.test.mjs'], {
  stdio: 'inherit',
  env: { ...process.env, SIGNAL392_REQUIRE_LIVE: '1' },
});
process.exitCode = result.status ?? 1;
