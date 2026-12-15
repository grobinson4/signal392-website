import {createHash,generateKeyPairSync,randomUUID,verify} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {operator} from './service.mjs';
import {merchant,offer,client,listen,directHandler} from './direct.mjs';
import {recover} from './rescue.mjs';

function check(ok){if(!ok)throw Error('M6_REVIEW_REQUIRED');}

// One pair of synthetic operations per database. Never use a second operation
// for an uncertain payment, even when Stripe search has not caught up.
export async function rescuePilot(db,provider,trace=console.log,pause=sleep,resume=false){
  const admin=operator(db);
  let [demo]=await db`select * from verify_usage.m6_demo`;
  if(resume){
    if(!demo)throw Error('M6_ATTEMPT_NOT_FOUND');
    const [original]=await db`select 1 from verify_usage.direct_attempts
      where account=${demo.account} and operation=${demo.deliver}`;
    if(!original)throw Error('M6_ATTEMPT_NOT_FOUND');
  }
  if(!demo){
    const account=await admin.enroll({customer:'cus_VerifyM6Pilot',route:'direct',monthly:1000,proAccess:'excluded'});
    const agent=await admin.agent(account,{perCall:200,daily:1000});
    [demo]=await db`insert into verify_usage.m6_demo(singleton,account,agent,deliver,refund)
      values(true,${account},${agent},${randomUUID()},${randomUUID()}) returning *`;
  }
  const {account,agent,deliver,refund}=demo;
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const [issued]=await db`select state from verify_usage.operations where account=${account} and operation=${deliver}`;
  if(issued?.state!=='issued'){
    demo.public_key=publicKey.export({type:'spki',format:'pem'});
    await db`update verify_usage.m6_demo set public_key=${demo.public_key} where singleton`;
  }
  const mandate={authorized:true,merchant,service:offer.service,currency:'USD',account,agent,
    customer:'cus_VerifyM6Pilot',call:200,daily:1000,pilot:1000,expires:Date.now()+300000};
  const credential=await admin.issue(agent,'issue',600);
  let endpoint;
  try{
    // Faults occur AFTER Stripe accepts the payment, before delivery. The first
    // loses the entire reply. The second records the ID but cannot retrieve it.
    let current;
    const interrupted={...provider,charge:async(...args)=>{
      const id=await provider.charge(...args);
      if(current===deliver)throw Error('LOST_ACK');
      return id;
    },retrieve:async()=>{throw Error('DELIVERY_INTERRUPTED');}};
    endpoint=await listen(directHandler(db,privateKey,interrupted,mandate));
    const buyer=client(endpoint.origin,credential.token,mandate,provider.wallet,trace);
    const evidence=[];
    for(const operation of [deliver,refund]){
      current=operation;
      const input={operation,result:'MATCH',digest:createHash('sha256').update('M6 '+operation).digest('hex')};
      const first=resume&&operation===deliver?await buyer.status(operation):await buyer.purchase(input);
      check(['pending','issued','refunded'].includes(first.state));
      const expected=operation===deliver?'issued':'refunded';
      let state=first.state;
      for(let n=0;state==='pending'&&n<15;n++){
        if(n)await pause(5000);
        state=await recover(db,privateKey,provider,account,operation,{unrecoverable:operation===refund});
      }
      if(state==='pending')throw Error('M6_PENDING_KEEP_DATABASE');
      check(state===expected);
      const result=await buyer.status(operation);
      const retry=resume&&operation===deliver?await buyer.status(operation):await buyer.purchase(input);
      check(result.state===expected && retry.state===expected);
      if(operation===deliver){
        check(result.receipt.id===retry.receipt.id && verify(null,Buffer.from(result.receipt.payload),
          demo.public_key,Buffer.from(result.receipt.signature,'base64')));
        const signed=JSON.parse(result.receipt.payload);
        check(signed.account===account&&signed.agent===agent&&signed.operation===operation&&
          signed.digest===input.digest&&signed.cents===200&&signed.test===true);
      }else check(!result.receipt&&!retry.receipt&&result.notifications.some(x=>x.kind==='refunded'));
      const [record]=await db`select p.payment,p.binding,r.refund,r.status from verify_usage.direct_payments p
        left join verify_usage.direct_refunds r using(account,operation)
        where p.account=${account} and p.operation=${operation}`;
      // A previously visible intent can be absent on the next search.
      // Poll only the read endpoint. Never retry a charge to fill a search gap.
      for(let n=1;;n++){
        const list=await provider.find(record.binding);
        check(list.has_more===false);
        if(list.data.length){
          check(list.data.length===1&&list.data[0].id===record.payment);
          break;
        }
        if(n===15)throw Error('M6_SEARCH_PENDING_KEEP_DATABASE');
        if(n===1)trace('Waiting for Stripe sandbox payment search');
        await pause(5000);
      }
      const notes=await provider.refunds(record.payment);
      check(notes.has_more===false && (operation===deliver?notes.data.length===0:
        notes.data.length===1&&notes.data[0].id===record.refund&&notes.data[0].status==='succeeded'
        &&notes.data[0].amount===200&&record.status==='succeeded'));
      evidence.push({state,payment:record.payment,receipt:result.receipt?.id??null,refund:record.refund,
        notifications:result.notifications?.map(n=>n.kind)??[]});
    }
    const [audit]=await db`select
      count(*)::int as operations,
      sum(cents) filter(where state='issued')::int as spent,
      sum(cents) filter(where state='refunded')::int as refunded,
      (select count(*)::int from verify_usage.meter_outbox where account=${account}) as metered
      from verify_usage.operations where account=${account}`;
    check(audit.operations===2&&audit.spent===200&&audit.refunded===200&&audit.metered===0);
    return {sandbox:true,evidence,audit,pilotRemaining:1000-audit.spent-audit.refunded};
  }finally{await endpoint?.close();await admin.revoke(credential.fingerprint);}
}
