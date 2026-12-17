import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {publish} from '../usage/audit.mjs';

const chrome=['/usr/bin/google-chrome','/opt/google/chrome/chrome'].find(x=>existsSync(x));
test('M7 Chrome dashboard at 390 and 1200 pixels',{skip:!chrome},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'verify-dashboard-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await publish({sandbox:true,checkedAt:new Date().toISOString(),gross:400,refunded:200,held:0,
    cap:1000,remaining:600,items:[{kind:'delivery',state:'issued',health:'verified'},
    {kind:'refund',state:'refunded',health:'verified'}]},dir);
  const file=join(dir,'audit.html');
  const html=await readFile(file,'utf8');
  const child=html+`<script>
    const width=innerWidth;
    if(document.documentElement.scrollWidth<=width &&
       document.querySelectorAll('td.verified').length===2 &&
       document.querySelector('p.verified').innerText.includes('$6.00 remaining') &&
       document.querySelector('section').innerText.includes('$2.00') &&
       [...document.querySelectorAll('td,th,b')].every(x=>x.getBoundingClientRect().width>0))
       parent.document.body.dataset.valid=String(width);
    </script>`;
  for(const width of [390,1200]){
    const src=child.replaceAll('&','&amp;').replaceAll('"','&quot;');
    await writeFile(file,'<!doctype html><body><iframe width="'+width+'" height="1200" srcdoc="'+src+'"></iframe>');
    const out=execFileSync(chrome,['--headless','--disable-gpu','--disable-background-networking',
      '--user-data-dir='+join(dir,'profile'+width),'--window-size=1400,1400','--dump-dom',
      pathToFileURL(file).href],{encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']});
    assert.match(out,new RegExp('data-valid="'+width+'"'));
    t.diagnostic('Verified '+width+'px layout and allowance');
  }
});
