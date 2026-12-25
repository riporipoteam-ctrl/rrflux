// Outbox replication tests: spawns server.mjs on a temp DB with
// REPL_TOKEN set and exercises enqueue-on-write, apply idempotency,
// out-of-order delivery, LWW conflicts, toggle replay, econ rejection,
// and one-time backfill. Run: node --test replication.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createReplication } from './replication.mjs';

const PORT = 18798, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-repl-test-'));
const DB = path.join(tmp, 't.db');
let proc, token, accountId, roomId, threadId;
const call = async (p, opts = {}) => { const r = await fetch(BASE + p, opts);
  return { status: r.status, body: await r.json().catch(() => null) }; };
const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const replAuth = { authorization: 'Bearer test-repl', 'content-type': 'application/json' };
const post = (p, headers, body) => call(p, { method: 'POST', headers, body: JSON.stringify(body) });
const apply = events => post('/replication/apply', replAuth, { events }).then(r => r.body.results);
const outbox = () => call('/replication/outbox?limit=500', { headers: replAuth }).then(r => r.body.events);
const ev = (entity, entityId, op, version, payload, origin = 'cf') => ({
  entity, entityId, op, version, origin, payload,
  idempotencyKey: `${origin}:${entity}:${entityId}:${version}` });

async function start(extraEnv = {}) {
  proc = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT, DB_PATH: DB, ADMIN_TOKEN: 'test-admin',
      REPL_TOKEN: 'test-repl', REPL_ORIGIN: 'vm', SEED_PATH: path.join(tmp, 'nope.json'),
      ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100)); }
  throw new Error('server did not start');
}
const stop = () => new Promise(r => { proc.once('exit', r); proc.kill(); });
before(() => start());
after(async () => { await stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('replication endpoints require the env token', async () => {
  assert.equal((await call('/replication/status')).status, 401);
  assert.equal((await call('/replication/status',
    { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const ok = await call('/replication/status', { headers: replAuth });
  assert.equal(ok.body.origin, 'vm');
  // Token configured but nothing ever applied: NOT healthy (a seeded
  // snapshot alone must never read as proven replication).
  assert.equal(ok.body.tokenConfigured, true);
  assert.equal(ok.body.healthy, false);
  assert.equal(ok.body.state, 'unproven');
  assert.ok(ok.body.reasons.includes('no_applied_events'));
  assert.equal(ok.body.lastAppliedAt, null);
  const h = await call('/health');
  assert.equal(h.body.replication.healthy, false);
  assert.equal(h.body.replication.state, 'unproven');
});

test('every durable write route enqueues; ephemeral/econ writes do not', async () => {
  const su = await post('/fluxsocial/signup', { 'content-type': 'application/json' },
    { username: 'ReplUser', displayName: 'Repl', email: 'r@example.com', password: 'secret1' });
  token = su.body.token; accountId = su.body.account.accountId;
  const room = await post('/rooms', auth(), { name: 'ReplRoom' });
  roomId = room.body.room.RoomId;
  await post(`/rooms/${roomId}/interactionby/me/favorite`, auth(), {}); // on
  await post(`/rooms/${roomId}/interactionby/me/favorite`, auth(), {}); // off
  const th = await post('/thread', auth(), { name: 't', memberAccountIds: [] });
  threadId = th.body.thread.threadId;
  await post(`/thread/${threadId}/message`, auth(), { body: 'hello outbox' });
  await post('/api/itemWishlists/v1/wishlist/add', auth(), { ItemId: 'hat1' });
  await post('/api/itemWishlists/v1/wishlist/remove', auth(), { ItemId: 'hat1' });
  const ann = await post('/api/admin/v1/announcements/create',
    { authorization: 'Bearer test-admin', 'content-type': 'application/json' },
    { title: 'Hi', body: 'there' });
  await post('/api/admin/v1/announcements/delete',
    { authorization: 'Bearer test-admin', 'content-type': 'application/json' },
    { announcementId: ann.body.announcement.AnnouncementId });
  // ephemeral writes: heartbeat, login (session), client-command
  await post('/player/heartbeat', auth(), { room: 'lobby' });
  await post('/fluxsocial/login', { 'content-type': 'application/json' },
    { username: 'ReplUser', password: 'secret1' });
  await post('/api/client-commands', { 'content-type': 'application/json' },
    { accountId, command: { type: 'ping' } });

  const events = await outbox();
  assert.deepEqual(events.map(e => `${e.entity}/${e.op}`), [
    'account/upsert', 'room/upsert', 'room_favorite/set', 'room_favorite/set',
    'chat_thread/upsert', 'chat_message/append', 'wishlist_item/set',
    'wishlist_item/set', 'announcement/upsert', 'announcement/delete']);
  // toggle became explicit set-state, in order, with rising lamport versions
  assert.equal(events[2].payload.present, true);
  assert.equal(events[3].payload.present, false);
  assert.ok(events.every((e, i) => i === 0 || e.version > events[i - 1].version));
  assert.ok(events.every(e => e.origin === 'vm' && e.idempotencyKey));
  // no secrets / econ anywhere in payloads
  const blob = JSON.stringify(events);
  assert.ok(!blob.includes('pass_hash') && !blob.includes('secret1'));
  assert.ok(!/balance|wallet|currency/.test(blob));
  assert.equal(events[0].entityId, `vm:${accountId}`);
  assert.equal(events[5].payload.body, 'hello outbox');

  // ack removes from pending; ack is itself idempotent
  const ack = await post('/replication/outbox/ack', replAuth, { ids: events.map(e => e.id) });
  assert.equal(ack.body.acked, events.length);
  assert.equal((await outbox()).length, 0);
  assert.equal((await post('/replication/outbox/ack', replAuth,
    { ids: events.map(e => e.id) })).body.acked, 0);
});

test('duplicate delivery: chat append + account upsert apply once', async () => {
  const acct = ev('account', 'cf:7', 'upsert', 100,
    { username: 'CfUser', displayName: 'CF', email: 'cf@example.com', createdAt: 1 });
  const thread = ev('chat_thread', 'cf:9', 'upsert', 101,
    { name: 'cf-thread', createdByReplicationId: 'cf:7',
      memberReplicationIds: ['cf:7', `vm:${accountId}`], createdAt: 2 });
  const msg = ev('chat_message', 'cf:11', 'append', 102,
    { threadReplicationId: 'cf:9', accountReplicationId: 'cf:7', body: 'from cf', createdAt: 3 });
  assert.deepEqual((await apply([acct, thread, msg])).map(r => r.status),
    ['applied', 'applied', 'applied']);
  assert.deepEqual((await apply([acct, thread, msg])).map(r => r.status),
    ['duplicate', 'duplicate', 'duplicate']);
  const threads = await call('/thread', { headers: auth() });
  const cfThread = threads.body.threads.find(t => t.name === 'cf-thread');
  assert.ok(cfThread, 'replicated thread visible to local member');
  const detail = await call(`/thread/${cfThread.threadId}`, { headers: auth() });
  assert.equal(detail.body.messages.filter(m => m.body === 'from cf').length, 1);
  // applied remote events must not echo into our outbox
  assert.equal((await outbox()).length, 0);
  // replicated account cannot log in (no credential replication)
  const li = await post('/fluxsocial/login', { 'content-type': 'application/json' },
    { username: 'CfUser', password: 'whatever1' });
  assert.equal(li.status, 401);
});

test('out-of-order: stale LWW ignored, deferred chat retries, tombstone holds', async () => {
  // newer profile first, then older -> stale, name stays newer
  let [r] = await apply([ev('account', 'cf:7', 'upsert', 200,
    { username: 'CfUser', displayName: 'Newer Name', email: 'cf@example.com' })]);
  assert.equal(r.status, 'applied');
  [r] = await apply([ev('account', 'cf:7', 'upsert', 150,
    { username: 'CfUser', displayName: 'Older Name', email: 'cf@example.com' })]);
  assert.equal(r.status, 'stale');
  // message before its thread/account exist -> deferred, then applies on retry
  const early = ev('chat_message', 'cf:21', 'append', 210,
    { threadReplicationId: 'cf:20', accountReplicationId: 'cf:19', body: 'early', createdAt: 4 });
  [r] = await apply([early]); assert.equal(r.status, 'deferred');
  await apply([
    ev('account', 'cf:19', 'upsert', 211, { username: 'LateUser', displayName: 'Late', email: 'l@example.com' }),
    ev('chat_thread', 'cf:20', 'upsert', 212, { name: 'late', createdByReplicationId: 'cf:19',
      memberReplicationIds: ['cf:19', `vm:${accountId}`] })]);
  [r] = await apply([early]); assert.equal(r.status, 'applied');
  [r] = await apply([early]); assert.equal(r.status, 'duplicate');
  // announcement delete (v300) then stale create (v250) must not resurrect
  await apply([ev('announcement', '424242', 'delete', 300, { announcementId: 424242 })]);
  [r] = await apply([ev('announcement', '424242', 'upsert', 250,
    { announcementId: 424242, title: 'Zombie', body: 'back' })]);
  assert.equal(r.status, 'stale');
  const anns = await call('/api/announcement/v1/get', { headers: auth() });
  assert.ok(!anns.body.some(a => a.Title === 'Zombie'));
});

test('conflict: equal version breaks ties by origin; username clash conflicts', async () => {
  // local vm write set entity_versions for vm:<accountId> at some version V;
  // read it back from a fresh local write is awkward, so use settings entity
  // seeded purely by remote events at the same version from two origins.
  let [r] = await apply([ev('settings', `vm:${accountId}|theme`, 'set', 400,
    { accountReplicationId: `vm:${accountId}`, key: 'theme', value: 'dark' }, 'aaa')]);
  assert.equal(r.status, 'applied');
  [r] = await apply([ev('settings', `vm:${accountId}|theme`, 'set', 400,
    { accountReplicationId: `vm:${accountId}`, key: 'theme', value: 'light' }, 'zzz')]);
  assert.equal(r.status, 'applied', 'higher origin wins the tie');
  // distinct idempotency key (a different event, not a redelivery):
  // same version, lower origin than the recorded winner -> stale
  [r] = await apply([{ ...ev('settings', `vm:${accountId}|theme`, 'set', 400,
    { accountReplicationId: `vm:${accountId}`, key: 'theme', value: 'dark' }, 'aaa'),
    idempotencyKey: 'aaa:settings:theme:400-retry-as-new-event' }]);
  assert.equal(r.status, 'stale', 'lower origin loses the tie');
  // different replication id, same username -> conflict (human merge), retryable
  [r] = await apply([ev('account', 'cf:999', 'upsert', 500,
    { username: 'repluser', displayName: 'Impostor', email: 'i@example.com' })]);
  assert.equal(r.status, 'conflict');
  [r] = await apply([ev('account', 'cf:999', 'upsert', 500,
    { username: 'repluser', displayName: 'Impostor', email: 'i@example.com' })]);
  assert.equal(r.status, 'conflict', 'conflict is not recorded as applied');
});

test('toggle replay: set-state favorite cannot flip twice', async () => {
  const fav = v => ev('room_favorite', `vm:${accountId}|vm:${roomId}`, 'set', v,
    { accountReplicationId: `vm:${accountId}`, roomReplicationId: `vm:${roomId}`, present: true });
  let [r] = await apply([fav(600)]); assert.equal(r.status, 'applied');
  [r] = await apply([fav(600)]); assert.equal(r.status, 'duplicate');
  [r] = await apply([ev('room_favorite', `vm:${accountId}|vm:${roomId}`, 'set', 599,
    { accountReplicationId: `vm:${accountId}`, roomReplicationId: `vm:${roomId}`, present: false })]);
  assert.equal(r.status, 'stale', 'older unset cannot undo newer set');
  const favs = await call('/rooms/favoritedby/me', { headers: auth() });
  assert.ok(favs.body.rooms.some(x => x.RoomId === roomId));
});

test('econ and unknown entities are rejected; batch continues; self-origin dropped', async () => {
  const results = await apply([
    ev('balance', 'vm:1', 'set', 700, { tokens: 999999 }),
    ev('wallet', 'vm:1', 'set', 701, { amount: 5 }),
    ev('session', 'x', 'upsert', 702, { token: 'nope' }),
    { entity: 'account', entityId: 'cf:1', op: 'delete', version: 703, origin: 'cf',
      idempotencyKey: 'k1', payload: {} },
    ev('account', 'vm:1', 'upsert', 704, { username: 'Echo', displayName: 'E' }, 'vm'),
    ev('wishlist_item', `vm:${accountId}|ItemId:gem`, 'set', 705,
      { accountReplicationId: `vm:${accountId}`, itemKey: 'ItemId:gem', present: true, item: { ItemId: 'gem' } }),
  ]);
  assert.deepEqual(results.map(r => r.status),
    ['rejected', 'rejected', 'rejected', 'rejected', 'duplicate', 'applied']);
  const wl = await call('/api/itemWishlists/v1/wishlist/me', { headers: auth() });
  assert.ok(wl.body.some(i => i.ItemId === 'gem'));
});

test('seeded identity adoption: cf:<id> adopts vm:<id> rows, no duplicates/resets', async () => {
  // Simulate sync.mjs seeding from CF D1: CF numeric ids preserved,
  // backfillIds scoped them vm:<id>, real pass_hash carried over.
  const created = 1766000000123; // payload createdAt truncates to seconds
  const seed = new DatabaseSync(DB);
  seed.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
    VALUES(5001,'SeededUser','Seeded','seeded@example.com','seeded-pass-hash',?,'vm:5001')`).run(created);
  seed.prepare(`INSERT INTO rooms(id,name,description,creator_id,accessibility,visits,image_name,created_at,replication_id)
    VALUES(5002,'SeededRoom','from cf',5001,1,777,'',?,'vm:5002')`).run(created);
  seed.prepare(`INSERT INTO chat_threads(id,name,created_by,created_at,replication_id)
    VALUES(5003,'seeded-thread',5001,?,'vm:5003')`).run(created);
  seed.prepare('INSERT INTO chat_members VALUES(5003,5001)').run();
  seed.prepare('INSERT INTO chat_members VALUES(5003,?)').run(accountId);
  seed.prepare(`INSERT INTO chat_messages(id,thread_id,account_id,body,created_at,replication_id)
    VALUES(5004,5003,5001,'seeded hello',?,'vm:5004')`).run(created);
  seed.prepare('INSERT INTO room_favorites VALUES(5001,5002)').run();
  // Uncorroborated same-id native row: must NOT be adopted.
  seed.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
    VALUES(5005,'NativeClash','Native','native@example.com','native-hash',?,'vm:5005')`).run(created);
  seed.close();

  const sec = Math.floor(created / 1000) * 1000;
  const results = await apply([
    ev('account', 'cf:5001', 'upsert', 800,
      { username: 'SeededUser', displayName: 'Seeded CF', email: 'seeded@example.com', createdAt: sec }),
    ev('room', 'cf:5002', 'upsert', 801,
      { name: 'SeededRoom', description: 'from cf', creatorReplicationId: 'cf:5001',
        accessibility: 1, imageName: '', createdAt: sec }),
    ev('chat_thread', 'cf:5003', 'upsert', 802,
      { name: 'seeded-thread', createdByReplicationId: 'cf:5001',
        memberReplicationIds: ['cf:5001', `vm:${accountId}`], createdAt: sec }),
    ev('chat_message', 'cf:5004', 'append', 803,
      { threadReplicationId: 'cf:5003', accountReplicationId: 'cf:5001',
        body: 'seeded hello', createdAt: sec }),
    ev('room_favorite', 'cf:5001|cf:5002', 'set', 804,
      { accountReplicationId: 'cf:5001', roomReplicationId: 'cf:5002', present: true }),
    ev('settings', 'cf:5001|theme', 'set', 805,
      { accountReplicationId: 'cf:5001', key: 'theme', value: 'dark' }),
    ev('wishlist_item', 'cf:5001|ItemId:seedgem', 'set', 806,
      { accountReplicationId: 'cf:5001', itemKey: 'ItemId:seedgem', present: true,
        item: { ItemId: 'seedgem' } }),
    // same numeric id + username, but email AND createdAt differ: conflict
    ev('account', 'cf:5005', 'upsert', 807,
      { username: 'NativeClash', displayName: 'Other', email: 'other@example.com',
        createdAt: sec + 86_400_000 }),
  ]);
  assert.deepEqual(results.map(r => r.status),
    ['applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'conflict']);
  assert.deepEqual(results.slice(0, 4).map(r => r.adopted),
    ['cf:5001', 'cf:5002', 'cf:5003', 'cf:5004']);

  const check = new DatabaseSync(DB, { readOnly: true });
  const acct = check.prepare('SELECT * FROM accounts WHERE username=?').all('SeededUser');
  assert.equal(acct.length, 1, 'no duplicate account');
  assert.equal(acct[0].id, 5001, 'local id preserved');
  assert.equal(acct[0].replication_id, 'cf:5001');
  assert.equal(acct[0].pass_hash, 'seeded-pass-hash', 'credentials never reset');
  assert.equal(acct[0].display_name, 'Seeded CF');
  const room = check.prepare('SELECT * FROM rooms WHERE id=5002').get();
  assert.equal(room.replication_id, 'cf:5002');
  assert.equal(room.visits, 777, 'visits preserved');
  assert.equal(check.prepare("SELECT COUNT(*) n FROM rooms WHERE name='SeededRoom'").get().n, 1);
  assert.equal(check.prepare('SELECT replication_id FROM chat_threads WHERE id=5003').get()
    .replication_id, 'cf:5003');
  assert.equal(check.prepare("SELECT COUNT(*) n FROM chat_messages WHERE body='seeded hello'").get().n, 1);
  assert.equal(check.prepare('SELECT replication_id FROM chat_messages WHERE id=5004').get()
    .replication_id, 'cf:5004');
  const clash = check.prepare('SELECT * FROM accounts WHERE id=5005').get();
  assert.equal(clash.replication_id, 'vm:5005', 'uncorroborated row not adopted');
  assert.equal(clash.pass_hash, 'native-hash');
  check.close();
  // redelivery is duplicate, still one row
  const [again] = await apply([ev('account', 'cf:5001', 'upsert', 800,
    { username: 'SeededUser', displayName: 'Seeded CF', email: 'seeded@example.com', createdAt: sec })]);
  assert.equal(again.status, 'duplicate');
});

test('health: healthy only after applied + outbox drained + recent contact', async () => {
  const pending = await outbox();
  if (pending.length) await post('/replication/outbox/ack', replAuth,
    { ids: pending.map(e => e.id) });
  // fresh inbound event = recent contact proof
  const [r] = await apply([ev('account', 'cf:5001', 'upsert', 900,
    { username: 'SeededUser', displayName: 'Seeded CF', email: 'seeded@example.com' })]);
  assert.equal(r.status, 'applied');
  const h = await call('/health');
  assert.equal(h.body.replication.healthy, true);
  assert.equal(h.body.replication.state, 'healthy');
  assert.deepEqual(h.body.replication.reasons, []);
  assert.equal(h.body.replication.outboxPending, 0);
  assert.equal(h.body.replication.outboxLagMs, 0);
  assert.ok(h.body.replication.appliedOk > 0);
  assert.ok(h.body.replication.lastAppliedAt > Date.now() - 60_000);
  assert.ok(h.body.replication.lastEventAgeMs < 60_000);
});

test('unit: health stale/disabled/lagging + pending refs remapped on adoption', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      display_name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '',
      creator_id INTEGER NOT NULL, accessibility INTEGER DEFAULT 1, visits INTEGER DEFAULT 0,
      image_name TEXT DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE room_favorites(account_id INTEGER NOT NULL, room_id INTEGER NOT NULL, PRIMARY KEY(account_id, room_id));
    CREATE TABLE chat_threads(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT DEFAULT '', created_by INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE chat_members(thread_id INTEGER NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY(thread_id, account_id));
    CREATE TABLE chat_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
      account_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE item_wishlist(account_id INTEGER NOT NULL, item_key TEXT NOT NULL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(account_id, item_key));
    CREATE TABLE announcement(id INTEGER PRIMARY KEY AUTOINCREMENT, announcement_id INTEGER NOT NULL UNIQUE,
      title TEXT NOT NULL, body TEXT NOT NULL, image_name TEXT, link_uri TEXT, link_label TEXT,
      created_by INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT, target_account_ids TEXT);`);
  const repl = createReplication(db, { origin: 'vm', tokenConfigured: true, healthyStaleMs: 60_000 });
  db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at)
    VALUES(42,'UnitSeed','Unit','unit@example.com','unit-hash',1766000000000)`).run();
  repl.backfillIds();
  // pending local event referencing the seeded identity (pre-adoption)
  repl.tx(() => repl.enqueue('room_favorite', 'vm:42|vm:7', 'set',
    { accountReplicationId: 'vm:42', roomReplicationId: 'vm:7', present: true }));
  let s = repl.status();
  assert.equal(s.healthy, false); assert.equal(s.state, 'unproven');
  assert.ok(s.reasons.includes('outbox_pending'));
  assert.ok(s.outboxLagMs >= 0 && s.oldestPendingAt !== null);

  const [res] = repl.applyEvents([ev('account', 'cf:42', 'upsert', 10,
    { username: 'UnitSeed', displayName: 'Unit', email: 'unit@example.com', createdAt: 1766000000000 })]);
  assert.equal(res.status, 'applied'); assert.equal(res.adopted, 'cf:42');
  const pending = repl.pendingOutbox().events;
  assert.equal(pending[0].entityId, 'cf:42|vm:7', 'pending entityId remapped');
  assert.equal(pending[0].payload.accountReplicationId, 'cf:42', 'pending payload remapped');
  assert.equal(db.prepare('SELECT pass_hash FROM accounts WHERE id=42').get().pass_hash, 'unit-hash');

  s = repl.status();
  assert.equal(s.state, 'unproven', 'applied but outbound never delivered');
  assert.ok(s.reasons.includes('outbound_unproven'));
  repl.ackOutbox(pending.map(e => e.id));
  s = repl.status();
  assert.equal(s.healthy, true); assert.equal(s.outboundProven, true);
  // same proof, evaluated after the stale window with no relay
  // contact since: no longer healthy
  s = repl.status({ now: Date.now() + 61_000 });
  assert.equal(s.healthy, false); assert.equal(s.state, 'stale');
  assert.deepEqual(s.reasons, ['no_recent_relay_contact']);
  assert.ok(s.lastEventAgeMs > 60_000);
  // idle but relay alive: a heartbeat (successful two-way pass with
  // zero new events) keeps health proven past the event-age window
  repl.noteRelayContact(Date.now() + 61_000);
  s = repl.status({ now: Date.now() + 62_000 });
  assert.equal(s.healthy, true); assert.equal(s.state, 'healthy');
  assert.deepEqual(s.reasons, []);
  assert.ok(s.lastEventAgeMs > 60_000, 'event age still exposed');
  assert.ok(s.lastContactAgeMs < 60_000);
  // heartbeat proof also expires if the relay then dies
  s = repl.status({ now: Date.now() + 61_000 + 61_000 });
  assert.equal(s.healthy, false); assert.equal(s.state, 'stale');
  db.close();

  // no token: endpoints disabled, never healthy even with applied events
  const db2 = new DatabaseSync(':memory:');
  db2.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, pass_hash TEXT, created_at INTEGER);
    CREATE TABLE rooms(id INTEGER PRIMARY KEY, name TEXT, description TEXT, creator_id INTEGER, accessibility INTEGER, visits INTEGER, image_name TEXT, created_at INTEGER);
    CREATE TABLE chat_threads(id INTEGER PRIMARY KEY, name TEXT, created_by INTEGER, created_at INTEGER);
    CREATE TABLE chat_messages(id INTEGER PRIMARY KEY, thread_id INTEGER, account_id INTEGER, body TEXT, created_at INTEGER);`);
  const off = createReplication(db2, { origin: 'vm', tokenConfigured: false });
  const s2 = off.status();
  assert.equal(s2.healthy, false); assert.equal(s2.state, 'disabled');
  assert.ok(s2.reasons.includes('replication_disabled_no_token'));
  db2.close();
});

test('lane D: room 47 lands with id, scene and subrooms; settings + probe + econ queue', async () => {
  const [r] = await apply([ev('room', 'cf:47', 'upsert', 950, {
    name: 'RecHolidayMarket', description: 'snow market', creatorReplicationId: null,
    accessibility: 1, imageName: 'RecHolidayMarket.jpg', maxCapacity: 12,
    sceneLocation: 'a75f7547-79eb-47c6-8986-6767abcb4f92',
    dataBlob: '2026-09-20/7ee6e468-4a4e-42e9-b592-98e1357c128c',
    subRooms: [
      { subRoomId: 5200, name: 'HolidayMarket', unitySceneId: 'a75f7547-79eb-47c6-8986-6767abcb4f92',
        dataBlob: '2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca', maxPlayers: 12, accessibility: 1 },
      { subRoomId: 5201, name: 'RecCenter', unitySceneId: 'cbad71af-0831-44d8-b8ef-69edafa841f6',
        dataBlob: '', maxPlayers: 12, accessibility: 1 }],
    createdAt: 1766000000000 })]);
  assert.equal(r.status, 'applied');
  const room = await call('/rooms/47');
  assert.equal(room.status, 200);
  assert.equal(room.body.Name, 'RecHolidayMarket');
  assert.equal(room.body.ImageName, 'RecHolidayMarket.jpg');
  const check = new DatabaseSync(DB, { readOnly: true });
  const row = check.prepare('SELECT scene_location, data_blob, max_capacity FROM rooms WHERE id=47').get();
  assert.equal(row.scene_location, 'a75f7547-79eb-47c6-8986-6767abcb4f92');
  assert.equal(row.max_capacity, 12);
  const blob = JSON.parse(check.prepare('SELECT data FROM room_blob WHERE room_id=47').get().data);
  assert.equal(blob.SubRooms.length, 2);
  assert.equal(blob.SubRooms[0].CurrentSave.DataBlob, '2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca');
  check.close();
  const h = await call('/health');
  assert.equal(h.body.takeover.room47Present, true);
  assert.equal(h.body.takeover.econProxyConfigured, false);

  // playersettings parity: PUT enqueues, GET reads back, DELETE tombstones
  const put = await fetch(BASE + '/playersettings', { method: 'PUT', headers: auth(),
    body: new URLSearchParams({ key: 'LaneDKey', value: 'on' }) });
  assert.equal(put.status, 200);
  const got = await call('/playersettings', { headers: auth() });
  assert.ok(got.body.some(e => e.Key === 'LaneDKey' && e.Value === 'on'));
  let events = await outbox();
  assert.ok(events.some(e => e.entity === 'settings' && e.payload.key === 'LaneDKey' && e.payload.value === 'on'));
  const del = await fetch(BASE + '/playersettings', { method: 'DELETE', headers: auth(),
    body: new URLSearchParams({ key: 'LaneDKey' }) });
  assert.equal(del.status, 200);
  events = await outbox();
  assert.ok(events.some(e => e.entity === 'settings' && e.payload.key === 'LaneDKey' && e.payload.value === null));

  // outbound probe enqueues a harmless settings event
  const probe = await post('/replication/probe', replAuth, {});
  assert.equal(probe.status, 200);
  events = await outbox();
  assert.ok(events.some(e => e.payload?.key === '__repl_probe'));

  // econ purchase with no CF authority: fail-closed + queued intent
  const buy = await post('/api/storefronts/v2/buyItem', auth(), { ItemId: 'hat1' });
  assert.equal(buy.status, 503);
  assert.equal(buy.body.queued, true);
  assert.ok(buy.body.queueId > 0);
});

test('backfill snapshot emits once across restarts', async () => {
  await stop();
  await start({ REPL_BACKFILL: '1' });
  const events = await outbox();
  assert.ok(events.some(e => e.entity === 'account' && e.entityId === `vm:${accountId}`));
  assert.ok(events.some(e => e.entity === 'chat_message' && e.payload.body === 'hello outbox'));
  assert.ok(!events.some(e => e.payload?.username === 'CfUser'),
    'remote-origin rows are not re-emitted as local snapshot... except local rows only');
  await post('/replication/outbox/ack', replAuth, { ids: events.map(e => e.id) });
  await stop();
  await start({ REPL_BACKFILL: '1' });
  assert.equal((await outbox()).length, 0, 'second backfill is a no-op');
});

test('takeover lane A: subscription routes + replication + unknown entity defers', async () => {
  // Was 404 on CMO (no route/table); CF returns a bare JSON integer.
  const zero = await call('/subscription/subscriberCount/23');
  assert.equal(zero.status, 200); assert.equal(zero.body, 0);
  // Subscribe (authed) -> count/details/mine/club DTO + outbox event.
  const sub = await post('/subscription/7', auth(), {});
  assert.equal(sub.status, 200);
  assert.equal(sub.body.SubscriberCount, 1); assert.equal(sub.body.IsSubscribed, true);
  assert.equal(sub.body.MembershipType, 10);
  assert.equal((await call('/subscription/subscriberCount/7')).body, 1);
  const det = await call('/subscription/details/7', { headers: auth() });
  assert.equal(det.body.SubscriberCount, 1); assert.equal(det.body.IsSubscribed, true);
  const mine = await call('/subscription/mine/member', { headers: auth() });
  assert.ok(mine.body.some(r => r.AccountId === 7 && r.MembershipType === 10));
  assert.ok(mine.body.some(r => r.AccountId === accountId && r.MembershipType === 100));
  assert.deepEqual((await call('/subscription/my/subscriptions', { headers: auth() })).body, [7]);
  const club = await call('/club/7', { headers: auth() });
  assert.equal(club.body.ClubType, 1); assert.equal(club.body.SubscriberCount, 1);
  let events = await outbox();
  assert.ok(events.some(e => e.entity === 'subscription' && e.payload.present === true &&
    e.payload.subscribedToReplicationId === 'cf:7'));
  // Unsubscribe -> count back to 0, set-state false enqueued.
  const un = await call('/subscription/7', { method: 'DELETE', headers: auth() });
  assert.equal(un.body.SubscriberCount, 0); assert.equal(un.body.IsSubscribed, false);
  assert.equal((await call('/subscription/subscriberCount/7')).body, 0);
  events = await outbox();
  assert.ok(events.some(e => e.entity === 'subscription' && e.payload.present === false));
  // Inbound subscription event lands in the serving table.
  const [r] = await apply([ev('subscription', `cf:7|vm:${accountId}`, 'set', 2000,
    { subscriberReplicationId: 'cf:7', subscribedToReplicationId: `vm:${accountId}`, present: true })]);
  assert.equal(r.status, 'applied');
  assert.equal((await call(`/subscription/subscriberCount/${accountId}`)).body, 1);
  assert.deepEqual((await call(`/subscription/${accountId}/subscribers`)).body, [7]);
  // Unknown entity (newer peer) defers — rejected would be acked+lost.
  const [u] = await apply([ev('future_entity', 'cf:1', 'set', 2001, { present: true })]);
  assert.equal(u.status, 'deferred');
});
