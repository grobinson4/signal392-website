// From verify/ run npm ci --ignore-scripts, then node usage/sandbox.mjs.
// Requires Node 22.14+ and local Docker. No credentials in argv or child environments.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const mode=process.argv[2]??'m3';
const name = mode==='m3'?'signal392-verify-m3-local':'signal392-verify-m4-local';
const label = 'signal392.verify.m3';
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

export async function readKey(input = process.stdin) {
  if (!input.isTTY) throw Error('INTERACTIVE_TERMINAL_REQUIRED');
  const raw = input.isRaw;
  input.setRawMode(true);
  let key = '';
  try {
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const c of chunk.toString()) {
        if (c === '\x03' || c === '\x04') throw Error('CANCELLED');
        if (c === '\r' || c === '\n') {
          if (!/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)) throw Error('SANDBOX_KEY_REQUIRED');
          return key;
        }
        if (c === '\b' || c === '\x7f') key = key.slice(0, -1);
        else key += c;
      }
    }
    throw Error('CANCELLED');
  } finally {
    input.setRawMode(raw);
    input.pause();
  }
}

async function localDb() {
  const endpoint = docker('context','inspect','--format','{{.Endpoints.docker.Host}}');
  if (process.env.DOCKER_HOST || !/^(unix|npipe):/.test(endpoint))
    throw Error('LOCAL_DOCKER_REQUIRED');
  const existing = docker('ps','-a','--filter','name=^/' + name + '$','--format','{{.ID}}');
  if (!existing) {
    console.log('Starting isolated PostgreSQL 16 on loopback.');
    docker('run','-d','--name',name,'--label',label + '=1','-p','127.0.0.1::5432',
      '-e','POSTGRES_PASSWORD=' + randomBytes(24).toString('hex'),'postgres:16');
  }
  const info = JSON.parse(docker('inspect',name))[0];
  if (info.Config.Labels?.[label] !== '1' || info.Config.Image !== 'postgres:16')
    throw Error('UNEXPECTED_CONTAINER');
  if (!info.State.Running) docker('start',info.Id);
  const port = docker('port',info.Id,'5432/tcp').match(/^127\.0\.0\.1:(\d+)$/);
  const password = info.Config.Env.find(x => x.startsWith('POSTGRES_PASSWORD='))?.split('=')[1];
  if (!port || !password) throw Error('CHECK_LOCAL_DATABASE');
  for (let i = 0; i < 60; i++) {
    try {
      docker('exec',info.Id,'pg_isready','-h','127.0.0.1','-U','postgres');
      const {default: postgres} = await import('postgres');
      return postgres({host:'127.0.0.1',port:Number(port[1]),database:'postgres',
        user:'postgres',password,max:1,onnotice:()=>{}});
    } catch (e) {
      if (e.code === 'ERR_MODULE_NOT_FOUND') throw Error('INSTALL_DEPENDENCIES');
      await sleep(1000);
    }
  }
  throw Error('LOCAL_POSTGRES_TIMEOUT');
}

async function run() {
  if(!['m3','m4','dashboard','monitor','check'].includes(mode))throw Error('INVALID_MODE');
  if (!process.stdin.isTTY) throw Error('INTERACTIVE_TERMINAL_REQUIRED');
  const { acceptance } = await import('./acceptance.mjs');
  const { stripeTest } = await import('./meter.mjs');
  const db = await localDb();
  try {
    const [lock] = await db`select pg_try_advisory_lock(${mode==='dashboard'?39204:39203}::bigint) as acquired`;
    if (!lock.acquired) throw Error('SANDBOX_ALREADY_RUNNING');
    for (const [table, file] of [['operations','up.sql'],['meter_outbox','meter-up.sql']]) {
      const [state] = await db`select to_regclass(${'verify_usage.' + table}) as relation`;
      if (!state.relation) await db.unsafe(readFileSync(new URL(file,import.meta.url),'utf8')).simple();
    }
    if(mode!=='m3'){
      const [schema]=await db`select to_regclass('verify_usage.billing_events') as relation`;
      if(!schema.relation)await db.unsafe(readFileSync(new URL('recovery-up.sql',import.meta.url),'utf8')).simple();
      const {pilot,scopes}=await import('./pilot.mjs');
      const {daily,sweep}=await import('./monitor.mjs');
      const teams=await scopes(db);
      if(mode==='dashboard'){
        const team=teams.find(t=>t.slot===Number(process.argv[3]??1));
        const agent=team?.agents[Number(process.argv[4]??1)-1];
        if(!agent)throw Error('SELECT_EXISTING_TEAM_AND_AGENT');
        const {portal}=await import('./portal.mjs');
        const view=await portal(db,agent);
        console.log('Local agent dashboard',view.origin,'Single-use code for 10 minutes',view.code);
        const stop=()=>view.close().catch(()=>{});
        process.once('SIGINT',stop);
        await view.closed;
        return;
      }
      if(mode!=='m4'&&teams.length!==2)throw Error('RUN_M4_FIRST');
      console.log('Enter the Signal392 sandbox test key locally (hidden), then press Enter.');
      const stripe=stripeTest(await readKey());
      if(mode==='m4')console.log('M4 sandbox evidence',await pilot(db,stripe));
      else if(mode==='check')console.log(await sweep(db,stripe,teams));
      else {
        const controller=new AbortController();
        process.once('SIGINT',()=>controller.abort());
        await daily(db,stripe,teams,controller.signal);
      }
      return;
    }
    console.log('Enter the Signal392 sandbox test key locally (hidden), then press Enter.');
    const api = stripeTest(await readKey());
    const evidence = await acceptance(db, async (...args) => {
      const response = await api(...args);
      if (args[0] === '/v1/billing/meters' || args[0] === '/v1/prices')
        console.log('Created sandbox resource', response.id);
      return response;
    });
    console.log('M3 reconciled', evidence);
    console.log('After saving evidence, remove the disposable database with docker rm -fv ' + name);
  } finally {
    await db.end();
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  run().catch(e => {
    console.error(/^[A-Z0-9_]+$/.test(e.message) ? e.message : 'Check Node dependencies and local Docker.');
    console.error('Keep the database for retries. Rerun within 23 hours after resolving the error.');
    process.exitCode = 1;
  });
