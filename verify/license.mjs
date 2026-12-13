import offer from './offer.json' with {type:'json'};

export async function requirePro(key, product=offer, request=fetch) {
  if (![product.storeId,product.productId,product.variantId].every(n=>Number.isSafeInteger(n) && n>0))
    throw Error('PRO_NOT_CONFIGURED');
  if (!key) throw Error('LICENSE_REQUIRED');
  try {
    const response = await request('https://api.lemonsqueezy.com/v1/licenses/validate',{
      method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{Accept:'application/json'}, body:new URLSearchParams({license_key:key})
    });
    if (!response.ok) throw Error();
    const {valid,meta,license_key:license} = await response.json();
    if (valid === true && meta.store_id === product.storeId && meta.product_id === product.productId &&
        meta.variant_id === product.variantId && ['active','inactive'].includes(license.status) &&
        (license.expires_at === null || Date.parse(license.expires_at)>Date.now())) return;
  } catch { throw Error('LICENSE_UNAVAILABLE'); }
  throw Error('LICENSE_REJECTED');
}
