// Private, sandbox-only service. Never hand a SQL client or the operator API to agents.
import { randomUUID, randomBytes, createHash, sign } from 'node:crypto';
import { z } from 'zod';
import { policy, quote, reject } from './policy.mjs';

const id = z.uuid().transform((v) => v.toLowerCase());
const cents = (max) => z.number().int().min(0).max(max);
const route = z.enum(['pro', 'metered', 'direct', 'unknown', 'suspended']);
const enrollment = z.strictObject({
  customer: z.string().regex(/^cus_[a-zA-Z0-9]{1,80}$/),
  route,
  proAccess: z.enum(['included', 'excluded', 'unavailable']),
  monthly: cents(policy.monthlyAccount),
});
const limits = z.strictObject({ perCall: cents(policy.maxCall), daily: cents(policy.dailyAgent) });
const request = z.strictObject({
  operation: id,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  result: z.enum(['MATCH', 'BLOCK']),
});
const hash = (token) => createHash('sha256').update(token).digest('hex');
const view = (o) => ({
  operation: o.operation,
  state: o.state,
  route: o.route,
  cents: o.cents,
  version: o.version,
  currency: policy.currency,
  deadline: o.deadline,
  ...(o.state === 'issued'
    ? { receipt: { id: o.receipt_id, payload: o.payload, signature: o.signature } }
    : {}),
});

// This module must never be exposed as an MCP tool.
export function operator(db) {
  return {
    async enroll(input) {
      const { customer, route: requested, monthly, proAccess } = enrollment.parse(input);
      // Trusted fixture entitlement, never inferred from an agent's request.
      const route =
        requested === 'suspended'
          ? 'suspended'
          : proAccess === 'unavailable'
            ? 'unknown'
            : proAccess === 'included'
              ? 'pro'
              : requested === 'pro'
                ? 'unknown'
                : requested;
      const account = randomUUID();
      await db`insert into verify_usage.accounts values(${account},${customer},${route},${monthly},${policy.directPilot})`;
      return account;
    },
    async agent(account, input) {
      const { perCall, daily } = limits.parse(input);
      const agent = randomUUID();
      await db`insert into verify_usage.agents values(${agent},${id.parse(account)},${perCall},${daily})`;
      return agent;
    },
    async issue(agent, scope, seconds) {
      const token = 'sva_test_' + randomBytes(32).toString('hex');
      const fingerprint = hash(token);
      await db`insert into verify_usage.credentials(digest,agent,scope,expires) values
      (${fingerprint},${id.parse(agent)},${z.enum(['issue', 'read']).parse(scope)},clock_timestamp()+${z
        .number()
        .int()
        .min(1)
        .max(86400 * 30)
        .parse(seconds)} * interval '1 second')`;
      return { token, fingerprint };
    },
    async revoke(fingerprint) {
      await db`update verify_usage.credentials set revoked=clock_timestamp() where digest=${z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .parse(fingerprint)} and revoked is null`;
    },
    async reviewQueue() {
      // Flag uncertain attempts for an operator, never infer payment or refund from elapsed time.
      return db`select account,operation,provider_ref,attempted,
        attempted + ${policy.refundHours} * interval '1 hour' as review_by
        from verify_usage.operations where state='pending' order by attempted`;
    },
    async suspend(account) {
      await db`update verify_usage.accounts set route='suspended' where id=${id.parse(account)}`;
    },
  };
}

