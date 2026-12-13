import { createHash, sign, verify, createPublicKey, createPrivateKey } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function inventory(base) {
  const files = {};
  const add = (name) => {
    const path = join(base, name),
      info = lstatSync(path);
    if (info.isSymbolicLink()) throw Error('Symlink in release');
    if (info.isDirectory()) {
      for (const child of readdirSync(path).sort()) add(name + '/' + child);
    } else if (info.isFile()) files[name] = hash(readFileSync(path));
    else throw Error('Unsupported release file');
  };
  for (const name of [
    'plugin',
    'dashboard',
    'offer.json',
    'package.json',
    'package-lock.json',
    'billing.mjs',
    'license.mjs',
    'ci.mjs',
    'release.mjs',
  ])
    add(name);
  return files;
}
export function manifest(base) {
  const version = JSON.parse(readFileSync(join(base, 'package.json'))).version;
  if (version !== JSON.parse(readFileSync(join(base, 'plugin/.claude-plugin/plugin.json'))).version)
    throw Error('Version mismatch');
  return (
    JSON.stringify({ product: 'signal392-verify', version, files: inventory(base) }, null, 2) + '\n'
  );
}
export function signRelease(base, key) {
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Use Ed25519');
  const bytes = manifest(base);
  writeFileSync(join(base, 'release/manifest.json'), bytes);
  writeFileSync(
    join(base, 'release/manifest.sig'),
    sign(null, Buffer.from(bytes), key).toString('base64') + '\n',
  );
  writeFileSync(
    join(base, 'release/public.pem'),
    createPublicKey(key).export({ format: 'pem', type: 'spki' }),
  );
}
export function checkRelease(base, pin) {
  const key = createPublicKey(readFileSync(join(base, 'release/public.pem')));
  const fingerprint = hash(key.export({ format: 'der', type: 'spki' }));
  if (key.asymmetricKeyType !== 'ed25519' || pin !== fingerprint) throw Error('Untrusted release key');
  const bytes = readFileSync(join(base, 'release/manifest.json'));
  if (
    !verify(
      null,
      bytes,
      key,
      Buffer.from(readFileSync(join(base, 'release/manifest.sig'), 'utf8'), 'base64'),
    ) ||
    !bytes.equals(Buffer.from(manifest(base)))
  )
    throw Error('Signature or file inventory mismatch');
  return fingerprint;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = import.meta.dirname;
  if (process.argv[2] === 'sign') {
    const keyFile = resolve(process.env.VERIFY_RELEASE_KEY_FILE || '');
    if (keyFile.startsWith(base + sep)) throw Error('Keep the private key outside the project');
    signRelease(base, createPrivateKey(readFileSync(keyFile)));
  } else if (process.argv[2] === 'verify') {
    console.log(
      'Verified Ed25519 release',
      checkRelease(base, process.argv[3] || process.env.VERIFY_RELEASE_PIN),
    );
  } else throw Error('Use sign or verify <trusted-key-fingerprint>');
}
