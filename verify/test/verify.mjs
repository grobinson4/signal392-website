import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,symlinkSync,linkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {reader,compare,replay} from '../core.mjs';
import {requirePro} from '../license.mjs';
import {scenarios} from '../../migration-lab/scenarios.mjs';
import {buildReceipt,newRun,verify,approveCorrection,recordDecision,evaluate} from '../../migration-lab/engine.mjs';

const pair={source:'source.csv',target:'target.csv',keys:['id']};
function check(a,b,keys=['id'],ext='csv'){
  return compare(name=>({text:name.startsWith('a')?a:b}),{source:'a.'+ext,target:'b.'+ext,keys});
}
test('composite keys, reordered columns, quoted strings and rows',()=>{
  assert.equal(check('id,x,y\n1,a,"s,x"\n1,b,b','x,id,y\nb,1,b\na,1,"s,x"',['id','x']).result,'MATCH');
});
test('schema and duplicates block even for equal counts',()=>{
  const dup=check('id\n1\n2','id\n1\n1');
  assert.equal(dup.duplicateTarget,1);
  assert.equal(dup.changedRows,null);
  assert.equal(dup.result,'BLOCK');
  assert.equal(check('id\n1','id,y\n1,2').result,'BLOCK');
});
test('malformed, blank, duplicated header, missing key and empty exports fail closed',()=>{
  for(const input of ['id','id,id\n1,2','foo\n1','id,x\n ,1','id\n"','id\n1,2'])
    assert.throws(()=>check(input,'id\n1'));
});
test('JSON preserves numeric precision, nulls, type and rejects duplicate members',()=>{
  const compareJson=(a,b)=>check(a,b,['id'],'json');
  for(const [a,b] of [['9007199254740992','9007199254740993'],['null','"null"'],['1.00','1']]){
    assert.equal(compareJson('[{"id":1,"v":'+a+'}]','[{"v":'+b+',"id":1}]').changedRows,1);
  }
  for(const bad of ['[{"id":1,"id":1}]','[{"id":{}}]','[]','[{"id":1},{"other":1}]'])
    assert.throws(()=>compareJson(bad,bad));
});
test('directory boundaries, hard links, sizes, encoding',t=>{
  const dir=mkdtempSync(join(tmpdir(),'verify-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const read=reader(dir);
  writeFileSync(join(dir,'big.csv'),Buffer.alloc(2097153));
  writeFileSync(join(dir,'bad.csv'),Buffer.from([255]));
  linkSync(join(dir,'bad.csv'),join(dir,'hard.csv'));
  writeFileSync(join(dir,'invalid.csv'),Buffer.from([255]));
  if(process.platform!=='win32'){
    symlinkSync(join(dir,'big.csv'),join(dir,'link.csv'));
    assert.throws(()=>read('link.csv'));
  }
  for(const f of ['../file.csv','a/b.csv','big.csv','hard.csv','invalid.csv','CON.csv','a.txt'])
    assert.throws(()=>read(f));
  assert.throws(()=>reader()('missing.csv'),/ROOT_REQUIRED/);
});
for(const s of scenarios) test('replay and tamper detection '+s.id,async()=>{
  let run=verify(s,newRun(s));
  const go=receipt=>replay(()=>({text:JSON.stringify(receipt)}),{receipt:'lab.json'});
  assert.equal((await go(await buildReceipt(s,run))).gate,'NO-GO');
  for(const rule of s.checks){
    if(!evaluate(s,run.draft).find(r=>r.id===rule.id).pass)run=approveCorrection(s,run,rule.id);
  }
  const receipt=await buildReceipt(s,recordDecision(s,verify(s,run)));
  assert.equal((await go(receipt)).gate,'GO');
  receipt.snapshots.verifiedTarget.pop();
  await assert.rejects(go(receipt));
});
test('Pro validation checks provider, variant, expiry and availability',async()=>{
  const offer={storeId:1,productId:2,variantId:3};
  const meta={store_id:1,product_id:2,variant_id:3};
  const validate=(changes={})=>requirePro('TEST',offer,async(url,options)=>{
    assert.equal(url,'https://api.lemonsqueezy.com/v1/licenses/validate');
    assert.equal(options.body.toString(),'license_key=TEST');
    return {ok:true,json:async()=>({valid:true,meta,license_key:{status:'active',expires_at:null},...changes})};
  });
  await validate();
  await assert.rejects(validate({meta:{...meta,variant_id:4}}),/REJECTED/);
  await assert.rejects(validate({license_key:{status:'active',expires_at:'2020-01-01'}}),/REJECTED/);
  await assert.rejects(validate({valid:false}),/REJECTED/);
  await assert.rejects(requirePro('TEST',offer,async()=>{throw Error()}),/UNAVAILABLE/);
});
test('bundled MCP over stdio with redacted results',async(t)=>{
  const client = new Client({name:'smoke',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve(import.meta.dirname,'..','plugin/verify.cjs')],env:{SIGNAL392_VERIFY_ROOT:resolve(import.meta.dirname,'..','examples')}}));
  t.after(()=>client.close());
  assert.equal((await client.listTools()).tools.length,4);
  const call=(name,args)=>client.callTool({name,arguments:args});
  const report=await call('compare_snapshots',pair);
  assert.equal(report.structuredContent.changedRows,1);
  assert.equal(report.structuredContent.missingKeys,1);
  assert.equal(report.structuredContent.extraKeys,1);
  assert.doesNotMatch(JSON.stringify(report),/10\.25/);
  assert.equal((await call('compare_snapshots',{...pair,target:'corrected.csv'})).structuredContent.result,'MATCH');
  assert.equal((await call('compare_snapshots',{...pair,source:'../x.csv'})).isError,true);
  assert.equal((await call('verify_suite',{pairs:[pair]})).isError,true);
});
test('batch requires authorization before reading, blocks a mixed batch',async()=>{
  const {suite}=await import('../core.mjs');
  let reads=0;
  await assert.rejects(suite(()=>reads++,[pair],async()=>{throw Error('denied')}),/denied/);
  assert.equal(reads,0);
  const read=reader(resolve(import.meta.dirname,'..','examples'));
  const result=await suite(read,[pair,{...pair,target:'corrected.csv'}],async()=>{});
  assert.deepEqual(result.checks.map(item=>item.result),['BLOCK','MATCH']);
  assert.equal(result.result,'BLOCK');
});
