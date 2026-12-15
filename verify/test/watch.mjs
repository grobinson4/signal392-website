import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fileURLToPath} from 'node:url';
import {webhook} from '../usage/watch.mjs';
import {publish,snapshot,explain} from '../usage/audit.mjs';

test('M7 signed loopback wake, stale, altered, replay and live events',async t=>{
  const key='whsec_'+'a'.repeat(32);
  let count=0;
  const server=await webhook(key,()=>count++);
  t.after(()=>server.close());
  const post=async(live=false,offset=0,alter=false)=>{
    const body=JSON.stringify({object:'event',id:'evt_test',livemode:live,type:'refund.updated'});
    const time=Math.floor(Date.now()/1000)+offset;
    const sig=createHmac('sha256',key).update(time+'.'+body).digest('hex');
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/stripe',{
      method:'POST',body:alter?body+' ':body,headers:{'stripe-signature':'t='+time+',v1='+sig}});
    return r.status;
  };
  assert.equal(await post(true),400);
  assert.equal(await post(false,-400),400);
  assert.equal(await post(false,0,true),400);
  assert.equal(await post(),204);
  assert.equal(await post(),204);
  assert.equal(count,1);
});

test('M7 redacted dashboard and real MCP stdio read, stale snapshot rejected',async t=>{
  const home=await mkdtemp(join(tmpdir(),'verify-test-'));
  const dir=join(home,'.signal392','sandbox');
  const client=new Client({name:'verify-test',version:'1'});
  t.after(async()=>{await client.close();await rm(home,{recursive:true,force:true});});
  const value={sandbox:true,checkedAt:new Date().toISOString(),gross:400,refunded:200,held:0,
    cap:1000,remaining:600,items:[{kind:'delivery',state:'issued',health:'verified'}]};
  await assert.rejects(publish({...value,payment:'secret'},dir));
  await publish(value,dir);
  assert.match(await readFile(join(dir,'audit.html'),'utf8'),/\$6\.00/);
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('../usage/audit-mcp.mjs',import.meta.url))],env:{HOME:home,USERPROFILE:home}}));
  const name='verify_sandbox_audit';
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name),[name]);
  const read=()=>client.callTool({name,arguments:{}});
  const audit=JSON.parse((await read()).content[0].text);
  assert.deepEqual(audit,explain(value));
  assert.deepEqual([audit.netSpend,audit.expectedRemaining,audit.allowanceMatches,audit.refundsRestoreAllowance],[200,600,true,false]);
  assert.equal(explain({...value,remaining:800}).allowanceMatches,false);
  assert.equal(explain({...value,held:200}).expectedRemaining,400);
  assert.equal(explain({...value,cap:100}).expectedRemaining,0);
  const html=await readFile(join(dir,'audit.html'),'utf8');
  assert.match(html,/Net spend<b>\$2\.00/);
  assert.match(html,/Allowance verified/);
  await publish({...value,checkedAt:new Date(0).toISOString()},dir);
  await assert.rejects(snapshot(dir),/STALE/);
  assert.equal((await read()).isError,true);
});
