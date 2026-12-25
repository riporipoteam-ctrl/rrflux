// Parity tests: spawns server.mjs on a temp DB, exercises every surface.
// Run: node --test test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto'; import http from 'node:http';

const PORT = 18787, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-vm-test-'));
fs.writeFileSync(path.join(tmp, 'seed.json'), JSON.stringify({
  storeItems: [{ id: 'hat1', name: 'Test Hat', priceTokens: 100, PurchasableItemId: 777, GiftDrop: { GiftDropId: 888 } }],
  videos: [{ id: 'dQw4w9WgXcQ', title: 'Seeded Watch Video', url: 'https://example.com/watch.mp4' }],
  photos: [{ imageName: 'sharecamera/seed.jpg', playerId: 0, accessibility: 1, description: 'seeded' }],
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
      SEED_PATH: path.join(tmp, 'seed.json'), ADMIN_TOKEN: 'test-admin',
      JWT_SECRET: 'test-jwt-secret', CF_ECON_BASE: '', IMG_BASE_URL: 'https://img.example.test' },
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
  assert.equal(b.body.accountId, 0); // bare ?accountId= reads nobody's bundle
  assert.equal(b.body.account, null);
  // heartbeat is auth-gated: unauth cannot fake presence for account 42
  assert.equal((await call('/player/heartbeat', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: 42, room: 'RecCenter' }) })).status, 401);
  const pres = await call('/api/presence/online');
  assert.ok(!pres.body.players.some(x => x.accountId === 42));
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

test('discovery: GET / nameserver doc, all labels same origin, WWW flux site', async () => {
  const r = await call('/');
  assert.equal(r.status, 200);
  const labels = ['Accounts','AI','API','Auth','BugReporting','Cards','CDN','Chat',
    'Clubs','CMS','Commerce','Data','DataCollection','Discovery','Econ','GameLogs',
    'Geo','Images','Leaderboard','Link','Lists','Matchmaking','Moderation',
    'Notifications','PlatformNotifications','PlayerSettings','RoomComments',
    'RoomieIntegrations','Rooms','Storage','Strings','StringsCDN','Studio',
    'Thorn','Videos','WWW'];
  assert.deepEqual(Object.keys(r.body).sort(), [...labels].sort());
  for (const label of labels) {
    if (label === 'WWW') assert.equal(r.body.WWW, 'https://flux.sitey.my');
    else assert.equal(r.body[label], BASE, label);
  }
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
  // Detail Roles parity with the Cloudflare rooms worker: an authed
  // requester the room does not name gets their own Role.None entry
  // (2026 client Single/First lookup), anon gets none, and the
  // ?id=/?name= detail forms behave the same as /rooms/:id.
  const anonDetail = await call(`/rooms/${roomId}`);
  assert.deepEqual(anonDetail.body.Roles, []);
  const authedDetail = await fetch(`${BASE}/rooms/${roomId}`, { headers: auth() });
  assert.equal(authedDetail.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await authedDetail.json()).Roles,
    [{ AccountId: accountId, Role: 0, LastChangedByAccountId: null, InvitedRole: 0 }]);
  for (const form of [`/rooms?id=${roomId}`, '/rooms?name=My%20Room']) {
    const d = await call(form, { headers: auth() });
    assert.equal(d.body.RoomId, roomId);
    assert.equal(d.body.Roles.filter(x => x.AccountId === accountId).length, 1);
  }
  assert.equal((await call('/rooms?id=999999', { headers: auth() })).status, 404);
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
  assert.equal((await call(`/api/client-commands/poll?accountId=${accountId}`)).status, 401);
  assert.equal((await call('/api/client-commands', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId, command: { type: 'evil' } }) })).status, 401);
  assert.equal((await call('/api/client-commands', { method: 'POST', headers: auth(),
    body: JSON.stringify({ accountId: accountId + 999, command: { type: 'evil' } }) })).status, 403);
  const poll = call('/api/client-commands/poll', { headers: auth() });
  await new Promise(r => setTimeout(r, 150));
  await call('/api/client-commands', { method: 'POST', headers: auth(),
    body: JSON.stringify({ accountId, command: { type: 'ping' } }) });
  assert.equal((await poll).body.commands.length, 1);
  assert.equal((await call('/nope')).status, 404);
  // regression: presence evicts after TTL (test TTL 2s) instead of forever
  assert.equal((await call('/player/heartbeat', { method: 'POST', headers: auth(),
    body: JSON.stringify({ accountId: 999, room: 'RecCenter' }) })).status, 403);
  const hb = await call('/player/heartbeat', { method: 'POST', headers: auth(),
    body: JSON.stringify({ room: 'RecCenter' }) });
  assert.equal(hb.body.ok, true); assert.equal(hb.body.playerId, accountId);
  assert.ok((await call('/api/presence/online')).body.players.some(x => x.accountId === accountId));
  await new Promise(r => setTimeout(r, 3200));
  assert.ok(!(await call('/api/presence/online')).body.players.some(x => x.accountId === accountId));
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

