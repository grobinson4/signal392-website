export const names = {
  FIELD_MISMATCH: 'Field mismatch',
  MISSING_KEY: 'Missing key',
  EXTRA_KEY: 'Extra key',
  ORPHAN: 'Missing parent',
  INVALID_AMOUNT: 'Invalid amount',
  INVALID_KEY: 'Invalid key',
  DUPLICATE_KEY: 'Duplicate key',
  EMPTY_INPUT: 'Empty input',
};
const count = (n) => Number.isSafeInteger(n) && n >= 0;
export function parseReport(text) {
  const records = text
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const s = records.pop(),
    p = records.shift();
  const check = (ok) => {
    if (!ok) throw Error('Incomplete or inconsistent report');
  };
  check(
    p?.type === 'policy' &&
      s?.type === 'summary' &&
      ['BLOCK', 'MATCH'].includes(s.result) &&
      typeof s.runId === 'string' &&
      /^[0-9a-f-]{36}$/.test(s.runId),
  );
  check(
    Number.isFinite(Date.parse(s.finishedAt)) &&
      [s.sourceRows, s.targetRows, s.exceptions, s.details, s.changedRows, s.toleratedFields].every(
        count,
      ),
  );
  check(
    s.counts &&
      typeof s.counts === 'object' &&
      !Array.isArray(s.counts) &&
      Object.entries(s.counts).every(([k, n]) => Object.hasOwn(names, k) && count(n) && n > 0),
  );
  check(
    Object.values(s.counts).reduce((a, b) => a + b, 0) === s.exceptions &&
      s.details === records.length &&
      s.details <= s.exceptions &&
      s.truncated === s.details < s.exceptions,
  );
  check((s.result === 'MATCH') === (s.exceptions === 0));
  if (s.result === 'MATCH') check(s.sourceRows > 0 && s.sourceRows === s.targetRows && !s.changedRows);
  const totals = { ...s.counts };
  const rows = records.map((r) => {
    check(
      Object.hasOwn(totals, r.type) &&
        --totals[r.type] >= 0 &&
        ['source', 'target', 'both'].includes(r.side) &&
        typeof r.keyToken === 'string' &&
        /^[0-9a-f]{64}$/.test(r.keyToken),
    );
    return {
      type: r.type,
      field: typeof r.field === 'string' ? r.field.slice(0, 64) : '—',
      side: r.side,
      keyToken: r.keyToken.slice(0, 12),
    };
  });
  const {
    runId,
    finishedAt,
    result,
    sourceRows,
    targetRows,
    exceptions,
    counts,
    toleratedFields,
    changedRows,
    truncated,
  } = s;
  return {
    summary: {
      runId,
      finishedAt,
      result,
      sourceRows,
      targetRows,
      exceptions,
      counts,
      toleratedFields,
      changedRows,
      truncated,
    },
    rows,
    checks: {
      'Batch markers': s.assurance?.watermark === 'matched' ? 'Matched' : 'Not asserted',
      'Temporary records': s.assurance?.scratch === 'AES-256-GCM' ? 'AES-256-GCM' : 'Not asserted',
      'Report values': p.includeValues === false ? 'Redacted' : 'May be present',
      'Detail coverage': truncated ? 'Capped' : 'Complete',
    },
  };
}
