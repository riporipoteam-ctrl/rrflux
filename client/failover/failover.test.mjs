import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FailoverClient,
  isPathAllowed,
  normalizeBase,
  resolveConfig,
} from './failover.mjs';

const PRIMARY = 'https://flux-vm.example.madebycmo.com';
const FALLBACK = 'https://www.ripo-ripoteam.workers.dev';

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    return handler(url, init);
  };
  impl.calls = calls;
  return impl;
}
const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const healthyPrimary = (url) =>
  url.startsWith(PRIMARY) ? json(200, { ok: true }) : json(200, { from: 'cf' });

test('normalizeBase: https origin only, localhost http allowed', () => {
  assert.equal(normalizeBase('https://a.madebycmo.com/'), 'https://a.madebycmo.com');
  assert.equal(normalizeBase('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeBase('http://a.madebycmo.com'), null);
  assert.equal(normalizeBase('https://user:pass@a.madebycmo.com'), null);
  assert.equal(normalizeBase('https://a.madebycmo.com/api'), null);
  assert.equal(normalizeBase('https://a.madebycmo.com/?x=1'), null);
  assert.equal(normalizeBase(''), null);
  assert.equal(normalizeBase(undefined), null);
  assert.equal(normalizeBase('not a url'), null);
});

test('resolveConfig: unset/invalid primary is Cloudflare-only, never guessed', () => {
  assert.equal(resolveConfig({}).primaryBase, null);
  assert.equal(resolveConfig({ env: { FLUXREC_CMO_API_BASE: 'http://evil.example' } }).primaryBase, null);
  assert.equal(
    resolveConfig({ env: { FLUXREC_CMO_API_BASE: PRIMARY } }).primaryBase,
    PRIMARY,
  );
  // Primary == fallback is not a failover target.
  assert.equal(resolveConfig({ primary: FALLBACK, fallback: FALLBACK }).primaryBase, null);
});

test('no primary: straight to Cloudflare, no health probe', async () => {
  const fetchImpl = fakeFetch(() => json(200, { players: 3 }));
  const c = new FailoverClient({ fetchImpl });
  const res = await c.request('/fluxsocial/stats');
  assert.equal(res.status, 200);
  assert.equal(c.lastSource, 'fallback');
  assert.deepEqual(fetchImpl.calls.map((x) => x.url), [`${FALLBACK}/fluxsocial/stats`]);
});

test('healthy primary serves the request', async () => {
  const fetchImpl = fakeFetch((url) =>
    url.endsWith('/health') ? json(200, { ok: true, dbWritable: true }) : json(200, { playersOnline: 7 }),
  );
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl });
  const res = await c.request('/fluxsocial/stats');
  assert.deepEqual(await res.json(), { playersOnline: 7 });
  assert.equal(c.lastSource, 'primary');
  assert.deepEqual(fetchImpl.calls.map((x) => x.url), [
    `${PRIMARY}/health`,
    `${PRIMARY}/fluxsocial/stats`,
  ]);
});

test('health 503 or ok:false falls back silently to Cloudflare', async () => {
  for (const health of [json(503, { ok: false }), json(200, { ok: false, dbWritable: false })]) {
    const fetchImpl = fakeFetch((url) => (url.endsWith('/health') ? health.clone() : json(200, { from: 'cf' })));
    const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl });
    const res = await c.request('/fluxsocial/stats');
    assert.deepEqual(await res.json(), { from: 'cf' });
    assert.equal(c.lastSource, 'fallback');
  }
});

test('primary 5xx on GET retries once on Cloudflare, then cools down', async () => {
  let t = 0;
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/health')) return json(200, { ok: true });
    if (url.startsWith(PRIMARY)) return json(502, { error: 'bad gateway' });
    return json(200, { from: 'cf' });
  });
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl, now: () => t });
  assert.deepEqual(await (await c.request('/fluxsocial/stats')).json(), { from: 'cf' });
  const callsAfterFirst = fetchImpl.calls.length;
  // Within cooldown: no new probe, straight to Cloudflare.
  t += 1000;
  await c.request('/fluxsocial/stats');
  assert.deepEqual(
    fetchImpl.calls.slice(callsAfterFirst).map((x) => x.url),
    [`${FALLBACK}/fluxsocial/stats`],
  );
});

test('primary network error on GET falls back; 4xx does not', async () => {
  const down = fakeFetch((url) => {
    if (url.endsWith('/health')) return json(200, { ok: true });
    if (url.startsWith(PRIMARY)) throw new TypeError('fetch failed');
    return json(200, { from: 'cf' });
  });
  const c1 = new FailoverClient({ primaryBase: PRIMARY, fetchImpl: down });
  assert.deepEqual(await (await c1.request('/api/bootstrap')).json(), { from: 'cf' });

  const notFound = fakeFetch((url) =>
    url.endsWith('/health') ? json(200, { ok: true }) : json(404, { error: 'nope' }),
  );
  const c2 = new FailoverClient({ primaryBase: PRIMARY, fetchImpl: notFound });
  const res = await c2.request('/rooms');
  assert.equal(res.status, 404);
  assert.equal(c2.lastSource, 'primary');
  assert.equal(notFound.calls.some((x) => x.url.startsWith(FALLBACK)), false);
});

test('non-idempotent write is never replayed on the fallback', async () => {
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/health')) return json(200, { ok: true });
    if (url.startsWith(PRIMARY)) return json(500, { error: 'boom' });
    return json(200, { from: 'cf' });
  });
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl });
  const res = await c.request('/rooms', { method: 'POST', body: '{}' });
  assert.equal(res.status, 500);
  assert.equal(fetchImpl.calls.some((x) => x.url.startsWith(FALLBACK)), false);
});

test('explicitly idempotent POST (heartbeat) may fall back', async () => {
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/health')) return json(200, { ok: true });
    if (url.startsWith(PRIMARY)) throw new TypeError('fetch failed');
    return json(200, { from: 'cf' });
  });
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl });
  const res = await c.request('/player/heartbeat', {
    method: 'POST',
    body: '{}',
    idempotent: true,
  });
  assert.deepEqual(await res.json(), { from: 'cf' });
});

test('auth/purchase/discovery paths are refused, absolute paths refused', async () => {
  assert.equal(isPathAllowed('/fluxsocial/stats'), true);
  assert.equal(isPathAllowed('/fluxsocial/login'), false);
  assert.equal(isPathAllowed('/connect/token'), false);
  assert.equal(isPathAllowed('/api/storefronts/v4/buy'), false);
  assert.equal(isPathAllowed('//evil.example/rooms'), false);
  assert.equal(isPathAllowed('https://evil.example/rooms'), false);
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl: fakeFetch(healthyPrimary) });
  await assert.rejects(() => c.request('/fluxsocial/signup', { method: 'POST' }), /not allowlisted/);
});

test('health result is cached and concurrent probes deduped', async () => {
  const fetchImpl = fakeFetch((url) =>
    url.endsWith('/health') ? json(200, { ok: true }) : json(200, {}),
  );
  const c = new FailoverClient({ primaryBase: PRIMARY, fetchImpl });
  await Promise.all([c.request('/rooms'), c.request('/rooms'), c.request('/rooms')]);
  assert.equal(fetchImpl.calls.filter((x) => x.url.endsWith('/health')).length, 1);
});