// Lock before taking the spend snapshot. All mutators serialize on the same account row.
// READ COMMITTED gives the next statement a fresh view after a competing commit.
async function locked(db, account, fn) {
  return db.begin('isolation level read committed', async (tx) => {
    const [a] = await tx`select * from verify_usage.accounts where id=${account} for update`;
    if (!a) reject('DENIED');
    await tx`update verify_usage.operations set state='failed',settled=clock_timestamp()
      where account=${account} and state='reserved' and deadline<=clock_timestamp()`;
    return fn(tx, a);
  });
}
async function access(db, token, write, fn) {
  if (typeof token !== 'string' || !/^sva_test_[0-9a-f]{64}$/.test(token)) reject('DENIED');
  const digest = hash(token);
  const [owner] =
    await db`select account from verify_usage.agents g join verify_usage.credentials c on g.id=c.agent where c.digest=${digest}`;
  if (!owner) reject('DENIED');
  return locked(db, owner.account, async (tx, a) => {
    const [g] =
      await tx`select g.*,c.scope from verify_usage.agents g join verify_usage.credentials c on g.id=c.agent
      where c.digest=${digest} and g.account=${a.id} and c.revoked is null and c.expires>clock_timestamp() for share of c,g`;
    if (!g || (write && g.scope !== 'issue')) reject('DENIED');
    return fn(tx, a, g);
  });
}
export function agents(db) {
  return {
    usage: (token) =>
      access(db, token, false, async (tx, a, g) => {
        if (!['metered', 'pro'].includes(a.route)) reject('BILLING_UNAVAILABLE');
        const rows = await tx`select agent,cents,state,receipt_id,payload,signature,
          settled is null or settled>=date_trunc('day',statement_timestamp(),'UTC') as today
          from verify_usage.operations where account=${a.id}
          and state in ('issued','reserved','pending')
          and (settled is null or settled>=date_trunc('month',statement_timestamp(),'UTC'))
          order by created,operation`;
        const own = rows.filter(x => x.agent === g.id);
        const sum = list => list.reduce((total, x) => total + x.cents, 0);
        const issued = own.filter(x => x.state === 'issued');
        return {
          agent: g.id, units: issued.length, estimatedCents: sum(issued),
          reservedCents: sum(own) - sum(issued),
          teamRemaining: Math.max(0, a.monthly - sum(rows)),
          dailyRemaining: Math.max(0, g.daily - sum(own.filter(x => x.today))),
          receipts: issued.map(({receipt_id: id, payload, signature}) => ({id, payload, signature})),
        };
      }),
    directIdentity: (token, write=false) => access(db,token,write,(_,a,g)=>{
      if(a.route!=='direct') reject('BILLING_UNAVAILABLE');
      return {account:a.id,agent:g.id,customer:a.customer};
    }),
    price: (token) => access(db, token, false, (_, a) => quote(a.route)),
    read: (token, operation) =>
      access(db, token, false, async (tx, a, g) => {
        const [o] =
          await tx`select * from verify_usage.operations where account=${a.id} and operation=${id.parse(operation)} and agent=${g.id}`;
        if (!o) reject('NOT_FOUND');
        return view(o);
      }),
    reserve: (token, input) =>
      access(db, token, true, async (tx, a, g) => {
        const r = request.parse(input);
        const [old] =
          await tx`select * from verify_usage.operations where account=${a.id} and operation=${r.operation}`;
        if (old) {
          if (old.agent !== g.id) reject('NOT_FOUND');
          if (old.digest !== r.digest || old.result !== r.result) reject('CONFLICT');
          return view(old);
        }
        const q = quote(a.route);
        if (q.cents > g.per_call) reject('CALL_LIMIT');
        // Unsettled reservations follow the account across UTC boundaries.
        const [usage] = await tx`select
        coalesce(sum(cents) filter(where agent=${g.id} and (settled is null or settled>=date_trunc('day',statement_timestamp(),'UTC'))),0)::int as daily,
        coalesce(sum(cents) filter(where settled is null or settled>=date_trunc('month',statement_timestamp(),'UTC')),0)::int as monthly,
        (select coalesce(sum(cents),0)::int from verify_usage.operations
          where account=${a.id} and route='direct' and state in ('reserved','pending','issued','refunded')) as pilot
        from verify_usage.operations where account=${a.id} and state in ('reserved','pending','issued')`;
        if (usage.daily + q.cents > g.daily) reject('DAY_LIMIT');
        if (usage.monthly + q.cents > a.monthly) reject('MONTH_LIMIT');
        if (q.route === 'direct' && usage.pilot + q.cents > a.pilot) reject('PILOT_LIMIT');
        const [o] =
          await tx`insert into verify_usage.operations(account,operation,agent,digest,result,version,route,cents,state,deadline)
        values(${a.id},${r.operation},${g.id},${r.digest},${r.result},${q.version},${q.route},${q.cents},'reserved',
        clock_timestamp()+${policy.reservationSeconds} * interval '1 second') returning *`;
        return view(o);
      }),
  };
}

// Internal fixture adapter only. No Stripe calls. A payment attempt must be persisted
// BEFORE external work. An unknown outcome must never be released by timeout.
export function sandboxWorker(db, key) {
  if (key?.type !== 'private' || key.asymmetricKeyType !== 'ed25519') reject('TEST_KEY_REQUIRED');
  return async (account, operation, event, reference = null) => {
    id.parse(account);
    id.parse(operation);
    z.enum(['attempt', 'unknown', 'paid', 'failed', 'complete', 'refunded']).parse(event);
    if (reference !== null)
      z.string()
        .regex(/^sim_[A-Za-z0-9_-]{1,100}$/)
        .parse(reference);
    return locked(db, account, async (tx, a) => {
      const [o] =
        await tx`select * from verify_usage.operations where account=${account} and operation=${operation} for update`;
      if (!o) reject('NOT_FOUND');
      const direct = o.route === 'direct';
      if (
        o.provider_ref !== reference &&
        !(event === 'attempt' && o.state === 'reserved' && direct && reference)
      )
        reject('REFERENCE_MISMATCH');
      if (['issued', 'failed', 'refunded'].includes(o.state)) return view(o);
      if (event === 'unknown' && o.state === 'pending') return view(o);
      if (event === 'attempt' && direct && reference) {
        if (o.state === 'pending') return view(o);
        if (a.route !== o.route) reject('BILLING_UNAVAILABLE');
        const [pending] =
          await tx`update verify_usage.operations set state='pending',attempted=clock_timestamp(),provider_ref=${reference}
          where account=${account} and operation=${operation} returning *`;
        return view(pending);
      }
      if (event === 'failed' || (event === 'refunded' && o.state === 'pending')) {
        const [closed] =
          await tx`update verify_usage.operations set state=${event},settled=clock_timestamp()
          where account=${account} and operation=${operation} returning *`;
        return view(closed);
      }
      if (direct ? event !== 'paid' || o.state !== 'pending' : event !== 'complete')
        reject('INVALID_TRANSITION');
      if (a.route !== o.route) reject('BILLING_UNAVAILABLE');
      const receipt = randomUUID();
      const payload = JSON.stringify({
        aud: 'signal392-verify/usage-pilot',
        test: true,
        receipt,
        account: o.account,
        agent: o.agent,
        operation: o.operation,
        digest: o.digest,
        result: o.result,
        route: o.route,
        version: o.version,
        cents: o.cents,
        currency: policy.currency,
        issued: Date.now(),
      });
      const signature = sign(null, Buffer.from(payload), key).toString('base64');
      const [issued] =
        await tx`update verify_usage.operations set state='issued',receipt_id=${receipt},payload=${payload},
        signature=${signature},settled=clock_timestamp() where account=${account} and operation=${operation} returning *`;
      return view(issued);
    });
  };
}
