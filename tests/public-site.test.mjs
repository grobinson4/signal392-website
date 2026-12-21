import {readFileSync,existsSync} from "node:fs";
import {resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const read=(p)=>readFileSync(resolve(root,p),"utf8");
const pages=["index.html","engineering/index.html","field-notes/index.html","frequency/index.html"];
const anchors=["services","government","security","pilot","assessment","security-assessment","delivery","work","contact"];
test("public pages share one clear four-link navigation and one H1",()=>{
  for(const path of pages){
    const html=read(path);
    const nav=html.match(/<nav aria-label="Main navigation">(.*?)<\/nav>/s)?.[1]??"";
    assert.deepEqual([...nav.matchAll(/<a[^>]*>([^<]+)<\/a>/g)].map(m=>m[1]),["Engineering","Field Notes","Frequency","About"],path);
    assert.equal([...html.matchAll(/<h1\b/g)].length,1,path);
    assert.match(html,/<main id="main">/,path);
  }
});
test("engineering preserves legacy content and project paths",()=>{
  const html=read("engineering/index.html");
  for(const anchor of anchors)assert.match(html,new RegExp('id="'+anchor+'"'),anchor);
  for(const href of ["../migration-lab/","../discovery/","mailto:contracts@signal392.com"])assert.ok(html.includes(href),href);
});
test("legacy homepage anchors resolve to the same engineering section",()=>{
  const code=read("legacy-navigation.js");
  for(const anchor of [...anchors,"about","proof","top","newsletter"]){
    let dest=null;
    const href="https://example.test/site/#"+anchor;
    const location={href,hash:"#"+anchor,replace(url){dest=String(url)}};
    vm.runInNewContext(code,{URL,location,window:{addEventListener(){}}});
    assert.equal(dest,anchors.includes(anchor)?"https://example.test/site/engineering/#"+anchor:null,anchor);
  }
});
test("newsletter, catalog and existing members retain their destinations",()=>{
  const kit="https://signal392.kit.com/30da05d1d8";
  for(const path of ["index.html","field-notes/index.html","frequency/index.html"])assert.ok(read(path).includes(kit));
  const field=read("field-notes/index.html"),freq=read("frequency/index.html");
  for(const token of ['id="research-library"','id="catalog-status"','id="field-notes-catalog"','src="catalog.mjs?v=1"'])assert.ok(field.includes(token),token);
  for(const token of ['href="request/"','href="login/"','href="../field-notes/"'])assert.ok(freq.includes(token),token);
  for(const path of ["frequency/request/index.html","frequency/login/index.html","frequency/hub/index.html","field-notes/catalog.mjs","migration-lab/index.html","discovery/index.html"])assert.ok(existsSync(resolve(root,path)),path);
});
