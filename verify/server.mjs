import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { compare, filename, reader, replay, suite } from './core.mjs';
import { configured } from './reconcile.mjs';
import { createReadStream, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import archivedSandbox from './stripe/sandbox.json' with { type: 'json' };
import { requirePro, verifyReceipt } from './license.mjs';

const file = z.string().max(125).regex(filename);
const pair = z.strictObject({
  source: file,
  target: file,
  keys: z.array(z.string().min(1).max(128)).min(1).max(8),
});
const messages = new Set([
  'SELECT_ONLY_REQUIRED',
  'SNAPSHOT_REQUIRED',
  'INVALID_WATERMARK',
  'WATERMARK_MISMATCH',
  'DB_DRIVERS_REQUIRED',
  'DB_CREDENTIAL_REQUIRED',
  'VERIFY_BUSY',
  'DEADLINE',
  'POLICY_REQUIRED',
  'ROOT_REQUIRED',
  'PRO_NOT_CONFIGURED',
  'LICENSE_REQUIRED',
  'LICENSE_UNAVAILABLE',
  'LICENSE_REJECTED',
]);
const failure = (e) =>
  messages.has(e.message)
    ? e.message
    : 'INVALID_INPUT: Check file access, size, format, keys and receipt integrity.';
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

async function start() {
  const [mode, ...args] = process.argv.slice(2);
  const root = process.env.SIGNAL392_VERIFY_ROOT;
  const read = reader(root);
  if (mode) {
    let result;
    if ((mode === 'stamp' && args.length === 1) || (mode === 'check-stamp' && args.length === 2)) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(args[0])) hash.update(chunk);
      const digest = hash.digest('hex');
      if (mode === 'stamp')
        result = await requirePro(process.env.SIGNAL392_VERIFY_LICENSE, undefined, fetch, digest);
      else {
        const proof = JSON.parse(readFileSync(args[1], 'utf8'));
        // Historical sandbox receipts can be checked offline only.
        const receipt = verifyReceipt(
          proof,
          JSON.parse(proof.payload).test === true ? archivedSandbox : undefined,
        );
        if (receipt.reportHash !== digest) throw Error('LICENSE_REJECTED');
        result = { digest, issued: receipt.issued, test: receipt.test, signatureValid: true };
      }
    } else if (mode === 'subscription' && !args.length) {
      const { status, through, test } = verifyReceipt(
        await requirePro(process.env.SIGNAL392_VERIFY_LICENSE),
      );
      result = {
        status,
        through,
        test,
        ...(status === 'cancelled' ? { cancelsOn: through, message: 'Cancels on ' + through } : {}),
      };
    } else if (mode === 'reconcile' && args.length === 0) result = await configured();
    else if (mode === 'compare' && args.length >= 3)
      result = compare(read, pair.parse({ source: args[0], target: args[1], keys: args.slice(2) }));
    else if (mode === 'replay' && args.length === 1)
      result = await replay(read, { receipt: file.parse(args[0]) });
    else throw Error('INVALID_INPUT');
    console.log(JSON.stringify(result, null, 2));
    if (result.result === 'BLOCK' || (result.gate && result.gate !== 'GO')) process.exitCode = 1;
    return;
  }
  const server = new McpServer({ name: 'signal392-verify', version: '0.4.3' });
  function register(name, description, inputSchema, execute, openWorldHint = false) {
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: {
          ...annotations,
          openWorldHint,
          ...(name === 'reconcile_migration' ? { readOnlyHint: false, idempotentHint: false } : {}),
        },
      },
      async (params, extra) => {
        try {
          const report = await execute(params, extra.signal);
          return {
            content: [{ type: 'text', text: JSON.stringify(report) }],
            structuredContent: report,
          };
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: failure(e) }] };
        }
      },
    );
  }
  register(
    'reconcile_migration',
    'Run the operator-configured read-only database or CSV comparison. Writes a new local exception report. Returns only aggregate findings.',
    z.strictObject({}),
    (_, signal) => configured(signal),
    true,
  );
  register(
    'compare_snapshots',
    'Compare two local CSVs or flat JSON arrays by key columns. Use basenames in the configured directory. MATCH only means exact snapshot parity.',
    pair,
    (p) => compare(read, p),
  );
  register(
    'replay_lab_receipt',
    'Recompute a synthetic Signal392 Migration Lab evidence JSON file. Consistency does not authenticate an approval.',
    z.strictObject({ receipt: file }),
    (p) => replay(read, p),
  );
  register(
    'verify_suite',
    'Pro batch of up to ten comparisons. Checks subscription access with the configured Verify service before reading files.',
    z.strictObject({ pairs: z.array(pair).min(1).max(10) }),
    (p) => suite(read, p.pairs, () => requirePro(process.env.SIGNAL392_VERIFY_LICENSE)),
    true,
  );
  await server.connect(new StdioServerTransport());
}
start().catch((e) => {
  console.error(failure(e));
  process.exitCode = 2;
});
