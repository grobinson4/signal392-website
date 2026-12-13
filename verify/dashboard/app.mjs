import { parseReport, names } from './report.mjs';
const $ = (id) => document.getElementById(id);
const item = (tag, text = '', cls = '') => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  return el;
};
const group = (a, b) => {
  const div = item('div', '', 'top');
  div.append(a, b);
  return div;
};
const label = (result) => item('span', result, 'badge ' + result.toLowerCase());
const fmt = (n) => n.toLocaleString('en-US');
const date = (s) =>
  new Date(s.finishedAt).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
function sample(title, n, counts, tolerated, finishedAt) {
  const rows = Object.entries(counts).flatMap(([type, v]) =>
    Array.from({ length: v }, (_, i) => ({
      type,
      field: type === 'FIELD_MISMATCH' ? 'amount' : type === 'ORPHAN' ? 'account_id' : '—',
      side: type === 'FIELD_MISMATCH' ? 'both' : 'target',
      keyToken: 'sample-' + type.slice(0, 2) + '-' + (i + 1),
    })),
  );
  return {
    title,
    summary: {
      result: rows.length ? 'BLOCK' : 'MATCH',
      sourceRows: n,
      targetRows: n,
      exceptions: rows.length,
      counts,
      toleratedFields: tolerated,
      finishedAt,
      truncated: false,
    },
    rows,
    checks: {
      'Batch markers': 'Matched',
      'Temporary records': 'AES-256-GCM',
      'Report values': 'Redacted',
      'Detail coverage': 'Complete',
    },
  };
}
const examples = () => [
  sample(
    'Payment migration',
    128640,
    { FIELD_MISMATCH: 12, ORPHAN: 4, MISSING_KEY: 2, EXTRA_KEY: 2 },
    86,
    '2026-12-12T15:24Z',
  ),
  sample('Account balances', 48250, {}, 13, '2026-12-12T13:42Z'),
  sample(
    'Invoice reconciliation',
    9521,
    { DUPLICATE_KEY: 3, MISSING_KEY: 3 },
    0,
    '2026-12-11T18:30Z',
  ),
];
let runs = [],
  index = 0,
  page = 0,
  epoch = 0;
