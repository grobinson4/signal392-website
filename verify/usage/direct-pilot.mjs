import {generateKeyPairSync,randomUUID,verify,createHash} from 'node:crypto';
import {operator} from './service.mjs';
import {client,directHandler,listen,merchant,offer} from './direct.mjs';

// Only the dedicated test account and Stripe's sandbox helper are supported.
export async function stripePilot(key,send=fetch){
  if(!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key))throw Error('SANDBOX_KEY_REQUIRED');
  async function request(path,fields,id){
    const headers={Authorization:'Bearer '+key,'Stripe-Version':'2026-09-30.preview'};
    if(id)headers['Idempotency-Key']=id;
    const res=await send('https://api.stripe.com/v1/'+path,{method:fields?'POST':'GET',headers,
      redirect:'error',signal:AbortSignal.timeout(12000),body:fields?new URLSearchParams(fields):undefined});
    if(!res.ok)throw Error('STRIPE_HTTP_'+res.status);
    const data=await res.json();
    if(data.livemode===true)throw Error('LIVE_RESPONSE');
    return data;
  }
  if((await request('account')).id!==merchant)throw Error('WRONG_SANDBOX');
  return {
    async wallet(q){
      const result=await request('test_helpers/shared_payment/granted_tokens',{
        payment_method:'pm_card_visa','usage_limits[currency]':'usd','usage_limits[max_amount]':'200',
        'usage_limits[expires_at]':String(Math.floor(q.expires/1000)),
      },'verify_grant_'+createHash('sha256').update(JSON.stringify(q)).digest('hex'));
      if(!/^spt_[A-Za-z0-9_]+$/.test(result.id))throw Error('SPT_UNAVAILABLE');
      return result.id;
    },
    async charge(spt,binding){
      const p=await request('payment_intents',{amount:'200',currency:'usd',confirm:'true',
        'payment_method_data[shared_payment_granted_token]':spt,
        'metadata[verify_binding]':binding,'metadata[pilot]':'verify_m5'},'verify_m5_'+binding);
      return p.id;
    },
    retrieve:id=>request('payment_intents/'+id),
  };
}

export async function directPilot(db,provider,trace=console.log){
  const admin=operator(db);
  let [demo]=await db`select * from verify_usage.direct_demo`;
  if(!demo){
    const account=await admin.enroll({customer:'cus_VerifyM5Pilot',route:'direct',monthly:1000,proAccess:'excluded'});
    const agent=await admin.agent(account,{perCall:200,daily:1000});
    [demo]=await db`insert into verify_usage.direct_demo values(true,${account},${agent},${randomUUID()}) returning *`;
  }
  const {account,agent,operation}=demo;
  const mandate={authorized:true,merchant,service:offer.service,currency:'USD',account,agent,
    customer:'cus_VerifyM5Pilot',call:200,daily:1000,pilot:1000,expires:Date.now()+300000};
  const {token,fingerprint}=await admin.issue(agent,'issue',600);
  let endpoint;
  try{
    const {privateKey,publicKey}=generateKeyPairSync('ed25519');
    endpoint=await listen(directHandler(db,privateKey,provider,mandate));
    const api=client(endpoint.origin,token,mandate,provider.wallet,trace);
    const input={operation,digest:createHash('sha256').update('Verify M5 synthetic MATCH report').digest('hex'),result:'MATCH'};
    if((await api.price()).cents!==200)throw Error('PRICE_CHANGED');
    const [before]=await db`select state from verify_usage.operations where account=${account} and operation=${operation}`;
    const result=before?.state==='pending'?await api.status(operation):await api.purchase(input);
    if(result.state!=='issued')throw Error(result.state==='pending'?'PAYMENT_PENDING_REVIEW':'OPERATION_CLOSED');
    const stored=await api.status(operation);
    const receipt=stored.receipt;
    if(result.receipt.id!==receipt.id||stored.paymentReceipt.payment!==result.paymentReceipt.payment)
      throw Error('INCONSISTENT_DELIVERY');
    if(before?.state!=='issued'&&!verify(null,Buffer.from(receipt.payload),publicKey,Buffer.from(receipt.signature,'base64')))
      throw Error('BAD_SIGNATURE');
    const [counts]=await db`select
      (select count(*)::int from verify_usage.direct_payments where account=${account}) as payments,
      (select count(*)::int from verify_usage.meter_outbox where account=${account}) as metered`;
    if(counts.payments!==1||counts.metered!==0)throw Error('DIRECT_REVIEW');
    return {sandbox:true,operation,receipt:receipt.id,payment:stored.paymentReceipt.payment,
      cents:stored.cents,signature:before?.state==='issued'?'stored':'verified',...counts};
  }finally{await endpoint?.close();await admin.revoke(fingerprint);}
}
