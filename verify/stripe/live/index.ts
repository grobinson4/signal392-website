// Dedicated production function. Billing state and signing purposes are isolated from test mode.
import postgres from 'npm:postgres@3.4.7';
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, {
  prepare: false,
  max: 2,
  idle_timeout: 10,
  connect_timeout: 6,
});
const price = 'price_1Um78kPGi2RlHkFGs74diW0W',
  product = 'prod_VniZgUICPHmA1c';
const allowedOrigins = new Set(['https://signal392.com', 'https://grobinson4.github.io']);
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (n) => n.toString(16).padStart(2, '0')).join('');
const respond = (status: number, value: unknown = {}, origin: string | null = null) =>
  Response.json(value, {
    status,
    headers: {
      'cache-control': 'no-store',
      vary: 'Origin',
      ...(origin && allowedOrigins.has(origin) ? { 'access-control-allow-origin': origin } : {}),
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
      'x-content-type-options': 'nosniff',
    },
  });
async function webhook(raw: string, signature: string) {
  const send = respond;
  const pieces = signature.split(','),
    ts = Number(pieces.find((p) => p.startsWith('t='))?.slice(2));
  if (!Number.isSafeInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return send(400);
  const [config] =
    await sql`select decrypted_secret as secret from vault.decrypted_secrets where name='s392_stripe_live_webhook_v1'`;
  if (!config?.secret) return send(503);
  const mac = await crypto.subtle.importKey(
    'raw',
    enc.encode(config.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  let signed = false;
  for (const s of pieces.filter((p) => /^v1=[0-9a-f]{64}$/.test(p))) {
    const bytes = Uint8Array.from(s.slice(3).match(/../g)!, (x) => parseInt(x, 16));
    if (await crypto.subtle.verify('HMAC', mac, bytes, enc.encode(ts + '.' + raw))) signed = true;
  }
  if (!signed) return send(400);
  const event = JSON.parse(raw),
    o = event.data.object,
    kind = event.type,
    at = event.created;
  if (event.livemode !== true || o.livemode !== true || !Number.isSafeInteger(at)) return send(400);
  if (kind === 'charge.dispute.created' || kind === 'charge.dispute.closed') {
    if (!o.payment_intent) return send(503);
    const closed = kind === 'charge.dispute.closed';
    await sql`insert into verify_live.disputes(id,payment_intent,closed,won)
      values(${o.id},${o.payment_intent},${closed},${closed && o.status === 'won'})
      on conflict(id) do update set closed=excluded.closed,won=excluded.won
      where not verify_live.disputes.closed`;
    return send(200, { received: true });
  }
  // Stripe sends the subscription, invoice and payment intent in separate events.
  // Persist independent facts so a refund received first cannot be overwritten.
  if (kind === 'invoice_payment.paid' || kind === 'charge.refunded') {
    const refund = kind === 'charge.refunded';
    if (refund && (!o.refunded || o.amount_refunded !== o.amount || !(o.amount > 0)))
      return send(200);
    if (!refund && (o.status !== 'paid' || o.payment?.type !== 'payment_intent')) return send(200);
    const intent = refund ? o.payment_intent : o.payment.payment_intent;
    if (!/^pi_[a-zA-Z0-9]+$/.test(intent) || (!refund && !/^in_[a-zA-Z0-9]+$/.test(o.invoice)))
      return send(503);
    await sql.begin(async (tx) => {
      const inserted = await tx`insert into verify_live.stripe_events(id,kind,created)
        values(${event.id},${kind},${at}) on conflict do nothing returning id`;
      if (!inserted.length) return;
      if (refund)
        await tx`insert into verify_live.full_refunds values(${intent},${at}) on conflict do nothing`;
      else
        await tx`insert into verify_live.invoice_payments values(${intent},${o.invoice}) on conflict do nothing`;
    });
    return send(200, { received: true });
  }
  const sub = kind.startsWith('customer.subscription.'),
    checkout = kind.startsWith('checkout.session.');
  const id = sub ? o.id : o.subscription || o.parent?.subscription_details?.subscription;
  if (!/^sub_[a-zA-Z0-9]+$/.test(id) || !o.customer) return send(200);
  const link = checkout
    ? (await sql`select payment_link from verify_live.settings`)[0]?.payment_link
    : null;
  if (
    checkout &&
    (!link || o.payment_link !== link || o.payment_status !== 'paid' || o.mode !== 'subscription')
  )
    return send(200);
  if (
    sub &&
    o.metadata?.product !== 'signal392_verify_pro' &&
    o.items?.data?.[0]?.price?.id !== price &&
    kind === 'customer.subscription.created'
  )
    return send(200);
  const ref = checkout ? o.client_reference_id : null;
  const hash = typeof ref === 'string' && /^s392_[a-f0-9]{64}$/.test(ref) ? ref.slice(5) : null;
  if (checkout && !hash) return send(422);
  const line = o.items?.data?.[0];
  const ended = kind === 'customer.subscription.deleted' || o.status === 'canceled';
  const approved =
    line?.price?.id === price &&
    line?.price?.product === product &&
    o.items?.data?.length === 1 &&
    line?.quantity === 1;
  const expires = Math.min(
    line?.current_period_end || o.current_period_end || 0,
    o.cancel_at || Number.MAX_SAFE_INTEGER,
  );
  await sql.begin(async (tx) => {
    const inserted =
      await tx`insert into verify_live.stripe_events(id,kind,created) values(${event.id},${kind},${at}) on conflict do nothing returning id`;
    if (!inserted.length) return;
    await tx`insert into verify_live.subscriptions(subscription_id,customer_id) values(${id},${o.customer}) on conflict do nothing`;
    const [current] =
      await tx`select customer_id,license_hash from verify_live.subscriptions where subscription_id=${id} for update`;
    if (current.customer_id !== o.customer) return;
    if (hash && !current.license_hash)
      await tx`update verify_live.subscriptions set license_hash=${hash} where subscription_id=${id} and not exists(select 1 from verify_live.subscriptions where license_hash=${hash})`;
    if (checkout) {
      const [bound] =
        await tx`select license_hash from verify_live.subscriptions where subscription_id=${id}`;
      if (bound.license_hash !== hash) throw Error('Unbound checkout');
    }
    if (sub)
      await tx`update verify_live.subscriptions set state=${ended ? 'canceled' : approved && !o.pause_collection ? o.status : 'denied'},
 period_end=${expires},cancelled=${!!o.cancel_at_period_end || !!o.cancel_at},last_change=${at},revoked=revoked or ${ended},updated=now()
 where subscription_id=${id} and (last_change<=${at} or ${ended})`;
    if (kind === 'invoice.paid' || kind === 'invoice.payment_failed') {
      const paid = o.status === 'paid' && o.amount_paid > 0 && o.currency === 'usd';
      if (paid) {
        const item = o.lines?.data?.find(
          (l: any) => (l.pricing?.price_details?.price ?? l.price?.id) === price,
        );
        if (!item) return;
        await tx`insert into verify_live.paid_invoices(invoice_id, subscription_id, starts, ends)
          values(${o.id},${id},${item.period.start},${item.period.end}) on conflict do nothing`;
      }
      await tx`update verify_live.subscriptions set paid=${paid},last_payment=${at},updated=now() where subscription_id=${id} and last_payment<=${at}`;
    }
  });
  return send(200, { received: true });
}
Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  const send = (status: number, value: unknown = {}) => respond(status, value, origin);
  try {
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path.endsWith('/health')) {
      const [v] =
        await sql`select exists(select 1 from verify_private.keys where purpose='production_entitlement_v1') as ready,
        exists(select 1 from vault.secrets where name='s392_stripe_live_webhook_v1') as webhook,
        exists(select 1 from verify_live.settings where payment_link is not null) as checkout`;
      return send(v.ready ? 200 : 503, {
        service: 'verify',
        sandbox: false,
        ready: v.ready,
        webhook: v.webhook,
        checkout: v.checkout,
      });
    }
    if (req.method === 'OPTIONS') return send(200);
    if (req.method !== 'POST') return send(405);
    const hook = path.endsWith('/stripe');
    if (Number(req.headers.get('content-length') || 0) > (hook ? 1048576 : 600)) return send(413);
    if (hook) return await webhook(await req.text(), req.headers.get('stripe-signature') || '');
    if (!path.endsWith('/v1/entitlement')) return send(404);
    if (origin !== null && !allowedOrigins.has(origin)) return send(403);
    const key = /^Bearer (svl_[a-f0-9]{64})$/.exec(req.headers.get('authorization') || '')?.[1];
    if (!key) return send(401);
    const input = await req.json();
    if (
      typeof input.nonce !== 'string' ||
      !/^[a-f0-9]{48}$/.test(input.nonce) ||
      !(
        input.reportHash === null ||
        (typeof input.reportHash === 'string' && /^[a-f0-9]{64}$/.test(input.reportHash))
      )
    )
      return send(400);
    const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(key)));
    const [sub] =
      await sql`select period_end,cancelled from verify_live.current_grants where license_hash=${hash}`;
    if (!sub) return send(403);
    const issued = Date.now(),
      through = Number(sub.period_end) * 1000;
    const payload = JSON.stringify({
      aud: 'signal392-verify/pro-v1',
      store: 'stripe-live',
      product,
      variant: price,
      test: false,
      nonce: input.nonce,
      reportHash: input.reportHash,
      status: sub.cancelled ? 'cancelled' : 'active',
      through: new Date(through).toISOString(),
      issued,
      expires: Math.min(issued + 60000, through),
    });
    const [sig] =
      await sql`select encode(verify_private.sign_payload('production_entitlement_v1',convert_to(${payload},'UTF8')),'base64') as signature`;
    if (!sig.signature) return send(503);
    return send(200, { payload, signature: sig.signature.replace(/\s/g, '') });
  } catch {
    return send(503);
  }
});
