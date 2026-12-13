import {build} from 'esbuild';
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
const {metafile} = await build({entryPoints:['server.mjs'],outfile:'plugin/verify.cjs',
  target:'node22',platform:'node',format:'cjs',bundle:true,minify:true,legalComments:'inline',metafile:true});
const dirs = new Set(Object.keys(metafile.inputs).filter(s=>s.startsWith('node_modules/'))
  .map(s=>s.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]));
const notices = [];
for(const dir of [...dirs].sort()){
  const license = readdirSync(dir).find(s=>/^licen[cs]e(\.\w+)?$/i.test(s));
  if(!license) throw Error('Missing license for '+dir);
  notices.push(dir+'\n'+readFileSync(dir+'/'+license,'utf8'));
}
writeFileSync('plugin/THIRD_PARTY.txt',notices.join('\n\n'));
