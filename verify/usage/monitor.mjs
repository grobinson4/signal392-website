import {setTimeout as sleep} from 'node:timers/promises';
import {comparePeriod,record} from './recovery.mjs';
import {dispatch} from './meter.mjs';

export const price='price_1UmitjPQ68ZP7LYSsITKFvFd';
export const meter='mtr_test_61Vw6r5UhcmNAP24R41PQ68ZP7LYSGQa';
export function guard(ok,reason='M4_REVIEW_REQUIRED'){ if(!ok) throw Error(reason); }
export async function verifyCatalog(api){
  const p=await api('/v1/prices/'+price);
  const m=await api('/v1/billing/meters/'+meter);
  guard(p.id===price && p.livemode===false && p.active && p.product==='prod_VnjfaANjfiHb1a'
    && p.unit_amount===50 && p.currency==='usd' && p.recurring?.meter===meter
    && p.recurring.interval==='month' && p.recurring.interval_count===1 && p.recurring.usage_type==='metered'
    && m.id===meter && m.livemode===false && m.status==='active' && !m.event_time_window
    && m.event_name==='verify_receipt_issued' && m.default_aggregation?.formula==='sum'
    && m.customer_mapping?.event_payload_key==='stripe_customer_id' && m.value_settings?.event_payload_key==='value',
    'WRONG_M4_SANDBOX');
}
export const summaryFor=(api,s)=>api('/v1/billing/meters/'+meter+'/event_summaries?customer='+s.customer+
  '&start_time='+s.start+'&end_time='+s.end);
export function bound(i,s){
  return i?.livemode===false && i.customer===s.customer && i.test_clock===s.clock
    && (i.parent?.subscription_details?.subscription??i.subscription)===s.subscription
    && /^in_[A-Za-z0-9]+$/.test(i.id) && i.currency==='usd';
}
export function validateCredit(cn,s,id){
  guard(cn?.livemode===false && cn.customer===s.customer && cn.invoice===id &&
    cn.status==='issued' && cn.amount===50 && cn.currency==='usd' && cn.metadata?.operation===s.operation &&
    cn.metadata.pilot==='verify_m4' && cn.customer_balance_transaction,'CREDIT_REVIEW');
}
async function verifyPaid(db,api,s,i){
  const line=i.lines?.data?.[0];
  guard(i.total===2500 && i.subtotal===2500 && i.amount_paid===2500 && i.amount_remaining===0 &&
    i.lines?.has_more===false && i.lines.data.length===1 && line?.quantity===50 && line.amount===2500 &&
    line.period?.start===s.start && line.period.end===s.end &&
    (line.pricing?.price_details?.price??line.price?.id)===price,'PAID_REVIEW');
  const notes=await api('/v1/credit_notes?invoice='+i.id);
  const local=await db`select event,operation from verify_usage.billing_events where
    kind='credit' and account=${s.account} and invoice=${i.id}`;
  guard(notes.has_more===false && notes.data.length===1 && local.length===1 &&
    local[0].event===notes.data[0].id && local[0].operation===s.operation,'CREDIT_REVIEW');
  validateCredit(notes.data[0],s,i.id);
}
export async function syncPayment(db,s,i){
  guard(bound(i,s));
  const kind=i.status==='paid' && i.amount_remaining===0 && i.amount_paid===2500 ? 'paid':
    i.status==='open' && i.attempted===true && i.attempt_count>0 && i.amount_remaining===2500 ? 'failed':null;
  if(kind) await record(db,s.account,{customer:s.customer,livemode:false,invoice:i.id,
    event:'sync_'+i.id+'_'+kind,kind});
  return kind;
}

// Stripe can supply only a sample of rejections. Unknown failures must block preflight.
async function errors(db,api,s){
  const page=await api('/v2/core/events?object_id='+meter);
  guard(page.next_page_url===null && Array.isArray(page.data),'REVIEW_EVENT_PAGINATION');
  for(const e of page.data){
    if(e.type!=='v1.billing.meter.error_report_triggered')continue;
    guard(e.livemode===false && e.related_object?.id===meter && Number.isFinite(Date.parse(e.created)));
    if(Date.parse(e.created)<s.start*1000)continue;
    const reason=e.data?.reason;
    const samples=reason?.error_types?.flatMap(t=>t.sample_errors??[])??[];
    guard(samples.length>0 && samples.length===reason.error_count,'REVIEW_PARTIAL_ERROR_REPORT');
    for(const x of samples){
      const [row]=await db`select account,operation from verify_usage.meter_outbox
        where identifier=${x.request?.identifier??''}`;
      guard(row,'REVIEW_UNKNOWN_REJECTION');
      if(row.account===s.account)await record(db,s.account,{customer:s.customer,livemode:false,
        kind:'rejected',operation:row.operation,event:e.id+'_'+row.operation.replaceAll('-','')});
    }
  }
}

export async function inspect(db,api,s,invoice){
  guard(s.price===price && s.meter===meter && /^cus_[A-Za-z0-9]+$/.test(s.customer));
  if(invoice)guard(bound(invoice,s));
  try {
    await errors(db,api,s);
    const summary=await summaryFor(api,s);
    const {account,customer,subscription,start,end}=s;
    return await comparePeriod(db,{account,customer,subscription,start,end,meter,price},{phase:invoice?'preflight':'daily',invoice,summary});
  } catch(err){
    await db`insert into verify_usage.billing_checks(account,evidence)
      values(${s.account},${db.json({status:'quarantine',reason:'incomplete_provider_read',start:s.start,end:s.end})})`;
    throw err;
  }
}

export async function sweep(db,api,teams){
  await verifyCatalog(api);
  const reports=[];
  for(const team of teams){
    try {
      for(let n=0;n<100;n++){
        const state=await dispatch(db,api,team.customer);
        if(state==='idle')break;
        guard(state!=='review','DELIVERY_REVIEW');
      }
      const list=await api('/v1/invoices?customer='+team.customer+'&subscription='+team.subscription+'&limit=100');
      guard(list.has_more===false && list.data.length<=1,'REVIEW_INVOICES');
      const invoice=list.data[0];
      if(invoice){
        guard(bound(invoice,team));
        if(invoice.status==='paid')await verifyPaid(db,api,team,invoice);
        if(invoice.status!=='draft')guard(await syncPayment(db,team,invoice),'INVOICE_REVIEW');
      } else guard(Date.now()/1000<team.end,'MISSING_INVOICE');
      const scope={...team,end:invoice?team.end:Math.min(team.end,Math.ceil(Date.now()/60000)*60)};
      const report=await inspect(db,api,scope,invoice?.status==='draft'?invoice:undefined);
      reports.push({...report,providerStatus:invoice?.status??'accruing'});
    } catch {
      await db`insert into verify_usage.billing_checks(account,evidence)
        values(${team.account},${db.json({status:'quarantine',reason:'sweep_failed'})})`;
      reports.push({status:'quarantine',reasons:['sweep_failed']});
    }
  }
  return reports;
}

// Run immediately and then at UTC midnight while the local sandbox worker is running.
export async function daily(db,api,teams,signal,emit=console.log,wait=sleep){
  while(!signal.aborted){
    try {emit(await sweep(db,api,teams));}
    catch {emit([{status:'quarantine',reasons:['catalog_or_database']}]);}
    const day=86400000;
    try {await wait(day-Date.now()%day,undefined,{signal});}
    catch(e){if(!signal.aborted)throw e;}
  }
}