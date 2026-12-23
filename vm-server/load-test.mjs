// Simulated 500 players: bootstrap + heartbeat + stats, measure p50/p95/errors.
// Heartbeat is auth-gated: set JWT_SECRET (same value the server runs
// with) to mint a CF-shaped HS256 token per simulated player. Without
// it, heartbeat is skipped (bootstrap+stats only) rather than faked.
import crypto from 'node:crypto';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const N = +process.env.PLAYERS || 500;
const SECRET = process.env.JWT_SECRET || '';
const tokenFor = id => {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify({ sub: String(id), role: ['gameClient'],
    nbf: now - 10, exp: now + 3600 })).toString('base64url');
  return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`;
};
async function timed(fn, lat) { const t = performance.now(); const r = await fn(); lat.push(performance.now() - t); if (!r.ok) throw new Error(r.status); await r.text(); }
const lat = []; let errors = 0; const t0 = Date.now();
await Promise.all(Array.from({ length: N }, async (_, i) => {
  try {
    await timed(() => fetch(`${BASE}/api/bootstrap`), lat);
    if (SECRET) await timed(() => fetch(`${BASE}/player/heartbeat`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenFor(i + 1)}` },
      body: JSON.stringify({ room: 'RecCenter' }) }), lat);
    await timed(() => fetch(`${BASE}/fluxsocial/stats`), lat);
  } catch { errors++; }
}));
lat.sort((a, b) => a - b);
const p = q => lat[Math.min(lat.length - 1, Math.floor(lat.length * q))].toFixed(1);
console.log(JSON.stringify({ players: N, requests: lat.length, errors, heartbeat: !!SECRET, wall_s: ((Date.now() - t0) / 1000).toFixed(2), rps: Math.round(lat.length / ((Date.now() - t0) / 1000)), p50_ms: p(.5), p95_ms: p(.95), p99_ms: p(.99) }));
console.log(await (await fetch(`${BASE}/health`)).text());