const cfJwt = (sub, { secret = 'test-jwt-secret', exp = Math.floor(Date.now() / 1000) + 3600, alg = 'HS256' } = {}) => {
  const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify({ iss: 'https://auth.recflare.net',
    aud: 'https://auth.recflare.net', sub: String(sub), role: ['gameClient'],
    'rn.ver': '2026test', nbf: Math.floor(Date.now() / 1000) - 10, exp })).toString('base64url');
  const sig = alg === 'none' ? '' : crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${sig}`;
};

test('CF JWT compat: connect/token mints HS256, CF tokens accepted, forgeries rejected', async () => {
  const ct = await call('/connect/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=password&username=Tester1&password=secret1&ver=2026test' });
  assert.equal(ct.body.access_token.split('.').length, 3);
  assert.equal(ct.body.expires_in, 86400);
  const meJwt = await call('/fluxsocial/me', { headers: { authorization: `Bearer ${ct.body.access_token}` } });
  assert.equal(meJwt.body.username, 'Tester1'); assert.equal(meJwt.body.via, 'cf-jwt');
  // A CF-issued token for an account with no VM-local row still authenticates.
  const cf = cfJwt(424242);
  const meCf = await call('/account/me', { headers: { authorization: `Bearer ${cf}` } });
  assert.equal(meCf.status, 200); assert.equal(meCf.body.accountId, 424242);
  assert.equal(meCf.body.via, 'cf-jwt');
  const hb = await call('/player/heartbeat', { method: 'POST',
    headers: { authorization: `Bearer ${cf}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(hb.body.playerId, 424242);
  for (const bad of [cfJwt(424242, { secret: 'wrong' }),
                     cfJwt(424242, { exp: Math.floor(Date.now() / 1000) - 10 }),
                     cfJwt(424242, { alg: 'none' }), cfJwt('42junk')])
    assert.equal((await call('/fluxsocial/me',
      { headers: { authorization: `Bearer ${bad}` } })).status, 401);
});

