import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
import { checkRelease } from './release.mjs';
try {
  checkRelease(import.meta.dirname, process.env.VERIFY_RELEASE_PIN);
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, 'plugin/verify.cjs'), 'reconcile'],
    { encoding: 'utf8', timeout: 7205000 },
  );
  if (![0, 1].includes(result.status)) throw Error();
  const summary = JSON.parse(result.stdout);
  if (
    summary.result !== (result.status === 0 ? 'MATCH' : 'BLOCK') ||
    !Number.isSafeInteger(summary.exceptions) ||
    (summary.exceptions === 0) !== (result.status === 0)
  )
    throw Error();
  const safe = {
    decision: summary.result,
    exceptions: summary.exceptions,
    source: summary.sourceRows,
    target: summary.targetRows,
  };
  console.log(JSON.stringify(safe));
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      'decision=' + safe.decision + '\nexceptions=' + safe.exceptions + '\n',
    );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      '### Signal392 Verify · ' +
        safe.decision +
        '\n\n' +
        safe.exceptions +
        ' exceptions across ' +
        safe.source +
        ' source and ' +
        safe.target +
        ' target rows.\n',
    );
  process.exitCode = result.status;
} catch {
  console.error(
    'Verify could not establish a valid release and completed reconciliation. Deployment blocked.',
  );
  process.exitCode = 2;
}
