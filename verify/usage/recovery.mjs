// Private sandbox adapter. Only trusted, normalized provider readbacks belong here.
// No HTTP route, webhook authentication, settlement or invoice finalization.
import { z } from 'zod';
const ref = z.string().regex(/^[a-z]+_[A-Za-z0-9_]{1,180}$/);
const context = z.strictObject({
  account: z.uuid(), customer: ref, subscription: ref, price: ref, meter: ref,
  start: z.int().nonnegative(), end: z.int().positive(),
}).refine(x => x.start < x.end);
const notice = z.strictObject({
  livemode: z.literal(false), event: ref, customer: ref,
  kind: z.enum(['failed','paid','rejected','corrected','credit']),
  invoice: ref.optional(), operation: z.uuid().optional(),
});
function requireMatch(ok) { if (!ok) throw Error('REVIEW_REQUIRED'); }
async function lock(tx, account, customer) {
  const [owner] = await tx`select id from verify_usage.accounts where id=${account}
    and customer=${customer} for update`;
  requireMatch(owner);
}

// Corrections attest a separately confirmed replacement. Never resend uncertain events.
// Credit input must be a confirmed one-unit credit note, not a request to move money.
export async function record(db, account, input) {
  const e = notice.parse(input);
  const {event,customer,kind,invoice=null,operation=null} = e;
  requireMatch(Boolean(operation) === ['rejected','corrected','credit'].includes(kind));
  requireMatch(Boolean(invoice) === ['failed','paid','credit'].includes(kind));
  requireMatch(!invoice || /^in_/.test(invoice));
  requireMatch(kind !== 'credit' || event.startsWith('cn_'));
  return db.begin(async tx => {
    await lock(tx,account,customer);
    const [old] = await tx`select * from verify_usage.billing_events where event=${event}`;
    if (old) {
      requireMatch(old.account===account && old.operation===operation && old.kind===kind && old.invoice===invoice);
      return 'duplicate';
    }
    if (operation) {
      const [item] = await tx`select state from verify_usage.meter_outbox
        where account=${account} and operation=${operation} and customer=${customer} for update`;
      requireMatch(item?.state === 'accepted');
      if (kind==='corrected') {
        const [prior] = await tx`select event from verify_usage.billing_events
          where account=${account} and operation=${operation} and kind='rejected'`;
        requireMatch(prior);
      }
    }
    await tx`insert into verify_usage.billing_events(event,account,kind,invoice,operation)
      values(${event},${account},${kind},${invoice},${operation})`;
    return 'recorded';
  });
}

// The caller supplies an independently bound subscription and half-open UTC window.
// Missing or paginated provider evidence always prevents a match.
export async function comparePeriod(db, scope, {summary, invoice, phase}) {
  const {account,customer,subscription,price,meter,start,end} = context.parse(scope);
  requireMatch(['daily','preflight'].includes(phase));
  return db.begin(async tx => {
    await lock(tx,account,customer);
    const [ledger] = await tx`select count(*)::int units,coalesce(sum(o.cents),0)::int cents,
      count(*) filter(where m.state='accepted' and m.customer=${customer})::int accepted,
      count(*) filter(where exists(select from verify_usage.billing_events r
        where r.account=o.account and r.operation=o.operation and r.kind='rejected'
        and not exists(select from verify_usage.billing_events c where c.account=o.account
        and c.operation=o.operation and c.kind='corrected' and c.recorded>r.recorded)))::int rejected,
      count(*) filter(where exists(select from verify_usage.billing_events b
        where b.account=o.account and b.operation=o.operation and b.kind='credit'))::int credited
      from verify_usage.operations o left join verify_usage.meter_outbox m using(account,operation)
      where o.account=${account} and o.settled>=to_timestamp(${start}) and o.settled<to_timestamp(${end})
      and o.route='metered' and o.state='issued'`;
    const [hold] = await tx`select invoice from verify_usage.unpaid where account=${account} limit 1`;
    const u = summary?.data?.[0], line = invoice?.lines?.data?.[0];
    const reasons = [];
    if (hold) reasons.push('unpaid');
    if (ledger.rejected || ledger.accepted !== ledger.units || ledger.units*50 !== ledger.cents)
      reasons.push('delivery');
    if (!(summary?.has_more===false && summary.data?.length===1 && u?.livemode===false &&
      u.meter===meter && u.start_time===start && u.end_time===end && u.aggregated_value===ledger.units))
      reasons.push('meter');
    if (phase==='preflight' || invoice != null) {
      if (!(invoice?.livemode===false && invoice.status==='draft' && /^in_(?!upcoming)[A-Za-z0-9]+$/.test(invoice.id)
        && invoice.customer===customer && invoice.currency==='usd' && invoice.subtotal===ledger.cents
        && (invoice.parent?.subscription_details?.subscription ?? invoice.subscription)===subscription
        && invoice.lines?.has_more===false && invoice.lines.data?.length===1
        && line?.period?.start===start && line.period.end===end
        && (line.pricing?.price_details?.price ?? line.price?.id)===price
        && line.quantity===ledger.units && line.amount===ledger.cents)) reasons.push('invoice');
    }
    const report = {phase,start,end,subscription,price,meter,...ledger,
      creditCents:ledger.credited*50, meterUnits:u?.aggregated_value??null,
      invoiceCents:invoice?.subtotal??null, invoice:invoice?.id??null,
      status: reasons.length ? 'quarantine' : 'matched', reasons};
    await tx`insert into verify_usage.billing_checks(account,evidence) values(${account},${tx.json(report)})`;
    return report;
  });
}

export async function usagePage(api, token) {
  const x = await api.usage(token);
  const money = n => '$' + (n/100).toFixed(2);
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Verify | Agent usage</title><style>
body{max-width:48rem;margin:6vh auto;padding:1rem;font:17px/1.6 system-ui;background:#f5f8fa;color:#102a43}
header{font-weight:bold;color:#075e58}section{background:white;border-left:5px solid #12766f;padding:1rem}
a{display:block;margin:.6rem 0;color:#075599;overflow-wrap:anywhere}small{overflow-wrap:anywhere}
</style><header>Signal392 Verify · Sandbox</header><h1>Agent usage</h1>
<small>${x.agent} · Current UTC month</small>
<section><strong>${x.units} signed receipts · ${money(x.estimatedCents)} estimated</strong><br>
Reserved ${money(x.reservedCents)}<br>Agent remaining today ${money(x.dailyRemaining)}<br>
Team remaining this month ${money(x.teamRemaining)}</section>
<h2>Signed receipts</h2>${x.receipts.map(r =>
  `<a download="${r.id}.json" href="data:application/json;base64,${Buffer.from(JSON.stringify(r)).toString('base64')}">Download ${r.id}</a>`
).join('') || 'No receipts yet.'}</html>`;
}