test('photos: metadata CRUD, visibility, cheer, social feed (bytes stay CF)', async () => {
  assert.equal((await call('/api/images/v4/uploadsaved', { method: 'POST', headers: auth(),
    body: JSON.stringify({}) })).status, 400);
  const mp = await fetch(BASE + '/api/images/v4/uploadsaved', { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: new FormData() });
  assert.equal(mp.status, 415); // byte upload fails closed to CF/R2
  const up = await call('/api/images/v4/uploadsaved', { method: 'POST', headers: auth(),
    body: JSON.stringify({ ImageName: 'sharecamera/2026-12-23/test.jpg',
      imgMeta: { savedImageType: 1, roomId: roomId, accessibility: 0, description: 'hi' } }) });
  assert.equal(up.status, 200); assert.equal(up.body.PlayerId, accountId);
  assert.equal(up.body.Accessibility, 0);
  const photoId = up.body.SavedImageId; assert.ok(photoId > 0);
  // private: invisible to anon lists/metadata, visible to owner social list
  assert.equal((await call(`/api/images/v6/${photoId}`)).status, 404);
  assert.equal((await call(`/api/images/v6/${photoId}`, { headers: auth() })).body.SavedImageId, photoId);
  assert.ok(!(await call(`/api/images/v5/player/${accountId}`)).body.some(x => x.SavedImageId === photoId));
  assert.ok((await call(`/api/social/v1/photos/player/${accountId}`, { headers: auth() }))
    .body.photos.some(x => x.id === photoId && x.visibility === 'private' &&
      x.url === 'https://img.example.test/sharecamera/2026-12-23/test.jpg'));
  assert.ok(!(await call(`/api/social/v1/photos/player/${accountId}`)).body.photos.some(x => x.id === photoId));
  // publish public via social endpoint, then anon surfaces see it
  const pub = await call('/api/social/v1/photos/publish', { method: 'POST', headers: auth(),
    body: JSON.stringify({ imageName: 'sharecamera/2026-12-23/test.jpg', visibility: 'public' }) });
  assert.equal(pub.body.visibility, 'public'); assert.equal(pub.body.roomId, roomId);
  assert.ok((await call(`/api/images/v5/player/${accountId}`)).body.some(x => x.SavedImageId === photoId));
  assert.ok((await call(`/api/images/v4/room/${roomId}`)).body.some(x => x.Id === photoId));
  assert.ok((await call('/api/social/v1/photos/feed')).body.photos.some(x => x.id === photoId));
  assert.ok((await call('/api/images/v1/slideshow')).body.Images.some(x => x.SavedImageId === photoId));
  assert.equal((await call(`/api/images/v5/bulk?ids=${photoId}&ids=999999`)).body.length, 1);
  assert.equal((await call('/api/images/v6?name=' + encodeURIComponent('sharecamera/2026-12-23/test.jpg')))
    .body.SavedImageId, photoId);
  // cheer + bulk lookup (POST form like the client)
  await call('/api/images/v1/cheer', { method: 'POST', headers: auth(),
    body: JSON.stringify({ SavedImageId: photoId, Cheer: true }) });
  const cheered = await call('/api/images/v5/cheered/bulk', { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: `id=${photoId}&id=999999` });
  assert.deepEqual(cheered.body, [{ SavedImageId: photoId, IsCheered: true },
    { SavedImageId: 999999, IsCheered: false }]);
  // visibility flip via modifyaccessibility + PATCH; non-owner refused
  const mod = await call('/api/images/v1/modifyaccessibility', { method: 'POST', headers: auth(),
    body: JSON.stringify({ SavedImageId: photoId, Accessibility: 2 }) });
  assert.equal(mod.body.Accessibility, 2);
  assert.equal((await call(`/api/images/v6/${photoId}`)).status, 404); // friends != public
  const other = await call('/fluxsocial/signup', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Tester2', displayName: 'Two', email: 't2@example.com', password: 'secret2' }) });
  const otherAuth = { authorization: `Bearer ${other.body.token}`, 'content-type': 'application/json' };
  assert.equal((await call(`/api/social/v1/photos/${photoId}`, { method: 'PATCH', headers: otherAuth,
    body: JSON.stringify({ visibility: 'public' }) })).status, 403);
  const patch = await call(`/api/social/v1/photos/${photoId}`, { method: 'PATCH', headers: auth(),
    body: JSON.stringify({ visibility: 'private' }) });
  assert.equal(patch.body.visibility, 'private');
  // photo-tagging setting round-trip (bare int)
  assert.equal((await call('/api/players/v1/playerPhotoTaggingSetting', { headers: auth() })).body, 0);
  assert.equal((await call('/api/players/v1/playerPhotoTaggingSetting', { method: 'PUT', headers: auth(),
    body: JSON.stringify({ Setting: 3 }) })).body, 3);
  // img byte route redirects to CF, never serves bytes
  const redir = await fetch(BASE + '/img/sharecamera/2026-12-23/test.jpg', { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), 'https://img.example.test/sharecamera/2026-12-23/test.jpg');
  // delete metadata (owner only)
  assert.equal((await call('/api/images/v1/deletesaved', { method: 'DELETE', headers: otherAuth,
    body: JSON.stringify({ ImageName: 'sharecamera/2026-12-23/test.jpg' }) })).status, 403);
  const del = await call('/api/images/v1/deletesaved', { method: 'DELETE', headers: auth(),
    body: JSON.stringify({ ImageName: 'sharecamera/2026-12-23/test.jpg' }) });
  assert.equal(del.body.success, true); assert.equal(del.body.bytesDeleted, false);
  assert.equal((await call(`/api/images/v6/${photoId}`, { headers: auth() })).status, 404);
});

test('watch/videos catalog read + lookup + stream redirect', async () => {
  const cat = await call('/api/videos');
  assert.ok(cat.body.videos.some(v => v.id === 'dQw4w9WgXcQ' && v.title === 'Seeded Watch Video'));
  assert.ok(cat.body.videos.some(v => v.id === 'big-buck-bunny'));
  const look = await call('/api/videos/lookup?url=' +
    encodeURIComponent('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert.equal(look.body.video.url, 'https://example.com/watch.mp4');
  assert.equal((await call('/api/videos/lookup?url=nope')).body.video, null);
  assert.equal((await call('/api/videos/dQw4w9WgXcQ')).body.title, 'Seeded Watch Video');
  assert.equal((await call('/api/videos/unknown-id')).status, 404);
  const stream = await fetch(BASE + '/api/videos/dQw4w9WgXcQ/stream', { redirect: 'manual' });
  assert.equal(stream.status, 302);
  assert.equal(stream.headers.get('location'), 'https://example.com/watch.mp4');
});

test('matchmaking: room join stub shapes, private, instance, player, dorm, none', async () => {
  assert.equal((await call(`/matchmake/room/${roomId}`, { method: 'POST', body: '{}' })).status, 401);
  const join = await call(`/matchmake/room/${roomId}`, { method: 'POST', headers: auth(),
    body: JSON.stringify({ JoinMode: 0, CorrelationId: 'corr-123' }) });
  assert.equal(join.body.errorCode, 0); assert.equal(join.body.result, 0);
  assert.equal(join.body.correlationId, 'corr-123');
  const inst = join.body.roomInstance;
  assert.ok(inst.roomInstanceId > 1_000_000); assert.equal(inst.roomId, roomId);
  assert.equal(inst.name, '^My Room'); assert.ok(inst.photonRoomId);
  // second player reuses the public instance; v2 envelope is PascalCase
  const su2 = await call('/fluxsocial/login', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Tester2', password: 'secret2' }) });
  const auth2 = { authorization: `Bearer ${su2.body.token}`, 'content-type': 'application/json' };
  const join2 = await call(`/matchmake/v2/room/${roomId}`, { method: 'POST', headers: auth2,
    body: JSON.stringify({ JoinMode: 0, CorrelationId: 'corr-456' }) });
  assert.equal(join2.body.ErrorCode, 0); assert.equal(join2.body.CorrelationId, 'corr-456');
  assert.equal(join2.body.RoomInstance.RoomInstanceId, inst.roomInstanceId);
  assert.equal(join2.body.RoomInstance.MatchmakingPolicy, 0);
  // private join creates a separate instance others cannot enter by id
  const priv = await call(`/matchmake/room/${roomId}`, { method: 'POST', headers: auth(),
    body: JSON.stringify({ JoinMode: 2 }) });
  assert.notEqual(priv.body.roomInstance.roomInstanceId, inst.roomInstanceId);
  assert.equal(priv.body.roomInstance.isPrivate, true);
  const blocked = await call(`/matchmake/instance/${priv.body.roomInstance.roomInstanceId}`,
    { method: 'POST', headers: auth2, body: '{}' });
  assert.equal(blocked.body.errorCode, 26); assert.equal(blocked.body.roomInstance, null);
  // unknown room -> NoSuchRoom envelope, still HTTP 200 like CF
  const noRoom = await call('/matchmake/room/999999', { method: 'POST', headers: auth(), body: '{}' });
  assert.equal(noRoom.status, 200); assert.equal(noRoom.body.errorCode, 20);
  // join by player, dorm, none, owner instance list, connection-info, relay fail-closed
  const byPlayer = await call(`/matchmake/player/${accountId}`, { method: 'POST', headers: auth2, body: '{}' });
  assert.equal(byPlayer.body.errorCode, 26); // owner is in a private instance now
  const dorm = await call('/matchmake/dorm', { method: 'POST', headers: auth(), body: '{}' });
  assert.equal(dorm.body.errorCode, 0); assert.equal(dorm.body.roomInstance.roomInstanceType, 2);
  assert.equal(dorm.body.roomInstance.isPrivate, true);
  const none = await call('/matchmake/none', { method: 'POST', headers: auth(), body: '{}' });
  assert.equal(none.body.roomInstance.roomInstanceId, dorm.body.roomInstance.roomInstanceId);
  const list = await call(`/room/${roomId}/instances`, { headers: auth() });
  assert.ok(list.body.length >= 2);
  assert.equal((await call(`/room/${roomId}/instances`, { headers: auth2 })).status, 403);
  const ci = await call('/player/connection-info', { headers: auth() });
  assert.equal(ci.body.success, true); assert.equal(ci.body.error, null);
  assert.equal(ci.body.value.photonAuthToken.split('.').length, 3); // minted HS256
  assert.ok(ci.body.value.photonRealtimeAppId); assert.ok(ci.body.value.photonVoiceAppId);
  assert.equal(ci.body.value.photonRoomId, dorm.body.roomInstance.photonRoomId);
  assert.equal(ci.body.value.voiceConnectionInfo, ''); // no relay registered/fresh
  assert.equal(ci.body.value.experiments.shouldUseGameServerNetworking, false);
  const relay = await call('/relay/tachyon');
  assert.equal(relay.status, 200); assert.equal(relay.body.live, false);
  assert.equal(relay.body.hostPort, ''); // never a stale address
});

test('store: catalog reads local, balance/purchase fail closed to CF (no dual-spend)', async () => {
  const sf = await call('/api/storefronts/v3/3');
  assert.equal(sf.body.StoreItems[0].PurchasableItemId, 777);
  assert.equal((await call('/api/storefronts/v3/giftdropstore/3')).body.StoreItems.length, 1);
  const resolved = await call('/api/storefronts/v1/purchasableitems', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ PurchasableItemIds: [777, 424242] }) });
  assert.equal(resolved.body.length, 2);
  assert.equal(resolved.body[0].id, 'hat1');
  assert.equal(resolved.body[1].PurchasableItemId, 424242); // order-preserving fallback
  assert.equal((await call('/api/storefronts/v4/balance/2')).status, 401);
  const bal = await call('/api/storefronts/v4/balance/2', { headers: auth() });
  assert.equal(bal.status, 503); assert.equal(bal.body.error, 'econ_authority_cf');
  const buy = await call('/api/storefronts/v2/buyItem', { method: 'POST', headers: auth(),
    body: JSON.stringify({ PurchasableItemId: 777 }) });
  assert.equal(buy.status, 503); assert.equal(buy.body.error, 'econ_authority_cf');
  assert.equal((await call('/api/items/bulkpurchase', { method: 'POST', headers: auth(),
    body: '{}' })).status, 503);
  // With CF_ECON_BASE set, balance/purchase forward to CF verbatim (one spend, on CF).
  const seen = [];
  const stub = http.createServer((req, res) => { let d = '';
    req.on('data', c => d += c); req.on('end', () => { seen.push([req.method, req.url, d]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url.includes('/balance/')
        ? JSON.stringify([{ CurrencyType: 2, Platform: 0, Balance: 1234 }])
        : JSON.stringify({ success: true, via: 'cf-stub' })); }); });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const proc2 = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: PORT + 3, DB_PATH: path.join(tmp, 't2.db'),
      JWT_SECRET: 'test-jwt-secret', CF_ECON_BASE: `http://127.0.0.1:${stub.address().port}` },
    stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    for (let i = 0; i < 50; i++) { try {
      if ((await fetch(`http://127.0.0.1:${PORT + 3}/health`)).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100)); }
    const cfAuth = { authorization: `Bearer ${cfJwt(accountId)}`, 'content-type': 'application/json' };
    const bal2 = await fetch(`http://127.0.0.1:${PORT + 3}/api/storefronts/v4/balance/2`,
      { headers: cfAuth }).then(r => r.json());
    assert.deepEqual(bal2, [{ CurrencyType: 2, Platform: 0, Balance: 1234 }]);
    const buy2 = await fetch(`http://127.0.0.1:${PORT + 3}/api/storefronts/v2/buyItem`,
      { method: 'POST', headers: cfAuth, body: JSON.stringify({ PurchasableItemId: 777 }) })
      .then(r => r.json());
    assert.equal(buy2.via, 'cf-stub');
    assert.equal(seen.length, 2);
  } finally { proc2.kill(); stub.close(); }
});

