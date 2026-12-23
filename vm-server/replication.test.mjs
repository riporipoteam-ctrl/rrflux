// Outbox replication tests: spawns server.mjs on a temp DB with
// REPL_TOKEN set and exercises enqueue-on-write, apply idempotency,
// out-of-order delivery, LWW conflicts, toggle replay, econ rejection,
// and one-time backfill. Run: node --test replication.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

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
