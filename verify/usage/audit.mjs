import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {z} from 'zod';
export const folder=join(homedir(),'.signal392','sandbox');
const cents=z.number().int().min(0).max(1000);
const schema=z.strictObject({sandbox:z.literal(true),checkedAt:z.iso.datetime(),cap:cents,gross:cents,
  refunded:cents,held:cents,remaining:cents,items:z.array(z.strictObject({
    kind:z.enum(['delivery','refund']),state:z.enum(['issued','reserved','pending','refunded','failed']),
    health:z.enum(['verified','waiting','review'])
  })).max(2)});
export function explain(value){
  const r=schema.parse(value);
  const netSpend=r.gross-r.refunded;
  const expectedRemaining=Math.max(0,r.cap-r.gross-r.held);
  return {...r,netSpend,expectedRemaining,allowanceMatches:r.remaining===expectedRemaining,
    capBasis:'gross',refundsRestoreAllowance:false,
    policy:'USD cents. Refunds reduce net spend only. Remaining = max(0, cap - gross - held).'};
}
export async function snapshot(dir=folder){
  const report=schema.parse(JSON.parse(await readFile(join(dir,'audit.json'),'utf8')));
  const age=Date.now()-Date.parse(report.checkedAt);
  if(age<0||age>180000)throw Error('STALE');
  return explain(report);
}
export async function publish(value,dir=folder){
  const r=explain(value);
  await mkdir(dir,{recursive:true,mode:0o700});
  const usd=n=>'$'+(n/100).toFixed(2);
  const html=`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="30">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verify · Sandbox audit</title>
<style>body{background:#0b1825;color:#eef7ff;font:17px system-ui;margin:8vh auto;max-width:760px;padding:20px}
small,b,.verified{color:#65ebca}h1{letter-spacing:-1px}section{display:flex;gap:24px;flex-wrap:wrap}
b{display:block;font-size:26px}table{border-collapse:collapse;width:100%;margin:32px 0}
td,th{text-align:left;border-bottom:1px solid #365067;padding:14px 0}.review,.waiting{color:#ffc46b}</style>
<small>SIGNAL392 / VERIFY · SANDBOX</small><h1>Agent payment audit</h1>
<section>${Object.entries({'Gross cap':r.cap,Gross:r.gross,Refunded:r.refunded,'Net spend':r.netSpend,Held:r.held,Remaining:r.remaining})
.map(([label,n])=>'<div>'+label+'<b>'+usd(n)+'</b></div>').join('')}</section>
<p>Refunds lower net spend. They do not restore the gross spending allowance.</p>
<p class="${r.allowanceMatches?'verified':'review'}">Gross cap ${usd(r.cap)} − purchases ${usd(r.gross)} − holds ${usd(r.held)} = ${usd(r.expectedRemaining)} remaining (minimum $0). ${r.allowanceMatches?'Allowance verified.':'Allowance mismatch. Review the ledger.'}</p>
<table><tr><th>Operation</th><th>Ledger</th><th>Stripe check</th></tr>${r.items.map(x=>
'<tr><td>'+x.kind+'</td><td>'+x.state+'</td><td class="'+x.health+'">'+x.health+'</td></tr>').join('')}</table>
Last scan · ${r.checkedAt}<p>Amounts reflect the local ledger. Check the worker if this snapshot is older than three minutes.</p>`;
  for(const [file,data] of [['audit.json',JSON.stringify(schema.parse(value))],['audit.html',html]]){
    const tmp=join(dir,randomUUID());
    await writeFile(tmp,data,{flag:'wx',mode:0o600});
    await rename(tmp,join(dir,file));
  }
}
