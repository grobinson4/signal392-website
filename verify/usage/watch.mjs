import {createHmac,generateKeyPairSync,timingSafeEqual,verify} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {recover} from './rescue.mjs';
import {merchant} from './direct.mjs';

// A signed event only brings forward a full database scan. No identifiers,
// amounts or state transitions are accepted from a webhook.
export function signal(raw,header,secret,now=Math.floor(Date.now()/1000)){
  const fields=String(header).split(',').map(s=>s.trim());
  const ts=fields.filter(s=>/^t=\d+$/.test(s));
  if(ts.length!==1||!/^whsec_[a-zA-Z0-9]{16,}$/.test(secret))return false;
  const time=ts[0].slice(2);
  if(Math.abs(now-Number(time))>300)return false;
  const mac=createHmac('sha256',secret).update(time+'.').update(raw).digest();
  if(!fields.some(s=>/^v1=[0-9a-f]{64}$/.test(s)&&timingSafeEqual(mac,Buffer.from(s.slice(3),'hex'))))return false;
  try{
    const e=JSON.parse(raw);
    return e.object==='event'&&e.livemode===false&&(!e.account||e.account===merchant)&&
      /^evt_[a-zA-Z0-9]+$/.test(e.id)&&/^(payment_intent|charge|refund)\./.test(e.type)?e.id:false;
  }catch{return false;}
}

export async function webhook(secret,wake,port=0){
  const seen=new Set();
  const server=createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    const end=code=>{res.writeHead(code);res.end();};
    if(req.method!=='POST'||req.url!=='/stripe')return end(404);
    try{
      let bytes=0;
      const chunks=[];
      for await(const chunk of req){
        if((bytes+=chunk.length)>262144)return end(413);
        chunks.push(chunk);
      }
      const id=signal(Buffer.concat(chunks),req.headers['stripe-signature'],secret);
      if(!id)return end(400);
      if(!seen.has(id)){
        wake();
        if(seen.size>=1024)seen.delete(seen.values().next().value);
        seen.add(id);
      }
      end(204);
    }catch{end(400);}
  });
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  return server;
}

export async function lowerCap(db,cents){
  if(!Number.isInteger(cents)||cents<0||cents>1000)throw Error('INVALID_CAP');
  const [changed]=await db`update verify_usage.accounts a set pilot=${cents}
    from verify_usage.m6_demo d where a.id=d.account and a.route='direct'
    and a.pilot>=${cents} returning a.pilot`;
  if(!changed)throw Error('CAP_INCREASE_DENIED');
  return changed.pilot;
}

export async function scan(db,provider,authorize=false){
  if(provider.pilot!=='verify_m6')throw Error('WRONG_PILOT');
  const [demo]=await db`select d.*,a.pilot from verify_usage.m6_demo d
    join verify_usage.accounts a on a.id=d.account where a.route='direct'`;
  if(!demo)throw Error('M6_DATABASE_NOT_FOUND');
  const {account,deliver,refund}=demo;
  const rows=await db`select o.operation,o.state,o.cents,o.provider_ref,o.digest,o.result,o.agent,x.payment,x.deadline<=now() as overdue,
      p.binding,r.refund,r.status,o.payload,o.signature,o.receipt_id
    from verify_usage.operations o left join verify_usage.direct_attempts x using(account,operation)
    left join verify_usage.direct_payments p using(account,operation)
    left join verify_usage.direct_refunds r using(account,operation)
    where o.account=${account} and o.route='direct' order by o.created`;
  const items=[];
  let gross=0,refunded=0,held=0;
  for(const row of rows){
    const o=row.operation;
    if(![deliver,refund].includes(o)||row.cents!==200||row.agent!==demo.agent)throw Error('UNEXPECTED_OPERATION');
    let health='review';
    try{
      if(row.state==='pending'&&authorize){
        // Match the M6 launcher's ephemeral key handling under its worker lock.
        const {privateKey,publicKey}=generateKeyPairSync('ed25519');
        if(o===deliver)await db`update verify_usage.m6_demo set public_key=${publicKey.export({type:'spki',format:'pem'})}
          where account=${account} and exists(select from verify_usage.operations
          where account=${account} and operation=${o} and state='pending')`;
        const state=await recover(db,privateKey,provider,account,o,{unrecoverable:o===refund});
        if(['issued','refunded','failed'].includes(state))return scan(db,provider,true);
        health=state==='review'||row.overdue?'review':'waiting';
      }else if(row.state==='pending'||row.state==='reserved'){
        health=row.overdue?'review':'waiting';
      }else if(['issued','refunded'].includes(row.state)&&row.payment&&row.binding){
        const intent=await provider.retrieve(row.payment);
        const c=intent.latest_charge;
        const list=await provider.find(row.binding);
        const notes=await provider.refunds(row.payment);
        const valid=row.provider_ref==='sim_m5_'+row.binding&&intent.id===row.payment&&intent.status==='succeeded'&&intent.livemode===false&&
          intent.amount===200&&intent.amount_received===200&&intent.currency==='usd'&&
          intent.metadata.pilot===provider.pilot&&intent.metadata.verify_binding===row.binding&&
          c.payment_intent===row.payment&&c.livemode===false&&c.paid===true&&c.disputed===false&&
          c.amount===200&&c.currency==='usd'&&list.has_more===false&&notes.has_more===false;
        if(valid&&list.data.length===1&&list.data[0].id===row.payment){
          if(row.state==='issued'&&o===deliver&&c.amount_refunded===0&&!notes.data.length&&
            verify(null,Buffer.from(row.payload),demo.public_key,Buffer.from(row.signature,'base64'))){
            const signed=JSON.parse(row.payload);
            if(signed.operation===o&&signed.account===account&&signed.agent===demo.agent&&
              signed.receipt===row.receipt_id&&signed.digest===row.digest&&signed.result===row.result&&
              signed.route==='direct'&&signed.test===true&&signed.cents===200)health='verified';
          }
          const note=notes.data[0];
          if(row.state==='refunded'&&row.status==='succeeded'&&c.amount_refunded===200&&
            notes.data.length===1&&note.id===row.refund&&note.status==='succeeded'&&note.amount===200&&
            note.currency==='usd'&&note.payment_intent===row.payment&&note.livemode!==true&&
            note.metadata.verify_binding===row.binding)health='verified';
        }else if(valid&&!list.data.length)health='waiting';
      }
    }catch{health='review';}
    if(['issued','refunded'].includes(row.state))gross+=200;
    if(row.state==='refunded')refunded+=200;
    if(['reserved','pending'].includes(row.state))held+=200;
    items.push({kind:o===deliver?'delivery':'refund',state:row.state,health});
  }
  return {sandbox:true,checkedAt:new Date().toISOString(),cap:demo.pilot,gross,refunded,held,
    remaining:Math.max(0,demo.pilot-gross-held),items};
}
