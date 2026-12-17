import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {scan,webhook} from './watch.mjs';
import {publish,folder} from './audit.mjs';

export async function monitor7(db,provider,args,save=publish){
  const authorize=args.includes('--authorize-sandbox-recovery');
  let listener,stopped=false,waiter,woken=false;
  const wake=()=>{woken=true;waiter?.abort();};
  const stop=()=>{stopped=true;wake();};
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try{
    if(args.includes('--webhook')){
      const secret=(await readFile(join(folder,'stripe-test.secret'),'utf8')).trim();
      if(!/^whsec_[a-zA-Z0-9]{16,}$/.test(secret))throw Error('INVALID_WEBHOOK_SECRET');
      listener=await webhook(secret,wake,39207);
      console.log('Local sandbox webhook http://127.0.0.1:39207/stripe');
    }
    console.log('Sandbox audit',join(folder,'audit.html'));
    while(!stopped){
      woken=false;
      // A reconnect drops the session lock. Stop instead of silently racing the launcher.
      const [lock]=await db`select 1 from pg_locks where locktype='advisory' and pid=pg_backend_pid()
        and granted and classid=0 and objid=39203 and objsubid=1`;
      if(!lock)throw Error('WORKER_LOCK_LOST');
      const report=await scan(db,provider,authorize);
      await save(report);
      console.log(report.checkedAt,report.items.map(i=>i.kind+' '+i.health).join(', '));
      if(stopped||args.includes('--once'))break;
      await sleep(2000);
      if(!woken){
        waiter=new AbortController();
        await sleep(58000,null,{signal:waiter.signal}).catch(e=>{if(e.name!=='AbortError')throw e;});
      }
    }
  }finally{
    listener?.close();
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}
