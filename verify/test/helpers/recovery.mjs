import {monitor7} from '../../usage/monitor7.mjs';
import {scan,lowerCap} from '../../usage/watch.mjs';
import assert from 'node:assert/strict';
import {merchant,offer,directHandler} from '../../usage/direct.mjs';
import {recover} from '../../usage/rescue.mjs';
import {rescuePilot} from '../../usage/rescue-pilot.mjs';
import {sandboxWorker} from '../../usage/service.mjs';

export async function recoveryTests({db,t,admin,api,setup,request,privateKey}){
  const payments=[],refunds=[];
  let grants=0,refundCalls=0,loseRefund=false,hide=false;
  const provider={
    wallet:async()=> 'spt_m6_'+(++grants),
    charge:async(_,binding)=>{
      const id='pi_rescue'+payments.length;
      payments.push({id,status:'succeeded',amount:200,amount_received:200,currency:'usd',livemode:false,
        latest_charge:{payment_intent:id,paid:true,livemode:false,disputed:false,amount:200,currency:'usd',amount_refunded:0},
        metadata:{verify_binding:binding,pilot:'verify_m5'}});
      return id;
    },
    retrieve:async id=>payments.find(p=>p.id===id),
    find:async binding=>({has_more:false,data:hide?[]:payments.filter(p=>p.metadata.verify_binding===binding)}),
    refunds:async id=>({has_more:false,data:refunds.filter(x=>x.payment_intent===id)}),
    refund:async(id,binding)=>{
      refundCalls++;
      const r={id:'re_rescue'+refunds.length,status:'succeeded',livemode:false,currency:'usd',amount:200,
        payment_intent:id,metadata:{verify_binding:binding}};
      refunds.push(r);
      (await provider.retrieve(id)).latest_charge.amount_refunded=200;
      if(loseRefund)throw Error('LOST_REFUND_REPLY');
      return r;
    },
    retrieveRefund:async id=>refunds.find(r=>r.id===id)
  };
  await t.test('M6 lost charge reply, interrupted delivery, refund, budget and safe restart',async t=>{
    const trace=[];
    let searches=0,waits=0;
    const lagged={...provider,find:async binding=>{
      searches++;
      if(searches>1&&searches<=17)return {has_more:false,data:[]};
      return provider.find(binding);
    }};
    const run=(resume=false)=>rescuePilot(db,lagged,(...args)=>trace.push(args),async()=>{waits++;},resume);
    await assert.rejects(run(true),/M6_ATTEMPT_NOT_FOUND/);
    await assert.rejects(run(),/M6_SEARCH_PENDING_KEEP_DATABASE/);
    assert.deepEqual([payments.length,grants,refundCalls,waits],[1,1,0,14]);
    const ambiguous={...provider,find:async()=>({has_more:false,data:[payments[0],payments[0]]})};
    await assert.rejects(rescuePilot(db,ambiguous,()=>{},async()=>assert.fail(),true),/M6_REVIEW_REQUIRED/);
    const first=await run(true);
    assert.equal(waits,15);
    assert.deepEqual(await run(true),first);
    assert.deepEqual([payments.length,refundCalls,grants],[2,1,2]);
    assert.equal(first.evidence[1].receipt,null);
    assert.equal(first.pilotRemaining,600);
    assert.ok(!JSON.stringify(trace).includes('spt_'));
    t.diagnostic(JSON.stringify({trace,audit:first.audit,refund:first.evidence[1].refund,grants,refundCalls}));
  });
  async function scenario(){
    const a=await setup('direct'),r=request();
    const [{customer}]=await db`select customer from verify_usage.accounts where id=${a.account}`;
    const m={authorized:true,agent:a.agent,account:a.account,merchant,service:offer.service,customer,
      currency:'USD',call:200,daily:1000,pilot:1000,expires:Date.now()+60000};
    const handler=directHandler(db,privateKey,{...provider,charge:async(...args)=>{
      await provider.charge(...args);throw Error('DROPPED');
    }},m);
    const post=(proof,spt)=>handler('POST','/v1/receipts',a.token,r,proof,spt);
    const challenge=(await post()).body.challenge;
    const recoverOne=options=>recover(db,privateKey,provider,a.account,r.operation,options);
    return {a,r,m,post,challenge,recoverOne,handler};
  }
  await t.test('M6 expired, altered, replayed and revoked authority plus tenant isolation',async()=>{
    const x=await scenario(),y=await scenario();
    const grant=await provider.wallet();
    x.m.call=201;
    await assert.rejects(x.post(x.challenge,grant),/APPROVAL_REQUIRED/);
    x.m.call=200;
    x.m.expires=Date.now()-100;
    await assert.rejects(x.post(x.challenge,grant),/APPROVAL_REQUIRED/);
    x.m.expires=Date.now()+400000;
    const proof=(await x.post()).body.challenge;
    assert.equal((await x.post(proof,grant)).status,202);
    await assert.rejects(y.post(y.challenge,grant),/CONFLICT/);
    await assert.rejects(y.handler('GET','/v1/receipts/'+x.r.operation,y.a.token),/NOT_FOUND/);
    await admin.revoke(y.a.fingerprint);
    await assert.rejects(y.post(y.challenge,await provider.wallet()),/DENIED/);
    assert.equal(payments.length,3);
    hide=true;
    assert.equal(await x.recoverOne(),'pending');
    hide=false;
    assert.equal(await x.recoverOne(),'issued');
    payments.at(-1).latest_charge.disputed=true;
    assert.equal(await x.recoverOne(),'review');
    const row=await api.read(x.a.token,x.r.operation);
    assert.equal(row.state,'issued');
    assert.ok(row.receipt.signature);
    assert.equal(refundCalls,1);
  });
  await t.test('M6 failed intent releases only a confirmed canceled hold',async()=>{
    const x=await scenario();
    await x.post(x.challenge,await provider.wallet());
    const p=payments.at(-1);
    p.status='processing';p.amount_received=0;
    assert.equal(await x.recoverOne(),'pending');
    p.status='canceled';
    assert.equal(await x.recoverOne(),'failed');
    assert.equal((await api.read(x.a.token,x.r.operation)).state,'failed');
  });
  await t.test('M6 pending refund blocks issuance and preserves the hold until confirmed',async()=>{
    const x=await scenario();
    await x.post(x.challenge,await provider.wallet());
    const pending={...provider,retrieveRefund:async id=>({...await provider.retrieveRefund(id),status:'pending'})};
    const before=refundCalls;
    assert.equal(await recover(db,privateKey,pending,x.a.account,x.r.operation,{unrecoverable:true}),'pending');
    assert.equal((await api.read(x.a.token,x.r.operation)).state,'pending');
    const [audit]=await db`select deadline>now()+interval '22 hours' and deadline<=now()+interval '23 hours' as timely
      from verify_usage.direct_attempts where account=${x.a.account}`;
    assert.equal(audit.timely,true);
    const work=sandboxWorker(db,privateKey);
    await assert.rejects(work(x.a.account,x.r.operation,'paid','sim_m5_'+payments.at(-1).metadata.verify_binding),
      /DELIVERY_BLOCKED/);
    assert.equal(await x.recoverOne(),'refunded');
    assert.equal(refundCalls,before+1);
  });
  await t.test('M6 deadline refund survives lost acknowledgement, retries and stale workers',async()=>{
    const x=await scenario();
    await x.post(x.challenge,await provider.wallet());
    await db`update verify_usage.direct_attempts set deadline=now()-interval '1 second'
      where account=${x.a.account}`;
    loseRefund=true;
    await assert.rejects(x.recoverOne(),/LOST_REFUND_REPLY/);
    loseRefund=false;
    const work=sandboxWorker(db,privateKey);
    await assert.rejects(work(x.a.account,x.r.operation,'paid','sim_m5_'+payments.at(-1).metadata.verify_binding),
      /DELIVERY_BLOCKED/);
    const states=await Promise.all(Array.from({length:6},()=>x.recoverOne()));
    assert.ok(states.every(s=>s==='refunded'));
    assert.equal(refundCalls,3);
    for(let n=0;n<4;n++)await api.reserve(x.a.token,request());
    await assert.rejects(api.reserve(x.a.token,request()),/PILOT_LIMIT/);
    const item=await x.handler('GET','/v1/receipts/'+x.r.operation,x.a.token);
    assert.equal(item.body.receipt,undefined);
    assert.deepEqual(item.body.notifications.map(n=>n.kind),['refund_requested','refunded']);
    assert.equal((await x.post()).body.state,'refunded');
  });
  await t.test('M7 terminal audit, dispute, provider lag and lower-only cap',async()=>{
    const watch={...provider,pilot:'verify_m6',retrieve:async id=>{
      const p=await provider.retrieve(id);
      return {...p,metadata:{...p.metadata,pilot:'verify_m6'}};
    }};
    const before=[grants,refundCalls,payments.length];
    await db.begin(async tx=>{
      const reports=[];
      const once=()=>monitor7(tx,watch,['--once'],r=>reports.push(r));
      await assert.rejects(once(),/WORKER_LOCK_LOST/);
      await tx`select pg_advisory_xact_lock(39203::bigint)`;
      await once();
      assert.equal(reports.length,1);
      assert.equal(reports[0].remaining,600);
    });
    const report=await scan(db,watch,true);
    assert.deepEqual(report.items.map(i=>i.health),['verified','verified']);
    assert.deepEqual([report.gross,report.refunded,report.remaining],[400,200,600]);
    payments[0].latest_charge.disputed=true;
    assert.equal((await scan(db,watch)).items[0].health,'review');
    payments[0].latest_charge.disputed=false;
    hide=true;
    assert.equal((await scan(db,watch)).items[0].health,'waiting');
    hide=false;
    assert.equal(await lowerCap(db,400),400);
    assert.equal((await scan(db,watch)).remaining,0);
    await assert.rejects(lowerCap(db,1000),/INCREASE_DENIED/);
    assert.deepEqual([grants,refundCalls,payments.length],before);
  });
  await t.test('M7 monitor is passive until authorized, recovers once after timeout',async()=>{
    const x=await scenario();
    await x.post(x.challenge,await provider.wallet());
    const p=payments.at(-1);
    p.metadata.pilot='verify_m6';
    const watch={...provider,pilot:'verify_m6'};
    const [original]=await db`select * from verify_usage.m6_demo`;
    try{
      await db`update verify_usage.m6_demo set account=${x.a.account},agent=${x.a.agent},refund=${x.r.operation}`;
      const before=refundCalls;
      assert.equal((await scan(db,watch)).held,200);
      assert.equal(refundCalls,before);
      loseRefund=true;
      assert.equal((await scan(db,watch,true)).items[0].health,'review');
      loseRefund=false;
      assert.equal((await scan(db,watch,true)).items[0].health,'verified');
      assert.equal((await scan(db,watch,true)).refunded,200);
      assert.equal(refundCalls,before+1);
    }finally{
      await db`update verify_usage.m6_demo set account=${original.account},agent=${original.agent},refund=${original.refund}`;
    }
  });
}
