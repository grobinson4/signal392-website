// Exercise a real HTML form submission. A manually supplied Origin header in
// a fetch test does not exercise the browser's referrer policy.
import {spawn} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function nativeForm(view){
  const driver=spawn('chromedriver',['--port=9515'],{stdio:'ignore'});
  let failure, session;
  driver.on('error',err=>{failure=err;});
  const call=async(path,payload,method='POST')=>{
    const response=await fetch('http://127.0.0.1:9515'+path,{
      method,body:payload?JSON.stringify(payload):undefined,
      headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(20000)
    });
    const {value}=await response.json();
    if(!response.ok)throw Error('WebDriver '+path+' '+value.error);
    return value;
  };
  try {
    for(let i=0;i<60;i++){
      if(failure)throw failure;
      if(await call('/status',null,'GET').catch(()=>null))break;
      await sleep(100);
    }
    const {sessionId}=await call('/session',{capabilities:{alwaysMatch:{
      browserName:'chrome','goog:chromeOptions':{args:['--headless','--disable-dev-shm-usage']}
    }}});
    session='/session/'+sessionId;
    const visit=()=>call(session+'/url',{url:view.origin});
    const submit=async(old)=>{
      await call(session+'/execute/sync',{args:[view.code,old],script:`
        if(arguments[1]){
          const m=document.createElement('meta');
          m.name='referrer'; m.content='no-referrer'; document.head.append(m);
        }
        document.querySelector('input').value=arguments[0];
        document.querySelector('form').requestSubmit();
      `});
      for(let i=0;i<50;i++){
        const heading=await call(session+'/execute/sync',{script:"return document.querySelector('h1')?.textContent",args:[]});
        if(heading && heading!=='View agent usage')return heading;
        await sleep(100);
      }
      throw Error('Portal navigation timeout');
    };
    await visit();
    assert.equal(await submit(true),'Access denied');
    await visit();
    assert.equal(await submit(false),'Agent usage');
    await visit();
    assert.equal(await submit(false),'Access denied');
    console.log('Chrome form: old policy denied, same-origin accepted, replay denied');
  } finally {
    if(session)await call(session,null,'DELETE').catch(()=>{});
    driver.kill();
  }
}
