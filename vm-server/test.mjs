// Parity tests: spawns server.mjs on a temp DB, exercises every surface.
// Run: node --test test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const PORT = 18787, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-vm-test-'));
fs.writeFileSync(path.join(tmp, 'seed.json'), JSON.stringify({
  storeItems: [{ id: 'hat1', name: 'Test Hat', priceTokens: 100 }],
  announcements: [{ AnnouncementId: 1, Title: 'Welcome', Body: 'Flux Rec is out now' }],
  rooms: [{ name: 'RecCenter', description: 'lobby', creatorId: 0, visits: 10 }],
}));
let proc, token, accountId, roomId, threadId;
const call = async (p, opts = {}) => { const r = await fetch(BASE + p, opts);
  return { status: r.status, body: await r.json().catch(() => null) }; };
const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

before(async () => {
  proc = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT, DB_PATH: path.join(tmp, 't.db'), TRUST_PROXY: '1',
      PRESENCE_TTL_MS: '2000',
      SEED_PATH: path.join(tmp, 'seed.json'), ADMIN_TOKEN: 'test-admin' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('health/stats/bootstrap/presence', async () => {
  const h=(await call('/health')).body; assert.equal(h.ok, true); assert.equal(h.dbWritable, true); assert.ok(h.journalMode);
  const s = await call('/fluxsocial/stats'); assert.equal(typeof s.body.playersOnline, 'number');
  assert.equal(typeof s.body.accounts, 'number');
  const b = await call('/api/bootstrap?accountId=1');
  assert.equal(b.body.announcements[0].Title, 'Welcome');
  assert.equal(b.body.featuredRooms[0].Name, 'RecCenter');
  await call('/player/heartbeat', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: 42, room: 'RecCenter' }) });
  const pres = await call('/api/presence/online');
  assert.ok(pres.body.players.some(x => x.accountId === 42));
  // regression: relative DB_PATH with missing data/ dir must not crash
  const rel = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname],
    { cwd: tmp, env: { ...process.env, PORT: PORT + 1, DB_PATH: './data/flux-vm.db' },
      stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      try { ok = (await fetch(`http://127.0.0.1:${PORT + 1}/health`)).ok; } catch {}
      if (!ok) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ok, 'server starts with relative DB_PATH and no data/ dir');
    assert.ok(fs.existsSync(path.join(tmp, 'data', 'flux-vm.db')));
  } finally { rel.kill(); }
});

test('auth: signup validation, login, connect/token, me, bad password', async () => {
  const bad = await call('/fluxsocial/signup', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'x' }) });
  assert.equal(bad.status, 400);
  const su = await call('/fluxsocial/signup', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Tester1', displayName: 'Tester', email: 't@example.com', password: 'secret1' }) });
  assert.equal(su.body.success, true); token = su.body.token; accountId = su.body.account.accountId;
  const dup = await call('/fluxsocial/signup', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'tester1', displayName: 'T', email: 't2@example.com', password: 'secret1' }) });
  assert.equal(dup.status, 409);
  const li = await call('/fluxsocial/login', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Tester1', password: 'secret1' }) });
  assert.equal(li.body.success, true);
  const wrong = await call('/fluxsocial/login', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Tester1', password: 'nope-nope' }) });
  assert.equal(wrong.status, 401);
  const ct = await call('/connect/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=password&username=Tester1&password=secret1' });
  assert.equal(ct.body.token_type, 'Bearer'); assert.ok(ct.body.access_token);
  const me = await call('/fluxsocial/me', { headers: auth() });
  assert.equal(me.body.username, 'Tester1');
  assert.equal((await call('/fluxsocial/me')).status, 401);
  // regression: behind proxy, throttle keys on X-Forwarded-For, not one
  // shared bucket — 35 distinct client IPs all pass, same IP caps at 30/min
  const badSignup = ip => call('/fluxsocial/signup', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ username: 'x' }) });
  for (let i = 0; i < 35; i++) assert.equal((await badSignup(`203.0.113.${i}`)).status, 400);
  let last;
  for (let i = 0; i < 32; i++) last = await badSignup('198.51.100.9');
  assert.equal(last.status, 429);
});

test('rooms: create, list, get, mine, favorite', async () => {
  const cr = await call('/rooms', { method: 'POST', headers: auth(),
    body: JSON.stringify({ name: 'My Room', description: 'hi' }) });
  assert.equal(cr.body.success, true); roomId = cr.body.room.RoomId;
  const list = await call('/rooms'); assert.ok(list.body.rooms.some(r => r.RoomId === roomId));
  assert.equal((await call(`/rooms/${roomId}`)).body.Name, 'My Room');
  const mine = await call('/fluxsocial/rooms', { headers: auth() });
  assert.equal(mine.body.rooms.length, 1);
  const fav = await call(`/rooms/${roomId}/interactionby/me/favorite`, { method: 'POST', headers: auth(), body: '{}' });
  assert.equal(fav.body.favorited, true);
  assert.equal((await call('/rooms/favoritedby/me', { headers: auth() })).body.rooms.length, 1);
  const relist = await call('/rooms');
  assert.equal(relist.body.rooms.find(r => r.RoomId === roomId).Stats.FavoriteCount, 1);
  assert.equal((await call('/rooms', { method: 'POST', body: '{}' })).status, 401);
});

