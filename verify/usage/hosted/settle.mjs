const enc=new TextEncoder();
const base64=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0));
export const merchant='acct_1UjBt7PQ68ZP7LYS';
export async function keys(){
  const pair=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
  return {privateKey:base64(await crypto.subtle.exportKey('pkcs8',pair.privateKey)),
    publicKey:base64(await crypto.subtle.exportKey('spki',pair.publicKey))};
}
export async function stripe(secret,send=fetch){
  if(!/^rk_test_[a-zA-Z0-9]+$/.test(secret))throw Error('RESTRICTED_TEST_KEY_REQUIRED');
  async function call(path,fields,id){
    const headers={Authorization:'Bearer '+secret};
    if(id)headers['Idempotency-Key']=id;
    const res=await send('https://api.stripe.com/v1/'+path,{headers,redirect:'error',
      method:fields?'POST':'GET',body:fields?new URLSearchParams(fields):undefined,
      signal:AbortSignal.timeout(4500)});
    if(!res.ok)throw Error('STRIPE_UNAVAILABLE');
    const data=await res.json();
    if(data.livemode===true)throw Error('TEST_ONLY');
    return data;
  }
  if((await call('account')).id!==merchant)throw Error('SANDBOX_MISMATCH');
  return {
    search:b=>call('payment_intents/search?limit=2&query='+encodeURIComponent("metadata['verify_binding']:'"+b+"'")),
    intent:id=>call('payment_intents/'+id+'?expand%5B%5D=latest_charge'),
    notes:id=>call('refunds?limit=2&payment_intent='+id),
    refund:(id,b)=>call('refunds',{payment_intent:id,amount:'200','metadata[verify_binding]':b,
      'metadata[pilot]':'verify_m7'},'verify_m7_refund_'+b)
  };
}
const review={state:'review'};
const valid=(p,b)=>p.livemode!==true&&p.metadata?.pilot==='verify_m7'&&p.metadata.verify_binding===b&&
  p.amount===200&&p.currency==='usd';
export async function settle(j,api,signer,now=Date.now()){
  if(!['pending','refunding'].includes(j.state))return {};
  const b=j.binding;
  if(!/^[a-f0-9]{64}$/.test(b)||j.conflict)return review;
  const found=await api.search(b);
  if(found.has_more!==false||found.data.length>1)return review;
  if(!found.data.length)return {};
  const id=found.data[0].id;
  if(!/^pi_[A-Za-z0-9]+$/.test(id)||j.payment&&id!==j.payment||j.observed&&id!==j.observed)return review;
  const p=await api.intent(id);
  if(p.id!==id||p.livemode!==false||!valid(p,b))return review;
  if(p.status==='canceled'&&p.amount_received===0&&j.state==='pending')return {state:'failed',payment:id};
  if(p.status!=='succeeded')return {payment:id};
  const c=p.latest_charge;
  if(p.amount_received!==200||c?.livemode!==false||c.payment_intent!==id||c.paid!==true||
    c.disputed!==false||c.currency!=='usd'||c.amount!==200)return review;
  const notes=await api.notes(id);
  if(notes.has_more!==false||notes.data.length>1)return review;
  let note=notes.data[0];
  if(j.state==='refunding'){
    if(!note){
      if(j.refund||c.amount_refunded!==0||!j.refund_started||
        now-Date.parse(j.refund_started)>=23*3600000||j.refundSeen)return review;
      note=await api.refund(id,b);
    }
    if(!valid(note,b)||note.payment_intent!==id||!/^re_[A-Za-z0-9]+$/.test(note.id)||
      j.refund&&note.id!==j.refund)return review;
    if(!['pending','succeeded'].includes(note.status))return review;
    return {state:note.status==='succeeded'?'refunded':'refunding',payment:id,refund:note.id};
  }
  if(note||c.amount_refunded!==0||j.refundSeen||j.refund_started)return review;
  if(j.unrecoverable||now-Date.parse(j.created)>=23*3600000)
    return {state:'refunding',payment:id,refund_started:new Date(now).toISOString()};
  const payload=JSON.stringify({aud:'signal392-verify/usage-pilot',test:true,receipt:crypto.randomUUID(),
    operation:j.operation,account:j.account,agent:j.agent,digest:j.digest,result:j.result,
    route:'direct',version:'m7',cents:200,currency:'USD',issued:new Date(now).toISOString()});
  const pair=await signer();
  const key=await crypto.subtle.importKey('pkcs8',decode(pair.privateKey),'Ed25519',false,['sign']);
  const pub=await crypto.subtle.importKey('spki',decode(pair.publicKey),'Ed25519',false,['verify']);
  const sig=await crypto.subtle.sign('Ed25519',key,enc.encode(payload));
  if(!await crypto.subtle.verify('Ed25519',pub,sig,enc.encode(payload)))throw Error('KEY_MISMATCH');
  return {state:'issued',payment:id,receipt:{payload,signature:base64(sig)}};
}
