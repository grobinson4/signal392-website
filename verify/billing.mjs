// Deploy this service separately. No provider credentials or signing keys belong in the site.
import { createServer } from 'node:http';
import { sign, createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { configuredOffer } from './license.mjs';
import offer from './offer.json' with { type: 'json' };

const positive = (v) => Number.isSafeInteger(v) && v > 0;
const future = (s) => typeof s === 'string' && Date.parse(s) > Date.now();
export async function subscription(key, product, token, request = fetch) {
  const base = 'https://api.lemonsqueezy.com/v1/';
  async function get(path, options) {
    const r = await request(base + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(4800),
    });
    if (!r.ok) throw Error('PROVIDER_UNAVAILABLE');
    return r.json();
  }
  const {
    valid,
    meta,
    license_key: license,
  } = await get('licenses/validate', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams({ license_key: key }),
  });
  if (
    valid !== true ||
    !['active', 'inactive'].includes(license?.status) ||
    !(license.expires_at === null || future(license.expires_at)) ||
    meta?.store_id !== product.storeId ||
    meta.product_id !== product.productId ||
    meta.variant_id !== product.variantId ||
    ![meta.customer_id, meta.order_item_id, meta.order_id].every(positive)
  )
    return null;
  const result = await get('subscriptions?filter[order_item_id]=' + meta.order_item_id, {
    headers: { Accept: 'application/vnd.api+json', Authorization: 'Bearer ' + token },
  });
  if (!Array.isArray(result.data) || result.data.length !== 1 || result.links?.next) return null;
  const s = result.data[0].attributes;
  if (
    !s ||
    s.test_mode !== product.testMode ||
    !['store_id', 'product_id', 'variant_id', 'customer_id', 'order_id', 'order_item_id'].every(
      (k) => s[k] === meta[k],
    )
  )
    return null;
  const end =
    s.status === 'cancelled' ? s.ends_at : s.status === 'on_trial' ? s.trial_ends_at : s.renews_at;
  if (
    !['active', 'on_trial', 'cancelled'].includes(s.status) ||
    !future(end) ||
    s.pause != null ||
    (s.ends_at != null && !future(s.ends_at))
  )
    return null;
  return {
    status: s.status,
    through: end,
    until: Math.min(
      Date.parse(end),
      Date.parse(s.ends_at) || Infinity,
      Date.parse(license.expires_at) || Infinity,
    ),
  };
}

export function billingServer({ product = offer, token, privateKey, origin, request = fetch }) {
  if (
    product.provider === 'stripe' ||
    !configuredOffer(product) ||
    !token ||
    !/^https:\/\/[a-zA-Z0-9.-]+$/.test(origin) ||
    privateKey.asymmetricKeyType !== 'ed25519' ||
    !createPublicKey(privateKey).equals(createPublicKey(product.publicKey))
  )
    throw Error('Invalid billing configuration');
  return createServer({ maxHeaderSize: 8192, requestTimeout: 15000 }, async (req, res) => {
    const send = (code, data = {}) => {
      res.writeHead(code, {
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };
    if (req.headers.origin && req.headers.origin !== origin) return send(403);
    if (req.url !== '/v1/entitlement') return send(404);
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'POST');
    if (req.method === 'OPTIONS') return send(204);
    if (req.method !== 'POST') return send(405);
    const key = /^Bearer ([a-zA-Z0-9_-]{8,256})$/.exec(req.headers.authorization || '')?.[1];
    if (!key) return send(401);
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 512) return send(413);
      }
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        return send(400);
      }
      if (
        !data ||
        !Object.keys(data).every((k) => ['nonce', 'reportHash'].includes(k)) ||
        typeof data.nonce !== 'string' ||
        !/^[a-f0-9]{48}$/.test(data.nonce) ||
        !(
          data.reportHash === null ||
          (typeof data.reportHash === 'string' && /^[a-f0-9]{64}$/.test(data.reportHash))
        )
      )
        return send(400);
      const sub = await subscription(key, product, token, request);
      if (!sub) return send(403);
      const issued = Date.now();
      const payload = JSON.stringify({
        aud: 'signal392-verify/pro-v1',
        store: product.storeId,
        product: product.productId,
        variant: product.variantId,
        test: product.testMode,
        nonce: data.nonce,
        reportHash: data.reportHash,
        status: sub.status,
        through: sub.through,
        issued,
        expires: Math.min(issued + 60000, sub.until),
      });
      send(200, { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') });
    } catch {
      send(503);
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  billingServer({
    token: env.LEMONSQUEEZY_API_KEY,
    privateKey: createPrivateKey(readFileSync(env.VERIFY_ENTITLEMENT_KEY_FILE)),
    origin: env.VERIFY_DASHBOARD_ORIGIN,
  }).listen(Number(env.PORT || 8787), '127.0.0.1');
}
