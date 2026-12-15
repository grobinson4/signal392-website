import {generateKeyPairSync, randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {operator,agents,sandboxWorker} from './service.mjs';
import {record} from './recovery.mjs';
import {dispatch} from './meter.mjs';
import {price,meter,guard,verifyCatalog,bound,summaryFor,inspect,syncPayment} from './monitor.mjs';

async function poll(fn,pause){
  for(let n=0;n<60;n++){
    const result=await fn();
    if(result)return result;
    await pause(5000);
  }
  throw Error('M4_PENDING');
}

// One transaction per local fixture. Use the service's account lock inside savepoints.
async function seed(db,customer,meta){
  return db.begin(async tx=>{
    const sql=new Proxy(tx,{get:(t,k)=>k==='begin'?(_,fn)=>tx.savepoint(fn):t[k]});
    const admin=operator(sql), api=agents(sql);
    const account=await admin.enroll({customer,route:'metered',monthly:2500,proAccess:'excluded'});
    const workers=[];
    for(let n=0;n<3;n++){
      const id=await admin.agent(account,{daily:1000,perCall:50});
      workers.push({id,...await admin.issue(id,'issue',1800)});
    }
    const complete=sandboxWorker(sql,generateKeyPairSync('ed25519').privateKey);
    let operation;
    for(let n=0;n<55;n++){
      const r={operation:randomUUID(),digest:'b'.repeat(64),result:'MATCH'};
      const {token}=workers[n%3];
      await api.reserve(token,r);
      const out=await complete(account,r.operation,n<5?'failed':'complete');
      if(n===5)operation=r.operation;
      if(n>=5&&n<15)guard((await api.reserve(token,r)).receipt.id===out.receipt.id);
    }
    for(const w of workers)await admin.revoke(w.fingerprint);
    const team={...meta,account,customer,operation,agents:workers.map(w=>w.id)};
    await tx`insert into verify_usage.m4_teams(slot,scope) values(${meta.slot},${tx.json(team)})`;
    return team;
  });
}
export async function scopes(db){
  return (await db`select scope from verify_usage.m4_teams order by slot`).map(r=>r.scope);
}

async function enroll(db,api,slot,run,frozen){
  const prefix=run+'_'+slot+'_';
  const post=(path,body,key)=>api('/v1/'+path,body,prefix+key);
  const clock=await post('test_helpers/test_clocks',{name:'Verify M4 '+slot,frozen_time:String(frozen)},'clock');
  const customer=await post('customers',{name:'Verify M4 synthetic '+slot,test_clock:clock.id,
    'metadata[pilot]':'verify_m4'},'customer');
  guard(customer.livemode===false && customer.test_clock===clock.id);
  const sub=await post('subscriptions',{customer:customer.id,'items[0][price]':price,
    'billing_mode[type]':'flexible','automatic_tax[enabled]':'false','metadata[pilot]':'verify_m4'},'sub');
  const item=sub.items?.data?.[0];
  guard(sub.livemode===false && sub.customer===customer.id && sub.status==='active' &&
    item?.price.id===price && item.current_period_start===frozen && Number.isSafeInteger(item.current_period_end));
  return seed(db,customer.id,{slot,prefix,clock:clock.id,subscription:sub.id,price,meter,
    start:frozen,end:Math.floor(item.current_period_end/60)*60});
}

async function draft(db,api,s,pause){
  await poll(async()=>{
    for(let n=0;n<60;n++){
      const state=await dispatch(db,api,s.customer);
      if(state==='idle')break;
      guard(state!=='review','DELIVERY_REVIEW');
    }
    const [row]=await db`select count(*)::int as n from verify_usage.meter_outbox
      where account=${s.account} and state='accepted'`;
    guard(row.n<=50);
    return row.n===50;
  },pause);
  await poll(async()=>{
    const summary=await summaryFor(api,{...s,end:Math.ceil(Date.now()/60000)*60});
    guard(summary.has_more===false && summary.data.length<=1);
    const units=summary.data[0]?.aggregated_value??0;
    guard(units<=50,'UNEXPECTED_USAGE');
    return units===50;
  },pause);
  const path='/v1/test_helpers/test_clocks/'+s.clock;
  const c=await api(path);
  if(c.status==='ready'&&c.frozen_time<s.end)
    await api(path+'/advance',{frozen_time:String(s.end+30)},s.prefix+'advance');
  await poll(async()=>{
    const r=await api(path);
    return r.status==='ready' && r.frozen_time===s.end+30;
  },pause);
  const i=await poll(async()=>{
    const list=await api('/v1/invoices?customer='+s.customer+'&subscription='+s.subscription);
    guard(list.has_more===false && list.data.length<=1);
    return list.data[0];
  },pause);
  guard(bound(i,s)&&i.total===2500 && i.subtotal===2500);
  if(i.status==='draft'){
    const report=await inspect(db,api,s,i);
    guard(report.status==='matched'&&report.units===50,'DRAFT_QUARANTINED');
    await db`update verify_usage.m4_teams set draft=${i.id} where slot=${s.slot}`;
  }else{
    const [row]=await db`select draft from verify_usage.m4_teams where slot=${s.slot}`;
    guard(s.slot===1 && row.draft===i.id && ['open','paid'].includes(i.status));
  }
  return i;
}
export async function exercise(db,api,s,id,pause=sleep){
  const path='/v1/invoices/'+id;
  const read=async()=>{
    const i=await api(path);
    guard(bound(i,s)&&i.id===id && i.total===2500 && i.subtotal===2500 &&
      i.lines?.data.length===1 && !i.lines.has_more && i.lines.data[0].quantity===50 &&
      (i.lines.data[0].pricing?.price_details?.price??i.lines.data[0].price?.id)===price);
    return i;
  };
  const post=(url,fields,key)=>api(url,fields,s.prefix+key);
  const attach=async name=>{
    const pm=await post('/v1/payment_methods/pm_card_'+name+'/attach',{customer:s.customer},name);
    guard(pm.customer===s.customer && pm.livemode===false && /^pm_[A-Za-z0-9]+$/.test(pm.id));
    return pm.id;
  };
  let i=await read();
  if(i.status==='draft'){
    guard((await inspect(db,api,s,i)).status==='matched');
    await post(path+'/finalize',{auto_advance:'false'},'freeze');
    i=await read();
  }
  if(i.status==='open'&&!i.attempt_count){
    try {
      await post(path+'/pay',{payment_method:await attach('chargeCustomerFail')},'decline');
      throw Error('EXPECTED_DECLINE');
    } catch(e){if(e.message!=='STRIPE_HTTP_402')throw e;}
    i=await poll(async()=>{const x=await read();return x.attempt_count>0&&x;},pause);
  }
  if(i.status==='open'){
    guard(await syncPayment(db,s,i)==='failed','EXPECTED_FAILED_INVOICE');
    const [held]=await db`select * from verify_usage.unpaid where account=${s.account} and invoice=${id}`;
    guard(held,'MISSING_HOLD');
    await post(path+'/pay',{payment_method:await attach('visa')},'recover');
    i=await poll(async()=>{const x=await read();return x.status==='paid'&&x;},pause);
  }
  guard(await syncPayment(db,s,i)==='paid','EXPECTED_PAID_INVOICE');
  const [failed]=await db`select event from verify_usage.billing_events where account=${s.account}
    and invoice=${id} and kind='failed'`;
  guard(failed && !(await db`select invoice from verify_usage.unpaid where account=${s.account}`).length);
  const notes=await api('/v1/credit_notes?invoice='+id);
  guard(notes.has_more===false && notes.data.length<=1);
  const note=notes.data[0]??await post('/v1/credit_notes',{invoice:id,amount:'50',credit_amount:'50',
    'metadata[operation]':s.operation,'metadata[pilot]':'verify_m4'},'credit');
  const cn=await api('/v1/credit_notes/'+note.id);
  guard(cn.id===note.id && cn.livemode===false && cn.customer===s.customer && cn.invoice===id &&
    cn.status==='issued' && cn.amount===50 && cn.currency==='usd' && cn.metadata?.operation===s.operation &&
    cn.metadata.pilot==='verify_m4' && cn.customer_balance_transaction,'CREDIT_REVIEW');
  await record(db,s.account,{kind:'credit',customer:s.customer,livemode:false,
    event:cn.id,operation:s.operation,invoice:id});
  return {declineObserved:true,paidCents:i.amount_paid,creditCents:cn.amount,note:cn.id};
}

export async function pilot(db,api,pause=sleep){
  await verifyCatalog(api);
  await db`insert into verify_usage.m4_run values(true,${randomUUID()},floor(extract(epoch from now())/60)*60-60)
    on conflict do nothing`;
  const [run]=await db`select * from verify_usage.m4_run`;
  guard(Date.now()/1000-Number(run.frozen)<82800,'REVIEW_STALE_SIMULATION');
  const teams=await scopes(db);
  const invoices=[];
  for(let slot=1;slot<=2;slot++){
    let s=teams.find(x=>x.slot===slot);
    if(!s){s=await enroll(db,api,slot,run.run,Number(run.frozen));teams.push(s);}
    invoices.push(await draft(db,api,s,pause));
  }
  const result=await exercise(db,api,teams[0],invoices[0].id,pause);
  return {sandbox:true,units:100,subtotalCents:invoices.reduce((n,i)=>n+i.subtotal,0),
    invoices:invoices.map(i=>i.id),...result};
}