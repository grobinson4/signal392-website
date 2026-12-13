import { randomBytes, verify, createHash, createPublicKey } from 'node:crypto';
import offer from './offer.json' with { type: 'json' };

export const digest = (data) => createHash('sha256').update(data).digest('hex');
export function configuredOffer(o) {
  if (o.provider === 'stripe')
    return (
      o.storeId === 'stripe-live' &&
      o.testMode === false &&
      o.productId === 'prod_VniZgUICPHmA1c' &&
      o.variantId === 'price_1Um78kPGi2RlHkFGs74diW0W' &&
      o.serviceOrigin === 'https://pbqhfqnolomcdloreqjv.supabase.co/functions/v1/verify-live' &&
      !!o.publicKey
    );
  return (
    [o.storeId, o.productId, o.variantId].every((v) => Number.isSafeInteger(v) && v > 0) &&
    typeof o.testMode === 'boolean' &&
    /^https:\/\/[a-zA-Z0-9.-]+$/.test(o.serviceOrigin) &&
    !!o.publicKey
  );
}
export function verifyReceipt(receipt, product = offer) {
  const key = createPublicKey(product.publicKey);
  const { payload, signature } = receipt;
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))
  )
    throw Error('LICENSE_REJECTED');
  const p = JSON.parse(payload);
  if (
    p.aud !== 'signal392-verify/pro-v1' ||
    p.store !== product.storeId ||
    p.product !== product.productId ||
    p.variant !== product.variantId ||
    p.test !== product.testMode
  )
    throw Error('LICENSE_REJECTED');
  return p;
}

export async function requirePro(key, product = offer, request = fetch, reportHash = null) {
  if (!configuredOffer(product)) throw Error('PRO_NOT_CONFIGURED');
  if (!key) throw Error('LICENSE_REQUIRED');
  const nonce = randomBytes(24).toString('hex');
  let response;
  try {
    response = await request(product.serviceOrigin + '/v1/entitlement', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ nonce, reportHash }),
    });
  } catch {
    throw Error('LICENSE_UNAVAILABLE');
  }
  if (!response.ok)
    throw Error([401, 403].includes(response.status) ? 'LICENSE_REJECTED' : 'LICENSE_UNAVAILABLE');
  try {
    const receipt = await response.json(),
      p = verifyReceipt(receipt, product),
      now = Date.now();
    if (
      p.nonce !== nonce ||
      p.reportHash !== reportHash ||
      !Number.isSafeInteger(p.expires) ||
      !Number.isSafeInteger(p.issued) ||
      p.issued > now + 30000 ||
      p.expires <= now ||
      p.expires - p.issued > 60000 ||
      p.expires <= p.issued
    )
      throw Error();
    return receipt;
  } catch {
    throw Error('LICENSE_REJECTED');
  }
}
