// Private recovery worker. The provider interface here never initiates a charge.
import {sandboxWorker} from './service.mjs';

function requireSafe(ok){if(!ok)throw Error('PAYMENT_REVIEW');}
async function notice(tx,a,o,kind){
  await tx`insert into verify_usage.direct_notices(account,operation,kind)
    values(${a},${o},${kind}) on conflict do nothing`;
}
export async function remember(db,a,o,id){
  requireSafe(/^pi_[a-zA-Z0-9]+$/.test(id));
  const [row]=await db`update verify_usage.direct_attempts set payment=${id}
    where account=${a} and operation=${o} and (payment is null or payment=${id}) returning payment`;
  requireSafe(row);
}
function validate(p,id,binding,pilot='verify_m5'){
  requireSafe(p.id===id && p.livemode===false && p.currency==='usd' && p.amount===200 &&
    p.metadata?.verify_binding===binding && p.metadata.pilot===pilot);
}

export async function recover(db,key,provider,a,o,{unrecoverable=false}={}){
  const [attempt]=await db`select x.payment,r.provider_ref,r.state from verify_usage.direct_attempts x
    join verify_usage.operations r using(account,operation) where x.account=${a} and x.operation=${o}
    and r.route='direct' and r.cents=200`;
  requireSafe(attempt && /^sim_m5_[a-f0-9]{64}$/.test(attempt.provider_ref));
  const binding=attempt.provider_ref.slice(7);
  if(attempt.state==='failed'||attempt.state==='refunded')return attempt.state;
  let id=attempt.payment;
  if(!id){
    const list=await provider.find(binding);
    requireSafe(list.has_more===false&&list.data.length<=1);
    if(!list.data.length)return 'pending'; // Search lag is not evidence of failure.
    id=list.data[0].id;
    requireSafe(/^pi_[A-Za-z0-9]+$/.test(id));
  }
  let p=await provider.retrieve(id);
  validate(p,id,binding,provider.pilot);
  await remember(db,a,o,id);
  if(p.status==='requires_payment_method'&&p.amount_received===0&&provider.cancel){
    await provider.cancel(id,binding);
    p=await provider.retrieve(id);
    validate(p,id,binding,provider.pilot);
  }
  if(p.status==='canceled'&&p.amount_received===0){
    return db.begin(async tx=>{
      const [row]=await tx`update verify_usage.operations set state='failed',settled=clock_timestamp()
        where account=${a} and operation=${o} and state='pending' and not exists
          (select from verify_usage.direct_payments where account=${a} and operation=${o}) returning state`;
      requireSafe(row);
      await notice(tx,a,o,'failed');
      return row.state;
    });
  }
  if(p.status!=='succeeded'||p.amount_received!==200)return 'pending';
  const charge=p.latest_charge;
  requireSafe(charge?.livemode===false && charge.payment_intent===id && charge.paid===true &&
    charge.amount===200 && charge.currency==='usd' && typeof charge.disputed==='boolean');
  const decision=await db.begin(async tx=>{
    const [r]=await tx`select state,deadline_expired from verify_usage.operations op
      join lateral (select deadline<=clock_timestamp() as deadline_expired from verify_usage.direct_attempts
      where account=op.account and operation=op.operation) x on true
      where op.account=${a} and op.operation=${o} for update of op`;
    if(charge.disputed){
      await tx`insert into verify_usage.direct_disputes(account,operation,payment)
        values(${a},${o},${id}) on conflict do nothing`;
      await notice(tx,a,o,'disputed');
      return 'review';
    }
    if(r.state!=='pending')return r.state;
    const [dispute]=await tx`select payment from verify_usage.direct_disputes where account=${a} and operation=${o}`;
    if(dispute)return 'review';
    await tx`insert into verify_usage.direct_payments(account,operation,payment,binding)
      values(${a},${o},${id},${binding}) on conflict(account,operation) do nothing`;
    const [saved]=await tx`select payment,binding from verify_usage.direct_payments where account=${a} and operation=${o}`;
    requireSafe(saved.payment===id&&saved.binding===binding);
    const [prior]=await tx`select payment from verify_usage.direct_refunds where account=${a} and operation=${o}`;
    if(prior)return 'refund';
    requireSafe(charge.amount_refunded===0);
    if(!unrecoverable&&!r.deadline_expired)return 'deliver';
    await tx`insert into verify_usage.direct_refunds(account,operation,payment) values(${a},${o},${id})`;
    await notice(tx,a,o,'refund_requested');
    return 'refund';
  });
  if(decision==='deliver'){
    return (await sandboxWorker(db,key)(a,o,'paid',attempt.provider_ref)).state;
  }
  if(decision!=='refund')return decision;
  // The refund decision is committed before the first external call. Serialize
  // the read-before-write and reuse the same provider key even after a lost reply.
  return db.begin(async tx=>{
    const [row]=await tx`select *,requested>clock_timestamp()-interval '23 hours' as fresh
      from verify_usage.direct_refunds where account=${a} and operation=${o} for update`;
    if(row.status==='succeeded')return 'refunded';
    if(row.status==='review')return 'review';
    const [dispute]=await tx`select payment from verify_usage.direct_disputes where account=${a} and operation=${o}`;
    if(dispute)return 'review';
    const list=await provider.refunds(id);
    requireSafe(list.has_more===false&&list.data.length<=1);
    let refund=list.data[0];
    if(!refund){
      if(row.refund||!row.fresh||charge.amount_refunded!==0)return 'review';
      refund=await provider.refund(id,binding);
    }
    requireSafe(/^re_[A-Za-z0-9]+$/.test(refund.id)&&(!row.refund||row.refund===refund.id));
    const verified=await provider.retrieveRefund(refund.id);
    requireSafe(verified.id===refund.id && verified.livemode!==true && verified.payment_intent===id &&
      verified.currency==='usd' && verified.amount===200 && verified.metadata?.verify_binding===binding);
    const status=verified.status==='succeeded'?'succeeded':verified.status==='pending'?'pending':'review';
    await tx`update verify_usage.direct_refunds set status=${status},refund=${verified.id}
      where account=${a} and operation=${o}`;
    if(status==='review')await notice(tx,a,o,'refund_review');
    if(status!=='succeeded')return status;
    const [done]=await tx`update verify_usage.operations set state='refunded',settled=clock_timestamp()
      where account=${a} and operation=${o} and state='pending' returning state`;
    requireSafe(done);
    await notice(tx,a,o,'refunded');
    return done.state;
  });
}
