import { build } from 'esbuild';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
const { metafile } = await build({
  entryPoints: ['server.mjs'],
  outfile: 'plugin/verify.cjs',
  target: 'node22',
  platform: 'node',
  format: 'cjs',
  bundle: true,
  minify: true,
  legalComments: 'inline',
  metafile: true,
});
const dirs = new Set(
  Object.keys(metafile.inputs)
    .filter((s) => s.startsWith('node_modules/'))
    .map((s) => s.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]),
);
const notices = [];
for (const dir of [...dirs].sort()) {
  const license = readdirSync(dir).find((s) => /^licen[cs]e(\.\w+)?$/i.test(s));
  if (!license) throw Error('Missing license for ' + dir);
  notices.push(dir + '\n' + readFileSync(dir + '/' + license, 'utf8'));
}
writeFileSync('plugin/THIRD_PARTY.txt', notices.join('\n\n'));

// A portable report viewer for private networks. No billing or network requests.
const shell = readFileSync('dashboard/index.html', 'utf8')
  .replace(
    '<link rel="stylesheet" href="app.css"><script type="module" src="app.mjs"></script>',
    () => '<style>' + readFileSync('dashboard/app.css', 'utf8') + '</style>',
  )
  .replace(
    '<a href="../../migration-lab/">Migration Lab</a><button id="billing">Subscription</button>',
    'Offline viewer',
  )
  .replace(/<dialog[\s\S]*?<\/dialog>/, '');
const app = readFileSync('dashboard/app.mjs', 'utf8').split('/* billing starts */')[0];
const result = await build({
  stdin: { contents: app, resolveDir: process.cwd() + '/dashboard' },
  platform: 'browser',
  format: 'iife',
  bundle: true,
  minify: true,
  write: false,
});
writeFileSync(
  'dashboard/offline.html',
  shell.replace(
    '</body>',
    () =>
      '<script>' + result.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script></body>',
  ),
);
