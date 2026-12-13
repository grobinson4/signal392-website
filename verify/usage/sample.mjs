import { createHash, randomUUID, verify } from 'node:crypto';
import { resolve } from 'node:path';
import { compare, reader } from '../core.mjs';
import { operator, agents, sandboxWorker } from './service.mjs';

export async function sample(db, customer, { privateKey, publicKey }) {
  const admin = operator(db),
    api = agents(db),
    worker = sandboxWorker(db, privateKey);
  const account = await admin.enroll({
    customer,
    route: 'metered',
    proAccess: 'excluded',
    monthly: 2500,
  });
  const agent = await admin.agent(account, { perCall: 50, daily: 1000 });
  const { token, fingerprint } = await admin.issue(agent, 'issue', 120);
  try {
    const report = compare(reader(resolve(import.meta.dirname, '../examples')), {
      source: 'source.csv',
      target: 'target.csv',
      keys: ['id'],
    });
    const digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
    const input = { operation: randomUUID(), digest, result: report.result };
    await api.reserve(token, input);
    // Discard the completed response, as if the connection dropped after commit.
    await worker(account, input.operation, 'complete');
    const { receipt } = await api.reserve(token, input);
    const [event] = await db`select m.identifier,o.receipt_id from verify_usage.meter_outbox m
      join verify_usage.operations o using(account,operation) where m.account=${account} and m.operation=${input.operation}`;
    if (
      !receipt ||
      receipt.id !== event.receipt_id ||
      JSON.parse(receipt.payload).digest !== digest ||
      !verify(
        null,
        Buffer.from(receipt.payload),
        publicKey,
        Buffer.from(receipt.signature, 'base64'),
      )
    )
      throw Error('INVALID_REPLAY');
    return { result: report.result, receipt: receipt.id, identifier: event.identifier };
  } finally {
    await admin.revoke(fingerprint);
  }
}
