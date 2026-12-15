import test from 'node:test';
import assert from 'node:assert/strict';
import {createPublicKey,verify} from 'node:crypto';
import {keys,merchant,settle,stripe} from '../usage/hosted/settle.mjs';

function fixture(){
  const id='pi_sandbox7',binding='a'.repeat(64);
  const job={operation:crypto.randomUUID(),account:crypto.randomUUID(),agent:crypto.randomUUID(),digest:'d'.repeat(64),
    result:'MATCH',state:'pending',binding,created:new Date().toISOString()};
  const common={amount:200,currency:'usd',metadata:{pilot:'verify_m7',verify_binding:binding},livemode:false};
  const charge={...common,paid:true,disputed:false,amount_refunded:0,payment_intent:id};
  const p={...common,id,amount_received:200,status:'succeeded',latest_charge:charge};
  const notes=[],calls=[];
  const api={search:async()=>({has_more:false,data:[p]}),intent:async()=>p,
    notes:async()=>({has_more:false,data:notes}),refund:async()=>{
      calls.push(id);
      notes.push({...common,payment_intent:id,id:'re_test7',status:'succeeded'});
      charge.amount_refunded=200;
      throw Error('lost response');
    }};
  return {job,p,api,calls,notes};
}

test('hosted M7 signs once and verifies the persisted sandbox identity',async()=>{
  const {job,api}=fixture(),pair=await keys();
  const patch=await settle(job,api,async()=>pair);
  const {payload,signature}=patch.receipt;
  assert.equal(patch.state,'issued');
  assert.ok(verify(null,Buffer.from(payload),createPublicKey({key:Buffer.from(pair.publicKey,'base64'),
    format:'der',type:'spki'}),Buffer.from(signature,'base64')));
  const signed=JSON.parse(payload);
  assert.deepEqual([signed.account,signed.operation,signed.digest,signed.cents,signed.test],
    [job.account,job.operation,job.digest,200,true]);
  assert.deepEqual(await settle({...job,...patch},null,null),{});
  await assert.rejects(settle(job,api,async()=>({...pair,publicKey:(await keys()).publicKey})),/KEY_MISMATCH/);
});

test('hosted M7 missing, ambiguous, failed and unsafe payment evidence',async()=>{
  for(const change of [
    p=>p.livemode=true,p=>p.metadata.pilot='verify_m6',p=>p.amount=500,p=>p.latest_charge.disputed=true,
    p=>p.latest_charge.amount_refunded=100,p=>p.metadata.verify_binding='b'.repeat(64)
  ]){
    const {job,p,api}=fixture();
    change(p);
    assert.equal((await settle(job,api)).state,'review');
  }
  const {job,p,api}=fixture();
  assert.equal((await settle({...job,conflict:true},api)).state,'review');
  assert.equal((await settle({...job,observed:'pi_other'},api)).state,'review');
  p.status='canceled';p.amount_received=0;
  assert.equal((await settle(job,api)).state,'failed');
  api.search=async()=>({data:[p,p],has_more:false});
  assert.equal((await settle(job,api)).state,'review');
  api.search=async()=>({data:[],has_more:false});
  assert.deepEqual(await settle(job,api),{});
});

test('hosted M7 commits refund decision first and recovers lost acknowledgement once',async()=>{
  const {job,api,calls,notes}=fixture();
  job.created=new Date(Date.now()-24*3600000).toISOString();
  Object.assign(job,await settle(job,api));
  assert.equal(job.state,'refunding');
  assert.equal(calls.length,0);
  assert.equal((await settle({...job,refund_started:job.created},api)).state,'review');
  await assert.rejects(settle(job,api),/lost response/);
  notes[0].status='pending';
  Object.assign(job,await settle(job,api));
  assert.equal(job.state,'refunding');
  notes[0].status='succeeded';
  Object.assign(job,await settle(job,api));
  assert.equal(job.state,'refunded');
  assert.deepEqual(await settle(job,api),{});
  assert.equal(calls.length,1);
});

test('hosted M7 refuses live, unrestricted and wrong-account keys and pins refund key',async()=>{
  const calls=[];
  const send=async(url,opts)=>{
    calls.push([url,opts]);
    return Response.json({id:merchant});
  };
  for(const prefix of ['rk_live_','sk_test_','sk_live_'])
    await assert.rejects(stripe(prefix+'fixture',send),/RESTRICTED_TEST_KEY_REQUIRED/);
  assert.equal(calls.length,0);
  await assert.rejects(stripe('rk_test_fixture',async()=>Response.json({id:'wrong'})),/SANDBOX_MISMATCH/);
  const api=await stripe('rk_test_fixture',send);
  for(let n=0;n<2;n++)await api.refund('pi_test','a'.repeat(64));
  assert.equal(calls[1][0],'https://api.stripe.com/v1/refunds');
  assert.equal(calls[1][1].body.get('amount'),'200');
  assert.equal(calls[1][1].headers['Idempotency-Key'],calls[2][1].headers['Idempotency-Key']);
});
