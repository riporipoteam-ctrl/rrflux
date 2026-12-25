// Relay tests: two real replication instances (origins vm + cf) behind
// HTTP, relayed both ways. Run: node --test replication-relay.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createReplication } from './replication.mjs';
import { createRelay, validateBase } from './replication-relay.mjs';

const SCHEMA = `
CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', pass_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '',
  creator_id INTEGER DEFAULT 0, accessibility INTEGER DEFAULT 1, image_name TEXT DEFAULT '',
  visits INTEGER DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE room_favorites(account_id INTEGER NOT NULL, room_id INTEGER NOT NULL, PRIMARY KEY(account_id, room_id));
CREATE TABLE chat_threads(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT DEFAULT '', created_by INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE chat_members(thread_id INTEGER NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY(thread_id, account_id));
CREATE TABLE chat_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE item_wishlist(account_id INTEGER NOT NULL, item_key TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT '', PRIMARY KEY(account_id, item_key));
CREATE TABLE announcement(id INTEGER PRIMARY KEY AUTOINCREMENT, announcement_id INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL, body TEXT NOT NULL, image_name TEXT DEFAULT '', link_uri TEXT DEFAULT '',
  link_label TEXT DEFAULT '', created_by INTEGER NOT NULL DEFAULT 0, target_account_ids TEXT);`;

function peer(origin) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const repl = createReplication(db, { origin });
  repl.backfillIds();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await new Promise((r) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => r(data ? JSON.parse(data) : {}));
    });
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401); return res.end('{}');
    }
    if (url.pathname === '/replication/outbox')
      return json(repl.pendingOutbox(Number(url.searchParams.get('after') || 0), Number(url.searchParams.get('limit') || 200)));
    if (url.pathname === '/replication/apply') return json({ results: repl.applyEvents(body.events) });
    if (url.pathname === '/replication/outbox/ack') return json({ acked: repl.ackOutbox(body.ids) });
    if (url.pathname === '/replication/status') return json(repl.status());
    if (url.pathname === '/replication/probe') {
      const ev = repl.enqueueProbe();
      if (!ev) { res.writeHead(409); return res.end('{}'); }
      return json({ enqueued: ev.idempotencyKey });
    }
    if (url.pathname === '/replication/heartbeat') return json(repl.noteRelayContact(Date.now(), body));
    if (url.pathname === '/replication/backfill')
      return json({ alreadyDone: false, total: repl.backfillSnapshot(), enqueued: {} });
    res.writeHead(404); res.end('{}');
  });
  return { db, repl, server };
}

let vm, cf, relay;
before(async () => {
  vm = peer('vm');
  cf = peer('cf');
  await Promise.all([
    new Promise((r) => vm.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => cf.server.listen(0, '127.0.0.1', r)),
  ]);
  relay = createRelay({
    vmBase: `http://127.0.0.1:${vm.server.address().port}`,
    cfBase: `http://127.0.0.1:${cf.server.address().port}`,
    token: 'test-token',
    batchSize: 2, // force paging
    maxAttempts: 2,
    log: () => {},
  });
});
after(() => { vm.server.close(); cf.server.close(); });