function show(list, mode) {
  epoch++;
  runs = list;
  $('mode').textContent = mode;
  $('error').textContent = '';
  $('runs').replaceChildren();
  $('number').textContent = list.length;
  $('review').hidden = !list.length;
  $('clear').disabled = !list.length;
  list.forEach(({ title, summary: s }, i) => {
    const b = item('button', title);
    b.append(item('small', date(s)), label(s.result));
    b.onclick = () => select(i);
    $('runs').append(b);
  });
  if (list.length) select(0);
  else
    for (const id of [
      'chart',
      'checks',
      'rows',
      'metrics',
      'title',
      'label',
      'description',
      'range',
      'note',
      'filter',
    ])
      $(id).replaceChildren();
}
function select(i) {
  index = i;
  page = 0;
  const { summary: s, title, checks } = runs[i];
  [...$('runs').children].forEach((b, j) => b.setAttribute('aria-pressed', i === j));
  $('label').textContent = s.runId ? 'RUN / ' + s.runId.slice(0, 12) : 'EXAMPLE / 0' + (i + 1);
  $('title').textContent = title;
  $('decision').replaceChildren(label(s.result));
  $('description').textContent = s.exceptions
    ? 'Resolve the flagged exceptions before cutover.'
    : 'All configured comparisons passed for this run.';
  $('metrics').replaceChildren(
    ...[
      ['Source rows', s.sourceRows],
      ['Target rows', s.targetRows],
      ['Exceptions', s.exceptions],
      ['Within tolerance', s.toleratedFields],
    ].map(([k, v]) => {
      const box = item('div');
      box.append(item('span', k), item('strong', fmt(v)));
      return box;
    }),
  );
  $('checks').replaceChildren(
    ...Object.entries(checks).map(([a, b]) => group(item('dt', a), item('dd', b))),
  );
  $('chart').replaceChildren();
  $('filter').replaceChildren(new Option('All findings', ''));
  if (!s.exceptions) $('chart').append(item('p', 'No exceptions recorded.'));
  for (const [type, n] of Object.entries(s.counts).sort((a, b) => b[1] - a[1])) {
    const bar = item('div', '', 'bar'),
      fill = item('div');
    fill.style.width = (n / s.exceptions) * 100 + '%';
    bar.append(fill);
    $('chart').append(group(item('span', names[type]), item('strong', fmt(n))), bar);
    $('filter').add(new Option(names[type], type));
  }
  $('note').textContent = s.truncated
    ? 'Detail limit reached. Counts include exceptions omitted from this file.'
    : 'Only shortened key tokens are shown.';
  details();
}
function details() {
  const rows = runs[index].rows.filter((r) => !$('filter').value || r.type === $('filter').value),
    start = page * 8;
  $('rows').replaceChildren(
    ...rows.slice(start, start + 8).map((r) => {
      const tr = item('tr');
      tr.append(...[names[r.type], r.side, r.field, r.keyToken].map((v) => item('td', v)));
      return tr;
    }),
  );
  $('range').textContent = rows.length
    ? start + 1 + '–' + Math.min(start + 8, rows.length) + ' of ' + fmt(rows.length)
    : 'No findings';
  $('prev').disabled = !page;
  $('next').disabled = start + 8 >= rows.length;
}
$('prev').onclick = () => {
  page--;
  details();
};
$('next').onclick = () => {
  page++;
  details();
};
$('filter').onchange = () => {
  page = 0;
  details();
};
$('save').onclick = () => {
  const r = runs[index],
    a = item('a');
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify({ sample: !r.summary.runId, ...r.summary }, null, 2)], {
      type: 'application/json',
    }),
  );
  a.download = 'verify-' + (r.summary.runId || 'sample') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('reset').onclick = () => show(examples(), 'Sample data');
