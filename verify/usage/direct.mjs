// Sandbox-only Verify challenge protocol. No production listener or model-visible wallet.
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {z} from 'zod';
import {recover,remember} from './rescue.mjs';
import {agents} from './service.mjs';
import {policy,quote,reject} from './policy.mjs';

export const merchant='acct_1UjBt7PQ68ZP7LYS';
export const offer=Object.freeze({...quote('direct'),merchant,service:'verify.signed-receipt',sandbox:true});
const input=z.strictObject({operation:z.uuid().toLowerCase(),digest:z.string().regex(/^[a-f0-9]{64}$/),
  result:z.enum(['MATCH','BLOCK'])});
const credential=z.string().regex(/^spt_[A-Za-z0-9_]{1,200}$/);
const fingerprint=q=>createHash('sha256').update(JSON.stringify(q)).digest('hex');
function check(ok){if(!ok)reject('APPROVAL_REQUIRED');}
function allowed(m,q){
  return m?.authorized===true && m.merchant===merchant && m.service===offer.service &&
    m.agent===q.agent && m.account===q.account && m.customer===q.customer &&
    m.currency==='USD' && q.cents===200 && q.sandbox===true &&
    m.call===policy.maxCall && m.daily===policy.dailyAgent && m.pilot===policy.directPilot &&
    Number.isSafeInteger(m.expires) && m.expires>Date.now();
}
export function directHandler(db,privateKey,provider,mandate){
  const api=agents(db), secret=randomBytes(32);
  const mac=q=>createHmac('sha256',secret).update(JSON.stringify(q)).digest('hex');
  async function status(token,who,operation){
    const row=await api.read(token,operation);
    if(row.route!=='direct')reject('NOT_FOUND');
    const notices=await db`select kind,created from verify_usage.direct_notices
      where account=${who.account} and operation=${operation} order by created`;
    if(notices.length)row.notifications=notices;
    if(row.state!=='issued')return {status:row.state==='pending'?202:200,body:row};
    const [payment]=await db`select payment,binding from verify_usage.direct_payments
      where account=${who.account} and operation=${operation}`;
    if(!payment)reject('NOT_FOUND');
    return {status:200,body:{...row,paymentReceipt:{...offer,operation,
      payment:payment.payment,binding:payment.binding}}};
  }
  return async function handle(method,path,token,body,proof,spt){
    if(method==='GET' && path==='/v1/price')return {status:200,body:offer};
    const match=/^\/v1\/receipts\/([a-f0-9-]{36})$/.exec(path);
    if(method==='GET'&&match)return status(token,await api.directIdentity(token),z.uuid().parse(match[1]));
    if(method!=='POST'||path!=='/v1/receipts')reject('NOT_FOUND');
    const r=input.parse(body), who=await api.directIdentity(token,true);
    const base={...offer,...who,...r};
    // No hold or request for payment without an operator-authorized mandate.
    check(allowed(mandate,base));
    const row=await api.reserve(token,r);
    if(row.route!=='direct'||row.cents!==offer.cents)reject('CONFLICT');
    if(row.state!=='reserved')return status(token,who,r.operation);
    const q={...base,expires:Math.min(new Date(row.deadline).getTime(),mandate.expires)};
    check(q.expires>Date.now());
    if(!proof&&!spt)return {status:402,body:{quote:q,challenge:mac(q)}};
    check(proof===mac(q)&&credential.safeParse(spt).success);
    const binding=fingerprint(q), ref='sim_m5_'+binding;
    // Serialize the claim with credential revocation, suspension and expiry.
    // Never submit a second external attempt for a pending operation.
    const claimed=await db.begin(async tx=>{
      const [owner]=await tx`select route from verify_usage.accounts where id=${who.account} for update`;
      const [active]=await tx`select agent from verify_usage.credentials where agent=${who.agent}
        and digest=${createHash('sha256').update(token).digest('hex')} and scope='issue'
        and revoked is null and expires>clock_timestamp() for share`;
      check(owner.route==='direct'&&active&&allowed(mandate,q)&&q.expires>Date.now());
      const [item]=await tx`update verify_usage.operations set state='pending',attempted=clock_timestamp(),
        provider_ref=${ref} where account=${who.account} and operation=${r.operation} and agent=${who.agent}
        and state='reserved' and deadline>clock_timestamp() and route='direct' and cents=200 returning operation`;
      if(item){
        const proofHash=createHash('sha256').update(spt).digest('hex');
        const [accepted]=await tx`insert into verify_usage.direct_attempts(account,operation,proof,deadline)
          values(${who.account},${r.operation},${proofHash},clock_timestamp()+${policy.refundHours-1}*interval '1 hour')
          on conflict do nothing returning operation`;
        if(!accepted)reject('CONFLICT');
      }
      return Boolean(item);
    });
    if(!claimed)return status(token,who,r.operation);
    try {
      const id=await provider.charge(spt,binding);
      await remember(db,who.account,r.operation,id);
      await recover(db,privateKey,provider,who.account,r.operation);
    } catch {
      // An ambiguous charge or delivery failure keeps the hold. M6 handles operator recovery.
      return {status:202,body:{operation:r.operation,state:'pending'}};
    }
    return status(token,who,r.operation);
  };
}

