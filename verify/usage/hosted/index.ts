import postgres from 'npm:postgres@3.4.7';
const sql=postgres(Deno.env.get('SUPABASE_DB_URL')!,{prepare:false,max:1,idle_timeout:10,connect_timeout:5});
const enc=new TextEncoder();
const reply=(status:number)=>new Response(null,{status});
Deno.serve(async req=>{
  if(req.method!=='POST')return reply(405);
  const parts=(req.headers.get('stripe-signature')??'').split(',').map(x=>x.trim());
  const times=parts.filter(x=>/^t=\d+$/.test(x));
  const signatures=parts.filter(x=>/^v1=[a-f0-9]{64}$/.test(x));
  const t=times[0]?.slice(2);
  if(times.length!==1||!signatures.length||signatures.length>5||Math.abs(Date.now()/1000-Number(t))>300)return reply(400);
  try{
    const input=new Uint8Array(262144);
    let size=0;
    if(!req.body)return reply(400);
    for await(const chunk of req.body){
      if(size+chunk.length>input.length)return reply(413);
      input.set(chunk,size);
      size+=chunk.length;
    }
    const [row]=await sql`select decrypted_secret as key from vault.decrypted_secrets where name='verify_m7_sandbox_hook'`;
    if(!row?.key)return reply(503);
    const key=await crypto.subtle.importKey('raw',enc.encode(row.key),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const prefix=enc.encode(t+'.');
    const signed=new Uint8Array(size+prefix.length);
    signed.set(prefix);signed.set(input.subarray(0,size),prefix.length);
    let ok=false;
    for(const s of signatures){
      const bytes=Uint8Array.from(s.slice(3).match(/../g)!,x=>parseInt(x,16));
      if(await crypto.subtle.verify('HMAC',key,bytes,signed))ok=true;
    }
    if(!ok)return reply(400);
    const e=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.subarray(0,size)));
    if(e.object!=='event'||e.livemode!==false||e.account&&e.account!=='acct_1UjBt7PQ68ZP7LYS')return reply(400);
    const obj=e.data?.object;
    if(!['verify_m6','verify_m7'].includes(obj?.metadata?.pilot))return reply(204);
    const binding=obj.metadata.verify_binding;
    const pi=obj.object==='payment_intent';
    const refund=obj.object==='refund';
    if(!(pi&&['payment_intent.succeeded','payment_intent.payment_failed','payment_intent.canceled'].includes(e.type)||
      refund&&['refund.created','refund.updated','refund.failed'].includes(e.type)))return reply(204);
    if(obj.livemode===true||!/^evt_[a-zA-Z0-9]+$/.test(e.id)||!/^[0-9a-f]{64}$/.test(binding))return reply(400);
    const payment=pi?obj.id:obj.payment_intent;
    const note=refund?obj.id:null;
    if(!/^pi_[a-zA-Z0-9]+$/.test(payment)||refund&&!/^re_[a-zA-Z0-9]+$/.test(note))return reply(400);
    let kind='review';
    if(obj.amount===200&&obj.currency==='usd'){
      if(pi&&obj.livemode===false&&e.type==='payment_intent.succeeded'&&obj.status==='succeeded'&&obj.amount_received===200)kind='paid';
      if(pi&&obj.amount_received===0&&e.type!=='payment_intent.succeeded')kind='failed';
      if(refund&&obj.status==='succeeded')kind='refunded';
      if(refund&&obj.status==='pending')kind='refund_pending';
    }
    await sql`insert into verify_m7.inbox(event_id,payment,binding,kind,refund)
      values(${e.id},${payment},${binding},${kind},${note}) on conflict(event_id) do nothing`;
    return reply(204);
  }catch{return reply(503);}
});