$('clear').onclick = () => show([], 'No reports');
$('import').onclick = () => $('files').click();
$('files').onchange = async (e) => {
  const files = [...e.target.files],
    id = ++epoch;
  e.target.value = '';
  if (!files.length) return;
  try {
    if (files.length > 20 || files.reduce((sum, f) => sum + f.size, 0) > 20 * 1024 * 1024)
      throw Error();
    const results = [];
    for (const f of files)
      results.push({
        ...parseReport(await f.text()),
        title: f.name.replace(/\.(jsonl|ndjson)$/i, ''),
      });
    if (new Set(results.map((r) => r.summary.runId)).size !== results.length) throw Error();
    if (epoch === id)
      show(
        results.sort((a, b) => Date.parse(b.summary.finishedAt) - Date.parse(a.summary.finishedAt)),
        'Local reports',
      );
  } catch {
    if (epoch === id)
      $('error').textContent =
        'Could not open the selection. Choose up to 20 distinct, complete Verify JSONL reports totaling 20 MiB or less.';
  }
};
show(examples(), 'Sample data');
/* billing starts */
let generation = 0;
$('billing').onclick = () => $('account').showModal();
$('account').onclose = () => {
  generation++;
  $('license').value = '';
  $('issued').value = '';
  $('issued').type = 'password';
  $('issue').hidden = true;
  $('reveal').textContent = 'Show key';
  $('checkout').removeAttribute('href');
  $('saved').checked = false;
  $('saved').onchange = null;
  $('checkout').hidden = true;
  $('prepare').disabled = false;
  $('status').textContent = '';
};
$('availability').textContent = 'Checkout temporarily unavailable.';
async function billing() {
  const o = await (await fetch('../offer.json', { cache: 'no-store' })).json();
  if (
    o.provider !== 'stripe' ||
    o.testMode !== false ||
    o.storeId !== 'stripe-live' ||
    !o.publicKey ||
    o.serviceOrigin !== 'https://pbqhfqnolomcdloreqjv.supabase.co/functions/v1/verify-live'
  )
    return;
  if (
    o.checkoutUrl !== 'https://buy.stripe.com/eVq14pfit0ME9nVcyw4gg00' ||
    o.portalUrl !== 'https://billing.stripe.com/p/login/eVq14pfit0ME9nVcyw4gg00'
  )
    return;
  $('portal').href = o.portalUrl;
  $('availability').textContent =
    '$29 USD per month. Renews automatically until canceled. Manage your subscription below to cancel at the end of the paid period.';
  $('manage').hidden = false;
  $('prepare').onclick = async () => {
    const attempt = ++generation;
    $('prepare').disabled = true;
    try {
      const response = await fetch(o.serviceOrigin + '/health', {
        cache: 'no-store',
        signal: AbortSignal.timeout(12000),
      });
      const h = await response.json();
      if (!response.ok || h.sandbox !== false || !h.ready || !h.webhook || !h.checkout)
        throw Error();
    } catch {
      if (generation !== attempt) return;
      $('status').textContent = 'Checkout is unavailable. Please try again later.';
      $('prepare').disabled = false;
      return;
    }
    if (generation !== attempt || !$('account').open) return;
    const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const key = 'svl_' + hex(crypto.getRandomValues(new Uint8Array(32)));
    const digest = hex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))),
    );
    if (generation !== attempt || !$('account').open) return;
    const url = new URL(o.checkoutUrl);
    url.searchParams.set('client_reference_id', 's392_' + digest);
    $('issued').value = key;
    $('saved').onchange = () => {
      $('checkout').hidden = !$('saved').checked;
      if ($('saved').checked) $('checkout').href = url.href;
      else $('checkout').removeAttribute('href');
    };
    $('issue').hidden = false;
  };
  $('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('issued').value);
      $('status').textContent = 'Key copied. Save it in your password manager.';
    } catch {
      $('status').textContent = 'Show and copy your key manually.';
    }
  };
  $('reveal').onclick = () => {
    const visible = $('issued').type === 'text';
    $('issued').type = visible ? 'password' : 'text';
    $('reveal').textContent = visible ? 'Show key' : 'Hide key';
  };
  $('check').onclick = async () => {
    const key = $('license').value.trim();
    $('license').value = '';
    $('check').disabled = true;
    try {
      if (!key) throw Error();
      const nonce = [...crypto.getRandomValues(new Uint8Array(24))]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      const r = await fetch(o.serviceOrigin + '/v1/entitlement', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ nonce, reportHash: null }),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) throw Error();
      const { payload, signature } = await r.json(),
        p = JSON.parse(payload);
      const bytes = (s) => Uint8Array.from(atob(s), (v) => v.charCodeAt(0));
      const pub = await crypto.subtle.importKey(
        'spki',
        bytes(o.publicKey.replace(/-----[^-]+-----|\s/g, '')),
        'Ed25519',
        false,
        ['verify'],
      );
      if (
        !(await crypto.subtle.verify(
          'Ed25519',
          pub,
          bytes(signature),
          new TextEncoder().encode(payload),
        )) ||
        p.nonce !== nonce ||
        p.expires <= Date.now() ||
        p.store !== o.storeId ||
        p.product !== o.productId ||
        p.variant !== o.variantId ||
        p.test !== o.testMode ||
        p.aud !== 'signal392-verify/pro-v1'
      )
        throw Error();
      $('status').textContent =
        (p.status === 'cancelled' ? 'Pro · Cancels on ' : 'Pro · Active through ') +
        new Date(p.through).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
    } catch {
      $('status').textContent =
        'Could not confirm Pro access. Check your key or open the billing portal.';
    } finally {
      $('check').disabled = false;
    }
  };
}
billing().catch(() => {});