test('v87 match failover: relay registry, scene, shard, invite, logout', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const dbPath = path.join(tmp, 'match.db');
  const proc3 = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: PORT + 5, DB_PATH: dbPath, JWT_SECRET: 'test-jwt-secret',
      TACHYON_RELAY_PUBKEY: rawPub, TACHYON_RELAY_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  const B = `http://127.0.0.1:${PORT + 5}`;
  const c3 = async (p, opts = {}) => { const r = await fetch(B + p, opts);
    return { status: r.status, body: await r.json().catch(() => null) }; };
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100)); }
    const su = await c3('/fluxsocial/signup', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Match1', displayName: 'M', email: 'm@example.com', password: 'secret1' }) });
    const a1 = { authorization: `Bearer ${su.body.token}`, 'content-type': 'application/json' };
    const room = await c3('/rooms', { method: 'POST', headers: a1,
      body: JSON.stringify({ name: 'SceneRoom', description: '' }) });
    const rid = room.body.room.RoomId;
    // Seeded CF room_blob carries the scene matchmaking must hand out.
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS room_blob(room_id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO room_blob VALUES(?,?)').run(rid, JSON.stringify({
      RoomId: rid, SubRooms: [{ SubRoomId: 1, UnitySceneId: 'scene-abc', MaxPlayers: 8,
        CurrentSave: { DataBlob: 'blob-xyz' } }] }));
    db.close();
    // Relay registration: unsigned refused, Ed25519-signed accepted, replay refused.
    const payload = JSON.stringify({ hostPort: '203.0.113.7:7777', publicHost: 'x', verified: 'udp-ok' });
    assert.equal((await c3('/relay/tachyon', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: payload })).status, 401);
    const sign = (method, body, ts) => crypto.sign(null,
      Buffer.from(`${method}\n/relay/tachyon\n${ts}\n${body}`), privateKey).toString('base64');
    const ts = Math.floor(Date.now() / 1000);
    const reg = await c3('/relay/tachyon', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-timestamp': String(ts),
        'x-relay-signature': sign('POST', payload, ts) }, body: payload });
    assert.equal(reg.status, 200); assert.equal(reg.body.hostPort, '203.0.113.7:7777');
    const replay = await c3('/relay/tachyon', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-timestamp': String(ts - 10),
        'x-relay-signature': sign('POST', payload, ts - 10) }, body: payload });
    assert.equal(replay.status, 409);
    assert.equal((await c3('/relay/tachyon')).body.live, true);
    // Join: scene/capacity from room_blob, UUID photonRoomId, relay in conn-info.
    const join = await c3(`/matchmake/room/${rid}`, { method: 'POST', headers: a1, body: '{}' });
    assert.equal(join.body.errorCode, 0);
    assert.equal(join.body.roomInstance.location, 'scene-abc');
    assert.equal(join.body.roomInstance.dataBlob, 'blob-xyz');
    assert.equal(join.body.roomInstance.maxCapacity, 8);
    assert.match(join.body.roomInstance.photonRoomId, /^[0-9a-f-]{36}$/);
    const ci = await c3('/player/connection-info', { headers: a1 });
    assert.equal(ci.body.value.voiceConnectionInfo, '203.0.113.7:7777');
    assert.equal(ci.body.value.voiceServerId, 'tachyon-1');
    assert.equal(ci.body.value.photonRoomId, join.body.roomInstance.photonRoomId);
    const me = su.body.account.accountId;
    assert.equal((await c3(`/tachyon?id=${me}`)).body, join.body.roomInstance.roomInstanceId);
    assert.deepEqual((await c3(`/tachyon/shard?id=${me}`)).body,
      { shard: `i${join.body.roomInstance.roomInstanceId}`,
        roomInstanceId: join.body.roomInstance.roomInstanceId });
    // Re-matchmake never returns the current instance (client would hang).
    const rejoin = await c3(`/matchmake/room/${rid}`, { method: 'POST', headers: a1, body: '{}' });
    assert.notEqual(rejoin.body.roomInstance.roomInstanceId, join.body.roomInstance.roomInstanceId);
    // Invite create + join by invite; club/event CF-shaped refusal.
    const su2 = await c3('/fluxsocial/signup', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Match2', displayName: 'M2', email: 'm2@example.com', password: 'secret2' }) });
    const a2 = { authorization: `Bearer ${su2.body.token}`, 'content-type': 'application/json' };
    const inv = await c3('/invite', { method: 'POST', headers: a1,
      body: JSON.stringify({ playerId: su2.body.account.accountId }) });
    assert.ok(inv.body.RoomInviteId > 0); assert.equal(inv.body.RoomId, rid);
    const byInv = await c3(`/matchmake/invite/${inv.body.RoomInviteId}`,
      { method: 'POST', headers: a2, body: '{}' });
    assert.equal(byInv.body.ErrorCode, 0);
    assert.equal(byInv.body.RoomInstance.RoomInstanceId, rejoin.body.roomInstance.roomInstanceId);
    assert.equal((await c3('/matchmake/club/5', { method: 'POST', headers: a1, body: '{}' })).body.errorCode, 20);
    // Presence lifecycle: login ack, logout clears instance + presence.
    assert.equal((await fetch(B + '/player/login', { method: 'POST', headers: a1, body: '{}' })).status, 200);
    assert.equal((await fetch(B + '/player/logout', { method: 'POST', headers: a1, body: '{}' })).status, 200);
    assert.equal((await c3(`/tachyon?id=${me}`)).body, 0);
    assert.equal((await c3('/player/qos')).body.length, 6);
  } finally { proc3.kill(); }
});