test('chat REST + WebSocket fan-out', async () => {
  const th = await call('/thread', { method: 'POST', headers: auth(),
    body: JSON.stringify({ name: 'party', memberAccountIds: [accountId] }) });
  threadId = th.body.thread.threadId; assert.ok(threadId);
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/chat/ws?token=${token}`);
  const got = new Promise((resolve, reject) => { const to = setTimeout(() => reject(new Error('ws timeout')), 5000);
    ws.onmessage = e => { const m = JSON.parse(e.data);
      if (m.type === 'message') { clearTimeout(to); resolve(m); } }; });
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ type: 'join', threadId }));
  await new Promise(r => setTimeout(r, 150));
  ws.send(JSON.stringify({ type: 'message', threadId, body: 'hello ws' }));
  const m = await got; assert.equal(m.message.body, 'hello ws');
  ws.close();
  const post = await call(`/thread/${threadId}/message`, { method: 'POST', headers: auth(),
    body: JSON.stringify({ body: 'hello rest' }) });
  assert.equal(post.body.success, true);
  const read = await call(`/thread/${threadId}`, { headers: auth() });
  assert.equal(read.body.messages.length, 2);
  const badWs = new WebSocket(`ws://127.0.0.1:${PORT}/chat/ws?token=wrong`);
  await new Promise(res => { badWs.onerror = res; badWs.onclose = res; setTimeout(res, 2000); });
});

test('store read + wishlist add/bulk/remove', async () => {
  const shop = await call('/fluxsocial/shop');
  assert.equal(shop.body.items[0].name, 'Test Hat');
  assert.equal((await call('/api/catalog/v1/all')).body.items.length, 1);
  const add = await call('/api/itemWishlists/v1/wishlist/add', { method: 'POST', headers: auth(),
    body: JSON.stringify({ AvatarItemId: 123 }) });
  assert.equal(add.body.wishlist.length, 1);
  const bulk = await call('/api/itemWishlists/v1/isonwishlist/bulk', { method: 'POST', headers: auth(),
    body: JSON.stringify({ items: [{ AvatarItemId: 123 }, { AvatarItemId: 999 }] }) });
  assert.deepEqual(bulk.body.map(x => x.isOnWishlist), [true, false]);
  assert.equal((await call('/api/itemWishlists/v1/wishlist/me', { headers: auth() })).body.length, 1);
  const rm = await call('/api/itemWishlists/v1/wishlist/remove', { method: 'POST', headers: auth(),
    body: JSON.stringify({ AvatarItemId: 123 }) });
  assert.equal(rm.body.wishlist.length, 0);
});

test('announcements: public DTO, admin create/list/delete, auth gate', async () => {
  const pub = await call('/api/announcement/v1/get');
  assert.equal(pub.body[0].Title, 'Welcome'); assert.equal(pub.body[0].AnnouncementType, 1);
  assert.equal((await call('/api/admin/v1/announcements/list')).status, 401);
  const admin = { authorization: 'Bearer test-admin', 'content-type': 'application/json' };
  const cr = await call('/api/admin/v1/announcements/create', { method: 'POST', headers: admin,
    body: JSON.stringify({ title: 'Update', body: 'New stuff' }) });
  assert.equal(cr.body.success, true);
  const list = await call('/api/admin/v1/announcements/list', { headers: admin });
  assert.equal(list.body.announcements.length, 2);
  const del = await call('/api/admin/v1/announcements/delete', { method: 'POST', headers: admin,
    body: JSON.stringify({ announcementId: cr.body.announcement.AnnouncementId }) });
  assert.equal(del.body.success, true);
});

test('long-poll wake + 404 shape', async () => {
  const poll = call(`/api/client-commands/poll?accountId=${accountId}`);
  await new Promise(r => setTimeout(r, 150));
  await call('/api/client-commands', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId, command: { type: 'ping' } }) });
  assert.equal((await poll).body.commands.length, 1);
  assert.equal((await call('/nope')).status, 404);
  // regression: presence evicts after TTL (test TTL 2s) instead of forever
  await call('/player/heartbeat', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: 999, room: 'RecCenter' }) });
  assert.ok((await call('/api/presence/online')).body.players.some(x => x.accountId === 999));
  await new Promise(r => setTimeout(r, 3200));
  assert.ok(!(await call('/api/presence/online')).body.players.some(x => x.accountId === 999));
  // regression: backup.sh is WAL-safe (VACUUM INTO), accounts survive
  const bakDir = path.join(tmp, 'bak');
  execFileSync('sh', [new URL('./backup.sh', import.meta.url).pathname],
    { env: { ...process.env, DB_PATH: path.join(tmp, 't.db'), BACKUP_DIR: bakDir } });
  const bak = fs.readdirSync(bakDir).filter(f => f.endsWith('.db'));
  assert.equal(bak.length, 1);
  const bdb = new DatabaseSync(path.join(bakDir, bak[0]), { readOnly: true });
  assert.equal(bdb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.ok(bdb.prepare('SELECT COUNT(*) n FROM accounts').get().n >= 1);
  bdb.close();
});