export async function listen(handle){
  let origin;
  const server=createServer({requestTimeout:10000,maxHeaderSize:4096},async(req,res)=>{
    const send=(code,payload)=>{
      res.setHeader('Content-Type','application/json');
      res.setHeader('Cache-Control','no-store');
      if(code===402)res.setHeader('WWW-Authenticate','VerifySandbox realm="Signal392"');
      res.writeHead(code).end(JSON.stringify(payload));
    };
    try{
      if('http://'+req.headers.host!==origin||req.headers.origin)return send(403,{error:'DENIED'});
      let raw='';
      for await(const chunk of req){raw+=chunk;if(raw.length>1024)return send(413,{});}
      const auth=req.headers.authorization;
      const answer=await handle(req.method,req.url,auth?.startsWith('Bearer ')?auth.slice(7):null,
        raw?JSON.parse(raw):null,req.headers['verify-challenge'],req.headers['verify-payment']);
      send(answer.status,answer.body);
    }catch(e){
      const codes={DENIED:403,NOT_FOUND:404,CONFLICT:409,BILLING_UNAVAILABLE:403,
        APPROVAL_REQUIRED:403,CALL_LIMIT:403,DAY_LIMIT:403,MONTH_LIMIT:403,PILOT_LIMIT:403};
      if(Object.hasOwn(codes,e.message))return send(codes[e.message],{error:e.message});
      if(e instanceof SyntaxError||e instanceof z.ZodError)return send(400,{error:'INVALID_REQUEST'});
      send(503,{error:'CHECK_STATUS'});
    }
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  origin='http://127.0.0.1:'+server.address().port;
  return {origin,close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}

// Trusted client, separate from model prompts. Pin destination and check every quote field.
export function client(origin,token,mandate,wallet,trace=()=>{}){
  check(/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin));
  async function call(path,body,headers={}){
    const method=body?'POST':'GET';
    const res=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},
      body:body?JSON.stringify(body):undefined});
    trace(method,path.split('/').slice(0,3).join('/'),res.status);
    const data=await res.json();
    if(!res.ok&&res.status!==402)throw Error(data.error??'REJECTED');
    return {status:res.status,data};
  }
  const status=async operation=>(await call('/v1/receipts/'+z.uuid().parse(operation))).data;
  return {
    status,price:async()=>(await call('/v1/price')).data,
    async purchase(request){
      const r=input.parse(request);
      check(allowed(mandate,{...offer,agent:mandate?.agent,account:mandate?.account,customer:mandate?.customer}));
      const first=await call('/v1/receipts',r);
      if(first.status!==402)return first.data;
      const {quote:q,challenge}=first.data;
      check(allowed(mandate,q)&&Object.entries({...offer,...r}).every(([k,v])=>q[k]===v)
        && Number.isSafeInteger(q.expires)&&q.expires>Date.now()&&q.expires<=mandate.expires
        && /^[a-f0-9]{64}$/.test(challenge));
      const spt=credential.parse(await wallet(q));
      check(q.expires>Date.now());
      try{
        return (await call('/v1/receipts',r,{'verify-challenge':challenge,'verify-payment':spt})).data;
      }catch(e){
        if(e.name==='TimeoutError'||e.name==='TypeError'||e.message==='CHECK_STATUS')return status(r.operation);
        throw e;
      }
    }
  };
}
