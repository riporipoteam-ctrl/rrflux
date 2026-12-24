// Flux social CMO read tests: spawns server.mjs on a DB seeded with
// the sync.mjs table shapes (account_blob, image, flux_social_links,
// flux_social_privacy, flux_photo_visibility), plus a fresh-DB server
// (seeded tables absent) and relay/replication stale-fix units.
// Run: node --test social.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import { createRelay, isQuotaError, relayBackoffMs, QUOTA_BACKOFF_MS }
  from './replication-relay.mjs';
import { createReplication } from './replication.mjs';

const PORT = 18793, BASE = `http://127.0.0.1:${PORT}`;
const FRESH_PORT = 18794, FRESH = `http://127.0.0.1:${FRESH_PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-social-test-'));
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const nowSec = Math.floor(Date.now() / 1000);
const ALICE_WEB = 'alice-website-session-token';
const CAROL_WEB = 'carol-website-session-token';
const DAVE_WEB = 'dave-expired-website-token';
const ALICE_VM = 'alice-vm-session-token';
const SENSITIVE = ['SENSITIVE_HASH_VALUE', 'SENSITIVE_PLATFORM_ID',
  'SENSITIVE_DEVICE_ID', 'SENSITIVE_LAST_IP', 'SENSITIVE_SIGNUP_IP',
  'passwordHash', 'platformId', 'deviceId', 'lastLoginIp', 'signupIp'];

function seedDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
  CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT NOT NULL, email TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '',
    creator_id INTEGER NOT NULL, accessibility INTEGER DEFAULT 1, visits INTEGER DEFAULT 0,
    image_name TEXT DEFAULT '', created_at INTEGER NOT NULL);
  CREATE TABLE account_blob(account_id INTEGER PRIMARY KEY, data TEXT NOT NULL, avatar TEXT);
  CREATE TABLE flux_social_links(account_id INTEGER PRIMARY KEY, session_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE flux_social_privacy(account_id INTEGER PRIMARY KEY, show_profile INTEGER NOT NULL DEFAULT 1,
    show_rooms INTEGER NOT NULL DEFAULT 1, show_photos INTEGER NOT NULL DEFAULT 1,
    show_inventions INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE flux_photo_visibility(image_id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private', updated_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE image(id INTEGER PRIMARY KEY, image_name TEXT DEFAULT '',
    player_id INTEGER, room_id INTEGER, data TEXT NOT NULL);`);
  const acct = db.prepare('INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at) VALUES(?,?,?,?,?,?)');
  acct.run(101, 'Alice', 'Alice A', 'alice@example.com', 'x', 1700000000000);
  acct.run(102, 'HiddenBob', 'Bob H', 'bob@example.com', 'x', 1700000000000);
  acct.run(103, 'Carol', 'Carol C', 'carol@example.com', 'x', 1700000000000);
  acct.run(104, 'Dave', 'Dave D', 'dave@example.com', 'x', 1700000000000);
  const blob = db.prepare('INSERT INTO account_blob(account_id,data,avatar) VALUES(?,?,NULL)');
  blob.run(101, JSON.stringify({
    accountId: 101, username: 'Alice', displayName: 'Alice A',
    profileImage: 'alice-profile.png', bannerImage: 'alice-banner.png',
    displayEmoji: 'star', personalPronouns: 'she/her',
    createdAt: '2023-11-14T00:00:00.000Z', isDeveloper: true,
    isModerator: false, isVolunteerModerator: true, hasPlus: true,
    isJunior: false, level: 7, xp: 1234,
    setup: { credentials: true, birthday: true, avatar: true, orientationSeeded: false },
    passwordHash: 'SENSITIVE_HASH_VALUE', platformId: 'SENSITIVE_PLATFORM_ID',
    deviceId: 'SENSITIVE_DEVICE_ID', lastLoginIp: 'SENSITIVE_LAST_IP',
    signupIp: 'SENSITIVE_SIGNUP_IP', email: 'alice@example.com',
  }));
  blob.run(102, JSON.stringify({ accountId: 102, username: 'HiddenBob',
    displayName: 'Bob H', profileImage: 'bob.png' }));
  blob.run(103, JSON.stringify({ accountId: 103, username: 'Carol',
    displayName: 'Carol C', profileImage: 'carol.png' }));
  const link = db.prepare('INSERT INTO flux_social_links VALUES(?,?,?,?,?)');
  link.run(101, sha256(ALICE_WEB), nowSec - 100, nowSec - 100, nowSec + 86400);
  link.run(103, sha256(CAROL_WEB), nowSec - 100, nowSec - 100, nowSec + 86400);
  link.run(104, sha256(DAVE_WEB), nowSec - 90000, nowSec - 90000, nowSec - 10); // expired
  db.prepare('INSERT INTO sessions VALUES(?,?,?)')
    .run(sha256(ALICE_VM), 101, Date.now() + 86400_000);
  const priv = db.prepare('INSERT INTO flux_social_privacy VALUES(?,?,?,?,?,0)');
  priv.run(102, 0, 1, 1, 1); // profile hidden
  priv.run(103, 1, 0, 0, 1); // rooms + photos hidden
  // 101 has no privacy row: all visible (CF default)
  const room = db.prepare('INSERT INTO rooms(id,name,description,creator_id,accessibility,visits,image_name,created_at) VALUES(?,?,?,?,?,?,?,?)');
  room.run(201, 'AlicePublic', 'pub', 101, 1, 50, 'room201.png', 1700000000000);
  room.run(202, 'AlicePrivate', 'priv', 101, 0, 99, '', 1700000000000);
  room.run(203, 'AliceUnlisted', 'unl', 101, 2, 10, '', 1700000000000);
  room.run(204, 'CarolPublic', 'hidden by privacy', 103, 1, 80, '', 1700000000000);
  room.run(205, 'BobPublic', 'bob room', 102, 1, 10, '', 1700000000000);
  const img = db.prepare('INSERT INTO image(id,image_name,player_id,room_id,data) VALUES(?,?,?,?,?)');
  const imgData = (id, name, playerId, roomId) => JSON.stringify({
    Id: id, ImageName: name, PlayerId: playerId, RoomId: roomId,
    CreatedAt: '2024-01-02T03:04:05.000Z', Accessibility: 0 });
  img.run(301, 'sharecamera/alice-public.jpg', 101, 201, imgData(301, 'sharecamera/alice-public.jpg', 101, 201));
  img.run(302, 'sharecamera/alice-default-private.jpg', 101, 201, imgData(302, 'sharecamera/alice-default-private.jpg', 101, 201));
  img.run(303, 'sharecamera/alice-explicit-private.jpg', 101, null, imgData(303, 'sharecamera/alice-explicit-private.jpg', 101, null));
  img.run(304, 'sharecamera/carol-public.jpg', 103, 204, imgData(304, 'sharecamera/carol-public.jpg', 103, 204));
  img.run(305, 'sharecamera/bob-public.jpg', 102, 205, imgData(305, 'sharecamera/bob-public.jpg', 102, 205));
  const vis = db.prepare('INSERT INTO flux_photo_visibility VALUES(?,?,?,0)');
  vis.run(301, 101, 'public');
  vis.run(303, 101, 'private');
  vis.run(304, 103, 'public');
  vis.run(305, 102, 'public');
  // 302: no visibility row = private
  db.close();
}

