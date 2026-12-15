// Local sandbox portal. One temporary pairing per agent. No Stripe credential in this process.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {agents, operator} from './service.mjs';
import {usagePage} from './recovery.mjs';

const form = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verify · Agent receipts</title>
<style>body{font:18px/1.6 system-ui;color:#102a43;background:#f5f8fa;margin:10vh auto;max-width:34rem;padding:1rem}
input,button{font:inherit;padding:.55rem;border:1px solid #37606a;border-radius:.3rem}button{background:#075e58;color:white}</style>
<strong>Signal392 Verify · Sandbox</strong><h1>View agent usage</h1>
<form method="post"><label>Temporary pairing code<br><input name="code" type="password"
required autocomplete="off" spellcheck="false"></label> <button>View receipts</button></form></html>`;

export async function portal(db, agent, ttl=600) {
  const admin=operator(db);
  const { token, fingerprint }=await admin.issue(agent,'read',ttl);
  let code=randomBytes(16).toString('hex'), origin;
  const server=createServer({maxHeaderSize:4096, requestTimeout:10000},async(req,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Cache-Control','no-store');
    // Native form POSTs can send Origin: null under no-referrer. Retain the
    // loopback origin on the pairing form only. Keep receipt responses private.
    res.setHeader('Referrer-Policy',req.method==='GET'?'same-origin':'no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const deny=(reason='Use the exact local address printed by the dashboard command.')=>
      res.writeHead(403).end('<h1>Access denied</h1><p>'+reason+'</p>');
    try {
      if ('http://'+req.headers.host!==origin || req.url!=='/') return deny();
      if(req.method==='GET') return res.end(form);
      if(req.method!=='POST'||req.headers.origin!==origin||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/x-www-form-urlencoded')return deny();
      let body='';
      for await(const chunk of req){body+=chunk;if(body.length>64)return deny();}
      if(!code)return deny('This code has already been used. Restart the dashboard for a new code.');
      if(new URLSearchParams(body).get('code')?.trim()!==code)
        return deny('Check the pairing code from this dashboard window and try again.');
      code=null;
      res.end(await usagePage(agents(db),token));
    } catch {res.writeHead(503).end('Unable to load usage. Restart the dashboard and try again.');}
  });
  try {
    await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  } catch(e){await admin.revoke(fingerprint);throw e;}
  origin='http://127.0.0.1:'+server.address().port;
  let finish;
  const closed=new Promise(resolve=>{finish=resolve;});
  const close=async()=>{
    code=null;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    try {await admin.revoke(fingerprint);} finally {finish();}
  };
  const timer=setTimeout(()=>close().catch(()=>{}),ttl*1000);
  return {origin,code,close,closed};
}