test('validateBase requires https off localhost', () => {
  assert.throws(() => validateBase('X', 'http://example.com'));
  assert.equal(validateBase('X', 'https://example.com/'), 'https://example.com');
  assert.equal(validateBase('X', 'http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
});

test('two-way sync: writes land on the peer, outboxes drain, rerun is a no-op', async () => {
  // VM-local account + room; CF-local account.
  vm.db.prepare(`INSERT INTO accounts(username,display_name,email,pass_hash,created_at) VALUES('VmUser','VM','vm@x','h',1)`).run();
  vm.repl.backfillIds();
  const vmAccount = vm.db.prepare(`SELECT * FROM accounts WHERE username='VmUser'`).get();
  vm.repl.tx(() => vm.repl.enqueue('account', vmAccount.replication_id, 'upsert',
    vm.repl.payloads.accountPayload(vmAccount)));
  vm.db.prepare(`INSERT INTO rooms(name,creator_id,created_at) VALUES('VmRoom',?,1)`).run(vmAccount.id);
  vm.repl.backfillIds();
  const vmRoom = vm.db.prepare(`SELECT * FROM rooms WHERE name='VmRoom'`).get();
  vm.repl.tx(() => vm.repl.enqueue('room', vmRoom.replication_id, 'upsert',
    vm.repl.payloads.roomPayload(vmRoom)));

  cf.db.prepare(`INSERT INTO accounts(username,display_name,email,pass_hash,created_at) VALUES('CfUser','CF','cf@x','h',1)`).run();
  cf.repl.backfillIds();
  const cfAccount = cf.db.prepare(`SELECT * FROM accounts WHERE username='CfUser'`).get();
  cf.repl.tx(() => cf.repl.enqueue('account', cfAccount.replication_id, 'upsert',
    cf.repl.payloads.accountPayload(cfAccount)));

  const first = await relay.syncOnce();
  assert.equal(first.vmToCf.acked, 2);
  assert.equal(first.cfToVm.acked, 1);
  // Peer rows exist as no-login shadows; no echo events were created.
  const shadow = cf.db.prepare(`SELECT * FROM accounts WHERE username='VmUser'`).get();
  assert.ok(shadow && shadow.pass_hash.startsWith('!'));
  assert.ok(cf.db.prepare(`SELECT * FROM rooms WHERE name='VmRoom'`).get());
  assert.ok(vm.db.prepare(`SELECT * FROM accounts WHERE username='CfUser'`).get());
  assert.equal(vm.repl.status().outboxPending, 0);
  assert.equal(cf.repl.status().outboxPending, 0);

  const second = await relay.syncOnce();
  assert.equal(second.vmToCf.sent + second.cfToVm.sent, 0);
  assert.equal(cf.db.prepare(`SELECT COUNT(*) n FROM accounts WHERE username='VmUser'`).get().n, 1);
});

test('deferred stays pending, then dead-letters without being acked or dropped', async () => {
  // Chat message referencing a thread/account the peer never gets.
  vm.repl.tx(() => vm.repl.enqueue('chat_message', 'vm:999', 'append', {
    threadReplicationId: 'vm:998', accountReplicationId: 'vm:997', body: 'orphan', createdAt: 1,
  }));
  const pass1 = await relay.syncOnce();
  assert.equal(pass1.vmToCf.retryable, 1);
  assert.equal(vm.repl.status().outboxPending, 1);
  await relay.syncOnce(); // attempt 2 = maxAttempts
  const pass3 = await relay.syncOnce();
  assert.equal(pass3.vmToCf.dead, 1);
  assert.equal(pass3.vmToCf.sent, 0);
  // Still pending on the source: dead-letter never acks/drops.
  assert.equal(vm.repl.status().outboxPending, 1);
});

test('lane D: relay auto-probes outbound proof once', async () => {
  // Fresh peers: vm has a cf-origin account, nothing ever delivered.
  const vm2 = peer('vm'); const cf2 = peer('cf');
  vm2.db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
    VALUES(42,'ProbeUser','Probe','p@example.com','!replicated-no-login',1,'cf:42')`).run();
  cf2.db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
    VALUES(42,'ProbeUser','Probe','p@example.com','hash',1,'cf:42')`).run();
  await Promise.all([
    new Promise((r) => vm2.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => cf2.server.listen(0, '127.0.0.1', r)),
  ]);
  try {
    const relay2 = createRelay({
      vmBase: `http://127.0.0.1:${vm2.server.address().port}`,
      cfBase: `http://127.0.0.1:${cf2.server.address().port}`,
token: 'test-token', log: () => {},
    });
    assert.equal(vm2.repl.status().outboundProven, false);
    const r = await relay2.syncOnce();
    assert.equal(r.ok, true);
    assert.equal(vm2.repl.status().outboundProven, true);
    assert.equal(vm2.repl.status().outboxPending, 0);
  } finally { vm2.server.close(); cf2.server.close(); }
});

test('takeover lane A: probe retries after 409 until a cf-origin account exists', async () => {
  // Live failure: first pass 409'd (seeded accounts still vm:<id>),
  // once-per-process latch burned, relay never probed again.
  const vm3 = peer('vm'); const cf3 = peer('cf');
  await Promise.all([
    new Promise((r) => vm3.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => cf3.server.listen(0, '127.0.0.1', r)),
  ]);
  try {
    const relay3 = createRelay({
      vmBase: `http://127.0.0.1:${vm3.server.address().port}`,
      cfBase: `http://127.0.0.1:${cf3.server.address().port}`,
token: 'test' + '-token',
    });
    const first = await relay3.syncOnce(); // probe 409: no cf-origin account yet
    assert.equal(first.ok, true);
    assert.equal(vm3.repl.status().outboundProven, false);
    // CF account adopted later (backfill) — next pass must probe.
    vm3.db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
      VALUES(43,'LateUser','Late','l@example.com','!replicated-no-login',1,'cf:43')`).run();
    cf3.db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
      VALUES(43,'LateUser','Late','l@example.com','hash',1,'cf:43')`).run();
    const second = await relay3.syncOnce();
    assert.equal(second.ok, true);
    assert.equal(vm3.repl.status().outboundProven, true);
    assert.equal(vm3.repl.status().outboxPending, 0);
    // No second probe on later passes.
    await relay3.syncOnce();
    assert.equal(vm3.repl.status().outboxDelivered, 1);
  } finally { vm3.server.close(); cf3.server.close(); }
});