let proc, freshProc;
const call = async (p, opts = {}, base = BASE) => {
  const r = await fetch(base + p, opts);
  return { status: r.status, headers: r.headers,
    body: await r.json().catch(() => null) };
};
const web = token => ({ headers: { authorization: `Bearer ${token}` } });
const assertNoSensitive = body => {
  const text = JSON.stringify(body);
  for (const s of SENSITIVE) assert.ok(!text.includes(s), `leaked ${s}`);
};

async function startServer(port, dbPath, extraEnv = {}) {
  const p = spawn(process.execPath,
    [new URL('./server.mjs', import.meta.url).pathname], {
      env: { ...process.env, PORT: port, DB_PATH: dbPath,
        SEED_PATH: path.join(tmp, 'no-such-seed.json'),
        REPL_TOKEN: 'test-repl-token', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return p; }
    catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  p.kill();
  throw new Error(`server on ${port} did not start`);
}

before(async () => {
  seedDb(path.join(tmp, 'seeded.db'));
  proc = await startServer(PORT, path.join(tmp, 'seeded.db'));
  freshProc = await startServer(FRESH_PORT, path.join(tmp, 'fresh.db'));
});
after(() => {
  proc?.kill(); freshProc?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('website session: me/status/privacy in CF shape, no-store, no leaks', async () => {
  const me = await call('/fluxsocial/me', web(ALICE_WEB));
  assert.equal(me.status, 200);
  assert.equal(me.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Object.keys(me.body).sort(),
    ['accountId', 'displayName', 'isDeveloper', 'isJunior', 'isModerator',
     'isVolunteerModerator', 'privacy', 'profileImage', 'setup', 'username']);
  assert.equal(me.body.accountId, 101);
  assert.equal(me.body.username, 'Alice');
  assert.equal(me.body.profileImage, 'alice-profile.png');
  assert.equal(me.body.isDeveloper, true);
  assert.equal(me.body.isVolunteerModerator, true);
  assert.deepEqual(me.body.setup, { credentials: true, birthday: true,
    avatar: true, orientationSeeded: false });
  assert.deepEqual(me.body.privacy, { showProfile: true, showRooms: true,
    showPhotos: true, showInventions: true });
  assertNoSensitive(me.body);

  const status = await call('/fluxsocial/status', web(ALICE_WEB));
  assert.equal(status.status, 200);
  assert.equal(status.body.linked, true);
  assert.equal(status.body.privacy.showProfile, true);
  assert.equal(status.headers.get('cache-control'), 'private, no-store');

  const privacy = await call('/fluxsocial/privacy', web(CAROL_WEB));
  assert.deepEqual(privacy.body, { showProfile: true, showRooms: false,
    showPhotos: false, showInventions: true });

  // VM session still works for status/privacy/me (existing behavior)
  const vmStatus = await call('/fluxsocial/status', web(ALICE_VM));
  assert.equal(vmStatus.status, 200);
  assert.equal(vmStatus.body.linked, true);
  const vmMe = await call('/fluxsocial/me', web(ALICE_VM));
  assert.equal(vmMe.body.username, 'Alice');
  assert.equal(vmMe.body.success, true);
});

test('expired/garbage website session: 401 everywhere authed', async () => {
  for (const p of ['/fluxsocial/me', '/fluxsocial/status', '/fluxsocial/privacy',
                   '/fluxsocial/rooms', '/fluxsocial/photos']) {
    assert.equal((await call(p, web(DAVE_WEB))).status, 401, p);
    assert.equal((await call(p, web('garbage-token'))).status, 401, p);
    assert.equal((await call(p)).status, 401, p);
  }
});

test('website session: own rooms/photos respect privacy toggles', async () => {
  const rooms = await call('/fluxsocial/rooms', web(ALICE_WEB));
  assert.equal(rooms.status, 200);
  assert.equal(rooms.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(rooms.body.rooms.map(r => r.RoomId ?? r.id).sort(),
    [201, 202, 203]); // own list includes private/unlisted, roomsDTO shape
  assert.equal(rooms.body.rooms.find(r => r.id === 201).visits, 50);

  const carolRooms = await call('/fluxsocial/rooms', web(CAROL_WEB));
  assert.deepEqual(carolRooms.body, { rooms: [] }); // showRooms=0

  const photos = await call('/fluxsocial/photos', web(ALICE_WEB));
  assert.equal(photos.status, 200);
  assert.equal(photos.headers.get('cache-control'), 'private, no-store');
  const byId = new Map(photos.body.photos.map(p => [p.imageId, p]));
  assert.deepEqual([...byId.keys()].sort(), [301, 302, 303]);
  assert.equal(byId.get(301).visibility, 'public');
  assert.equal(byId.get(302).visibility, 'private'); // no row = private
  assert.equal(byId.get(303).visibility, 'private');
  assert.equal(byId.get(301).id, 301);
  assert.equal(byId.get(301).imageUrl,
    'https://img.ripo-ripoteam.workers.dev/sharecamera/alice-public.jpg');
  assert.equal(byId.get(301).roomId, 201);
  assert.equal(byId.get(301).takenAt, '2024-01-02T03:04:05.000Z');

  const carolPhotos = await call('/fluxsocial/photos', web(CAROL_WEB));
  assert.deepEqual(carolPhotos.body, { photos: [] }); // showPhotos=0
});

test('public rooms/creators/profile: privacy enforced, whitelist only', async () => {
  const rooms = await call('/fluxsocial/rooms/public?take=100');
  assert.equal(rooms.status, 200);
  assert.equal(rooms.body.source, 'cmo');
  assert.match(rooms.headers.get('cache-control'), /^public,/);
  const ids = rooms.body.rooms.map(r => r.id);
  assert.ok(ids.includes(201) && ids.includes(205));
  assert.ok(!ids.includes(202), 'private room excluded');
  assert.ok(!ids.includes(203), 'unlisted room excluded');
  assert.ok(!ids.includes(204), 'showRooms=0 creator excluded');
  const visits = rooms.body.rooms.map(r => r.visits);
  assert.deepEqual(visits, [...visits].sort((a, b) => b - a), 'visits desc');
  const take1 = await call('/fluxsocial/rooms/public?take=1');
  assert.equal(take1.body.rooms.length, 1);

  const creators = await call('/fluxsocial/creators/public?ids=101,102,103,9999');
  assert.equal(creators.status, 200);
  assert.match(creators.headers.get('cache-control'), /^public,/);
  assert.deepEqual(creators.body.creators.map(c => c.accountId), [101, 103],
    'showProfile=0 and unknown ids omitted');
  assert.deepEqual(creators.body.creators[0], { accountId: 101,
    username: 'Alice', displayName: 'Alice A', profileImage: 'alice-profile.png' });
  assertNoSensitive(creators.body);
  const capped = await call('/fluxsocial/creators/public?ids=' +
    Array.from({ length: 150 }, (_, i) => i + 1).join(','));
  assert.ok(capped.body.creators.length <= 100);

  const profile = await call('/fluxsocial/profile/public/101');
  assert.equal(profile.status, 200);
  assert.match(profile.headers.get('cache-control'), /^public,/);
  assert.deepEqual(Object.keys(profile.body.account).sort(),
    ['accountId', 'bannerImage', 'createdAt', 'displayEmoji', 'displayName',
     'hasPlus', 'isDeveloper', 'isModerator', 'personalPronouns',
     'profileImage', 'username']);
  assert.equal(profile.body.account.bannerImage, 'alice-banner.png');
  assert.equal(profile.body.account.hasPlus, true);
  assert.equal(profile.body.level, 7);
  assert.equal(profile.body.xp, 1234);
  assert.equal(profile.body.friendCount, 0);
  assert.equal(profile.body.roomCount, 3);
  assert.equal(profile.body.photoCount, 1); // public only
  assert.equal(profile.body.online, false);
  assert.equal(profile.body.source, 'cmo');
  assertNoSensitive(profile.body);

  assert.equal((await call('/fluxsocial/profile/public/102')).status, 404,
    'showProfile=0');
  assert.equal((await call('/fluxsocial/profile/public/9999')).status, 404,
    'unknown');
  const carol = await call('/fluxsocial/profile/public/103');
  assert.equal(carol.status, 200);
  assert.equal(carol.body.photoCount, 0); // showPhotos=0
  assert.equal(carol.body.level, 1); // no blob level = default
  assert.equal(carol.body.xp, 0);
});

test('public photos + single photo: private 404, owner session reads', async () => {
  const pub = await call('/fluxsocial/photos/public/101');
  assert.equal(pub.status, 200);
  assert.match(pub.headers.get('cache-control'), /^public,/);
  assert.deepEqual(pub.body.photos.map(p => p.imageId), [301]);
  assert.equal(pub.body.photos[0].visibility, 'public');

  const carolPub = await call('/fluxsocial/photos/public/103');
  assert.deepEqual(carolPub.body, { photos: [] }); // showPhotos=0

  const one = await call('/fluxsocial/photo/301');
  assert.equal(one.status, 200);
  assert.equal(one.body.photo.imageId, 301);
  assert.equal(one.body.photo.visibility, 'public');
  assert.deepEqual(one.body.photo.owner, { accountId: 101, username: 'Alice',
    displayName: 'Alice A', profileImage: 'alice-profile.png' });
  assertNoSensitive(one.body);

  assert.equal((await call('/fluxsocial/photo/302')).status, 404,
    'private, anonymous');
  assert.equal((await call('/fluxsocial/photo/302', web(CAROL_WEB))).status, 404,
    'private, non-owner session');
  const own = await call('/fluxsocial/photo/302', web(ALICE_WEB));
  assert.equal(own.status, 200, 'private, owner website session');
  assert.equal(own.body.photo.visibility, 'private');
  assert.equal(own.headers.get('cache-control'), 'private, no-store');
  assert.equal((await call('/fluxsocial/photo/9999')).status, 404);
});

test('presence: CMO heartbeat shows in profile + presence list', async () => {
  const hb = await call('/player/heartbeat', { method: 'POST',
    headers: { authorization: `Bearer ${ALICE_VM}`,
      'content-type': 'application/json' },
    body: JSON.stringify({ room: 'AlicePublic' }) });
  assert.equal(hb.status, 200);
  const presence = await call('/fluxsocial/presence');
  assert.equal(presence.status, 200);
  assert.equal(presence.body.source, 'cmo');
  assert.equal(presence.body.playersOnline, 1);
  assert.deepEqual(presence.body.players,
    [{ accountId: 101, room: 'AlicePublic' }]);
  const profile = await call('/fluxsocial/profile/public/101');
  assert.equal(profile.body.online, true);
});

test('fresh DB (no seeded tables): social reads degrade, never 500', async () => {
  const rooms = await call('/fluxsocial/rooms/public', {}, FRESH);
  assert.equal(rooms.status, 200);
  assert.deepEqual(rooms.body, { rooms: [], source: 'cmo' });
  const creators = await call('/fluxsocial/creators/public?ids=1,2', {}, FRESH);
  assert.deepEqual(creators.body, { creators: [] });
  assert.equal((await call('/fluxsocial/profile/public/1', {}, FRESH)).status, 404);
  const photos = await call('/fluxsocial/photos/public/1', {}, FRESH);
  assert.deepEqual(photos.body, { photos: [] });
  assert.equal((await call('/fluxsocial/photo/1', {}, FRESH)).status, 404);
  const presence = await call('/fluxsocial/presence', {}, FRESH);
  assert.deepEqual(presence.body, { playersOnline: 0, players: [], source: 'cmo' });
  assert.equal((await call('/fluxsocial/me', web(ALICE_WEB), FRESH)).status, 401);
  assert.equal((await call('/fluxsocial/status', web(ALICE_WEB), FRESH)).status, 401);
});

test('relay heartbeat detail: upstream_error state, then recovery', async () => {
  const auth = { headers: { authorization: 'Bearer test-repl-token',
    'content-type': 'application/json' } };
  const beat = body => call('/replication/heartbeat',
    { method: 'POST', ...auth, body: JSON.stringify(body) });
  const failed = await beat({ ok: false,
    errors: ['cf->vm: /replication/outbox -> HTTP 429 quota exceeded'] });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.state, 'upstream_error');
  assert.ok(failed.body.reasons.includes('relay_upstream_error'));
  assert.ok(!failed.body.reasons.includes('no_recent_relay_contact'));
  assert.equal(failed.body.healthy, false);
  assert.ok(failed.body.lastRelayPollAt > Date.now() - 60_000);
  assert.equal(failed.body.lastRelaySuccessAt, null);
  assert.match(failed.body.lastRelayError, /429/);
  assert.equal(failed.body.lastRelayContactAt, failed.body.lastRelayPollAt);

  const recovered = await beat({ ok: true, errors: [] });
  assert.notEqual(recovered.body.state, 'upstream_error');
  assert.ok(!recovered.body.reasons.includes('relay_upstream_error'));
  assert.ok(recovered.body.lastRelaySuccessAt > Date.now() - 60_000);
  assert.equal(recovered.body.lastRelayError, null);
});

test('unit: noteRelayContact poll/success/error + stale vs upstream', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, pass_hash TEXT, created_at INTEGER);
    CREATE TABLE rooms(id INTEGER PRIMARY KEY, name TEXT, description TEXT, creator_id INTEGER, accessibility INTEGER, visits INTEGER, image_name TEXT, created_at INTEGER);
    CREATE TABLE chat_threads(id INTEGER PRIMARY KEY, name TEXT, created_by INTEGER, created_at INTEGER);
    CREATE TABLE chat_messages(id INTEGER PRIMARY KEY, thread_id INTEGER, account_id INTEGER, body TEXT, created_at INTEGER);`);
  const repl = createReplication(db,
    { origin: 'vm', tokenConfigured: true, healthyStaleMs: 60_000 });
  const t0 = Date.now();
  repl.noteRelayContact(t0, { ok: true, errors: [] });
  let s = repl.status({ now: t0 + 1000 });
  assert.equal(s.lastRelaySuccessAt, t0);
  assert.equal(s.lastRelayError, null);
  // Relay keeps polling but upstream fails past the stale window:
  // poll fresh, success stale, error present => upstream_error.
  repl.noteRelayContact(t0 + 120_000,
    { ok: false, errors: ['vm->cf: HTTP 429 quota'] });
  s = repl.status({ now: t0 + 121_000 });
  assert.equal(s.healthy, false);
  assert.equal(s.state, 'upstream_error');
  assert.ok(s.reasons.includes('relay_upstream_error'));
  assert.ok(!s.reasons.includes('no_recent_relay_contact'));
  assert.equal(s.lastRelayPollAt, t0 + 120_000);
  assert.equal(s.lastRelaySuccessAt, t0); // failure never moves success
  assert.match(s.lastRelayError, /quota/);
  // Relay then dies entirely: poll also goes stale, so the reason
  // flips back to no_recent_relay_contact (state stays 'unproven'
  // here only because this unit DB never applied an event).
  s = repl.status({ now: t0 + 300_000 });
  assert.notEqual(s.state, 'upstream_error');
  assert.ok(s.reasons.includes('no_recent_relay_contact'));
  assert.ok(!s.reasons.includes('relay_upstream_error'));
  db.close();
});

test('unit: syncOnce attempts both directions + always heartbeats detail', async () => {
  const calls = [];
  let heartbeatBody = null;
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    const reply = (ok, status, body) =>
      ({ ok, status, json: async () => body });
    if (url.includes('/replication/heartbeat')) {
      heartbeatBody = JSON.parse(init.body);
      return reply(true, 200, { success: true });
    }
    if (url.startsWith('https://cf.example'))
      return reply(false, 429, { error: 'quota exceeded' });
    return reply(true, 200, { events: [], nextCursor: 0 }); // vm outbox empty
  };
  const relay = createRelay({ vmBase: 'http://127.0.0.1:9',
    cfBase: 'https://cf.example', token: 't', fetchImpl, log: () => {} });
  const result = await relay.syncOnce(); // must resolve, not throw
  assert.equal(result.ok, false);
  assert.equal(result.vmToCf.sent, 0); // vm->cf: nothing to send, no error
  assert.equal(result.vmToCf.error, undefined);
  assert.match(result.cfToVm.error, /cf->vm:.*429/);
  assert.equal(result.errors.length, 1);
  assert.ok(calls.some(u => u.includes('/replication/heartbeat')),
    'heartbeat attempted despite direction failure');
  assert.equal(heartbeatBody.ok, false);
  assert.match(heartbeatBody.errors[0], /quota/);

  // First direction failing must not block the second either.
  const calls2 = [];
  const fetchImpl2 = async (url, init = {}) => {
    calls2.push(url);
    const reply = (ok, status, body) => ({ ok, status, json: async () => body });
    if (url.includes('/replication/heartbeat')) return reply(true, 200, {});
    if (url.startsWith('http://127.0.0.1:9/replication/outbox'))
      return reply(false, 503, { error: 'vm down' });
    return reply(true, 200, { events: [], nextCursor: 0 }); // cf outbox empty
  };
  const relay2 = createRelay({ vmBase: 'http://127.0.0.1:9',
    cfBase: 'https://cf.example', token: 't', fetchImpl: fetchImpl2,
    log: () => {} });
  const result2 = await relay2.syncOnce();
  assert.match(result2.vmToCf.error, /vm->cf:.*503/);
  assert.equal(result2.cfToVm.error, undefined);
  assert.ok(calls2.some(u => u.startsWith('https://cf.example/replication/outbox')),
    'second direction attempted after first failed');
});

test('unit: quota/limit errors back off 5 minutes, others exponential', () => {
  assert.equal(isQuotaError('cf->vm: /replication/outbox -> HTTP 429'), true);
  assert.equal(isQuotaError('daily quota exceeded'), true);
  assert.equal(isQuotaError('rate limit reached'), true);
  assert.equal(isQuotaError('HTTP 503 upstream down'), false);
  assert.equal(relayBackoffMs(['HTTP 429 quota'], 15000), QUOTA_BACKOFF_MS);
  assert.equal(QUOTA_BACKOFF_MS, 300_000);
  assert.equal(relayBackoffMs(['HTTP 503'], 15000, 15000), 15000);
  assert.equal(relayBackoffMs(['HTTP 503'], 15000, 120_000), 60_000);
});
