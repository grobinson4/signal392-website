import postgres from 'npm:postgres@3.4.7';
import {keys,settle,stripe} from './settle.mjs';

const db=postgres(Deno.env.get('SUPABASE_DB_URL')!,{max:2,prepare:false,idle_timeout:10,connect_timeout:5});
const enc=new TextEncoder();
const reply=(status:number)=>new Response(null,{status});
async function secret(sql:any,name:string){
  const [s]=await sql`select decrypted_secret as value from vault.decrypted_secrets where name=${name}`;
  if(!s)throw Error('MISSING_CONFIG');
  return s.value;
}
async function signer(tx:any){
  const [s]=await tx`select public_key from verify_m7.signer`;
  return {publicKey:s.public_key,privateKey:await secret(tx,'verify_m7_receipt_signer')};
}
async function init(){
  await db.begin(async tx=>{
    await tx`select pg_advisory_xact_lock(739208)`;
    const [old]=await tx`select public_key from verify_m7.signer`;
    if(old)return;
    const pair=await keys();
    await tx`select vault.create_secret(${pair.privateKey},'verify_m7_receipt_signer')`;
    await tx`insert into verify_m7.signer values(true,${pair.publicKey})`;
  });
}
async function processOne(tx:any,api:any,fixture=false){
  const [j]=await tx`select j.*,r.payment as observed,r.state='review' as conflict,
    r.state in ('refund_pending','refunded','await_payment') as "refundSeen"
    from verify_m7.jobs j left join verify_m7.recovery r using(binding)
    where j.state in ('pending','refunding') and (not ${fixture} or j.slot=1)
    order by j.checked nulls first,j.slot limit 1 for update of j skip locked`;
  if(!j)return;
  const patch=await settle(j,api,()=>signer(tx));
  if(patch.receipt)patch.receipt=tx.json(patch.receipt);
  await tx`update verify_m7.jobs set ${tx({...patch,attempts:j.attempts+1})},checked=clock_timestamp()
    where slot=${j.slot}`;
  return patch.state;
}
// Exercise the deployed signer, persistence and two-stage refund using rollback-only fixtures.
async function test(){
  const done=Error('ROLLBACK');
  try{
    await db.begin(async tx=>{
      await tx`lock table verify_m7.jobs in share row exclusive mode nowait`;
      if((await tx`select slot from verify_m7.jobs limit 1`).length)throw Error('NOT_EMPTY');
      const id='pi_fixture7';
      let calls=0;
      for(const refund of [false,true]){
        const [j]=await tx`insert into verify_m7.jobs(slot,operation,account,agent,digest,result,unrecoverable)
          values(1,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),repeat('1',64),'MATCH',${refund}) returning binding`;
        const attrs={amount:200,currency:'usd',livemode:false,metadata:{pilot:'verify_m7',verify_binding:j.binding}};
        const api={search:async()=>({has_more:false,data:[{id}]}),notes:async()=>({has_more:false,data:[]}),
          intent:async()=>({...attrs,id,status:'succeeded',amount_received:200,latest_charge:{...attrs,paid:true,
            payment_intent:id,disputed:false,amount_refunded:0}}),
          refund:async()=>{calls++;return {...attrs,id:'re_fixture7',payment_intent:id,status:'succeeded'};}};
        const state=await processOne(tx,api,true);
        if(state!==(refund?'refunding':'issued')||calls!==0)throw Error('BAD_STEP');
        if(refund&&await processOne(tx,api,true)!=='refunded')throw Error('REFUND');
        if(await processOne(tx,api,true)!==undefined)throw Error('DUPLICATE');
        await tx`delete from verify_m7.jobs where slot=1`;
      }
      if(calls!==1)throw Error('COUNT');
      throw done;
    });
  }catch(e){if(e!==done)throw e;}
}
Deno.serve(async req=>{
  const ts=req.headers.get('x-verify-time')??'',mac=req.headers.get('x-verify-auth')??'';
  if(req.method!=='POST'||!/^\d{10}$/.test(ts)||Math.abs(Date.now()/1000-Number(ts))>60||
    !/^[a-f0-9]{64}$/.test(mac)||Number(req.headers.get('content-length')??100)>8)return reply(401);
  try{
    const action=await req.text();
    const key=await crypto.subtle.importKey('raw',enc.encode(await secret(db,'verify_m7_worker_auth')),
      {name:'HMAC',hash:'SHA-256'},false,['verify']);
    if(!await crypto.subtle.verify('HMAC',key,Uint8Array.from(mac.match(/../g)!,x=>parseInt(x,16)),
      enc.encode(ts+'.'+action)))return reply(401);
    if(action==='init')await init();
    else if(action==='test')await test();
    else if(action==='tick'||action==='probe'){
      const api=await stripe(await secret(db,'verify_m7_stripe_test'));
      if(action==='tick')await db.begin(tx=>processOne(tx,api));
    }else return reply(400);
    return reply(204);
  }catch{return reply(503);}
});
