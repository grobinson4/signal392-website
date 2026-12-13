import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import offer from '../offer.json' with { type: 'json' };
import { configuredOffer, requirePro, verifyReceipt } from '../license.mjs';

test('Stripe client is restricted to the approved live environment', () => {
  assert.ok(configuredOffer(offer));
  for (const change of [
    { serviceOrigin: 'https://example.org' },
    { testMode: true },
    { variantId: 'wrong' },
    { storeId: 'stripe-sandbox' },
  ])
    assert.equal(configuredOffer({ ...offer, ...change }), false);
});
test('Stripe nonce and mode binding prevents reuse across environments', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const plan = { ...offer, publicKey: publicKey.export({ format: 'pem', type: 'spki' }) };
  const fake = async (url, options) => {
    assert.equal(url, offer.serviceOrigin + '/v1/entitlement');
    const payload = JSON.stringify({
      aud: 'signal392-verify/pro-v1',
      store: offer.storeId,
      product: offer.productId,
      variant: offer.variantId,
      test: false,
      issued: Date.now(),
      expires: Date.now() + 30000,
      ...JSON.parse(options.body),
    });
    return Response.json({
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
    });
  };
  const proof = await requirePro('test', plan, fake);
  assert.equal(verifyReceipt(proof, plan).test, false);
  assert.throws(() => verifyReceipt(proof, { ...plan, testMode: true }));
  await assert.rejects(
    requirePro('test', plan, async () => Response.json(proof)),
    /REJECTED/,
  );
  await assert.rejects(
    requirePro('test', plan, async () => new Response('', { status: 403 })),
    /REJECTED/,
  );
});
