import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { exportBundle, importSqlite, verifySqlite, postgresSql, checkBundle } from './sync.mjs';
import { verifyPassword, hashScrypt, isScrypt, isPbkdf2, LOCKED } from './password-compat.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flux-sync-'));
// Worker-format hash: PBKDF2-SHA256 100k, saltB64:hashB64
const workerHash = (pw) => { const salt = crypto.randomBytes(16);
  return salt.toString('base64') + ':' +
    crypto.pbkdf2Sync(pw, salt, 100000, 32, 'sha256').toString('base64'); };

function sourceDb(dir) {
  const p = path.join(dir, 'd1.db'); const db = new DatabaseSync(p);
  db.exec(`
  CREATE TABLE account(data TEXT NOT NULL, avatar TEXT,
    account_id INTEGER GENERATED ALWAYS AS (json_extract(data,'$.accountId')) VIRTUAL,
    username_lower TEXT GENERATED ALWAYS AS (lower(json_extract(data,'$.username'))) VIRTUAL);
  CREATE TABLE platform_account(account_id INTEGER, platform INTEGER, platform_id TEXT, linked_at TEXT,
    PRIMARY KEY(platform,platform_id,account_id));
  CREATE TABLE rooms(data TEXT NOT NULL,
    room_id INTEGER GENERATED ALWAYS AS (json_extract(data,'$.RoomId')) VIRTUAL);
  CREATE TABLE interaction(player_id INTEGER, room_id INTEGER, cheered INTEGER DEFAULT 0,
    favorited INTEGER DEFAULT 0, last_visited_at TEXT, PRIMARY KEY(player_id,room_id));
  CREATE TABLE message_thread(chat_thread_id INTEGER PRIMARY KEY, chat_thread_name TEXT,
    latest_message_id INTEGER, created_at TEXT);
  CREATE TABLE thread_member(chat_thread_id INTEGER, player_id INTEGER, last_read_message_id INTEGER,
    snoozed_until TEXT, is_favorited INTEGER DEFAULT 0, PRIMARY KEY(chat_thread_id,player_id));
  CREATE TABLE message(chat_message_id INTEGER PRIMARY KEY, chat_thread_id INTEGER,
    sender_player_id INTEGER, time_sent TEXT, contents TEXT, moderation_state INTEGER DEFAULT 0);
  CREATE TABLE item_wishlist(account_id INTEGER, item_key TEXT, payload TEXT, created_at TEXT,
    PRIMARY KEY(account_id,item_key));
  CREATE TABLE announcement(id INTEGER PRIMARY KEY, announcement_id INTEGER UNIQUE, title TEXT,
    body TEXT, image_name TEXT, link_uri TEXT, link_label TEXT, created_by INTEGER,
    created_at TEXT, expires_at TEXT, target_account_ids TEXT);
  CREATE TABLE flux_photo_visibility(image_id INTEGER PRIMARY KEY, account_id INTEGER,
    visibility TEXT DEFAULT 'private', updated_at INTEGER);
  CREATE TABLE image(data TEXT NOT NULL,
    id INTEGER GENERATED ALWAYS AS (json_extract(data,'$.Id')) VIRTUAL,
    image_name TEXT GENERATED ALWAYS AS (json_extract(data,'$.ImageName')) VIRTUAL,
    player_id INTEGER GENERATED ALWAYS AS (json_extract(data,'$.PlayerId')) VIRTUAL,
    room_id INTEGER GENERATED ALWAYS AS (json_extract(data,'$.RoomId')) VIRTUAL);
  CREATE TABLE image_interaction(player_id INTEGER, saved_image_id INTEGER,
    cheered INTEGER DEFAULT 0, created_at TEXT, PRIMARY KEY(player_id,saved_image_id));
  CREATE TABLE catalog(item_key TEXT PRIMARY KEY, kind TEXT, friendly_name TEXT, tooltip TEXT,
    rarity INTEGER DEFAULT 0, platform_mask INTEGER DEFAULT -1, thumbnail_image TEXT,
    avatar_item_type INTEGER, avatar_item_id INTEGER, is_base_avatar_item INTEGER,
    tag_list TEXT, created_at TEXT, prefab_name TEXT, unlocked_level INTEGER, catalog_id INTEGER);
  CREATE TABLE store_items(id TEXT PRIMARY KEY, name TEXT, price_tokens INTEGER, payload TEXT);
  CREATE TABLE refresh_tokens(token_hash TEXT PRIMARY KEY, account_id INTEGER);`);
  const acct = (o) => db.prepare('INSERT INTO account(data,avatar) VALUES(?,?)')
    .run(JSON.stringify(o), o.avatar ?? null);
  acct({ accountId: 7, username: 'Ripo6000', displayName: 'Ripo', email: 'a@b.c',
    passwordHash: workerHash('hunter2'), createdAt: '2026-12-20T12:00:00Z', hasPlus: true, birthday: '2000-01-01' });
  acct({ accountId: 9, username: 'PlatformOnly', displayName: 'Plat', createdAt: '2026-12-21T00:00:00Z' }); // no password/email
  db.prepare('INSERT INTO platform_account VALUES(?,?,?,?)').run(9, 0, '76561198000000000', '2026-12-21');
  db.prepare('INSERT INTO rooms(data) VALUES(?)').run(JSON.stringify({ RoomId: 42, Name: "O'Brien Room",
    Description: 'd', CreatorAccountId: 7, Accessibility: 1, ImageName: 'r.jpg',
    CreatedAt: '2026-12-20T13:00:00Z', Stats: { VisitCount: 123, FavoriteCount: 1 }, SubRooms: [{ SubRoomId: 1 }] }));
  db.prepare('INSERT INTO interaction VALUES(7,42,1,1,?)').run('2026-12-22');
  db.prepare('INSERT INTO message_thread VALUES(5,NULL,99,?)').run('2026-12-20T14:00:00Z');
  db.prepare('INSERT INTO thread_member VALUES(5,7,99,NULL,1),(5,9,NULL,NULL,0)').run();
  db.prepare('INSERT INTO message VALUES(99,5,7,?,?,0)')
    .run('2026-12-20T14:01:00Z', JSON.stringify({ Type: 0, Version: 1, Data: 'hi there' }));
  db.prepare('INSERT INTO item_wishlist VALUES(7,?,?,?)').run('AvatarItemId:x1', '{"AvatarItemId":"x1"}', '2026-12-22');
  db.prepare('INSERT INTO announcement VALUES(1,100000001,?,?,?,?,?,0,?,NULL,NULL)')
    .run("It's live", 'body', '', '', '', '2026-12-20');
  db.prepare('INSERT INTO image(data) VALUES(?)').run(JSON.stringify({ Id: 8100, Type: 1,
    Accessibility: 1, AccessibilityLocked: false, ImageName: 'photo8100.jpg',
    Description: 'synthetic photo', PlayerId: 7, TaggedPlayerIds: [9], RoomId: 42,
    PlayerEventId: null, CreatedAt: '2026-12-20T15:00:00Z', CheerCount: 1, CommentCount: 0 }));
  db.prepare('INSERT INTO image(data) VALUES(?)').run(JSON.stringify({ Id: 8101, Type: 1,
    ImageName: 'photo8101.jpg', PlayerId: 9, RoomId: null, CreatedAt: '2026-12-21T15:00:00Z' }));
  db.prepare("INSERT INTO image_interaction VALUES(9,8100,1,'2026-12-21')").run();
  db.prepare("INSERT INTO flux_photo_visibility VALUES(8100,7,'public',?)").run(1766000000000);
  db.prepare('INSERT INTO catalog VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'hat-guid-1', 'avatar', "O'Brien Hat", null, 2, -1, 'hat.png', 1, 9503, 0,
    '["hats"]', '2026-12-01', null, null, 10000);
  db.prepare('INSERT INTO catalog(item_key,kind,friendly_name) VALUES(?,?,?)')
    .run('skin-guid-2', 'skin', 'Neon Skin'); // sparse row: defaults/nulls must survive
  db.prepare('INSERT INTO store_items VALUES(?,?,?,?)')
    .run('hat1', 'Test Hat', 100, '{"id":"hat1"}');
  db.prepare('INSERT INTO refresh_tokens VALUES(?,7)').run('should-never-export');
  db.close(); return p;
}
const kv = { 'player:7': JSON.stringify({ volume: 0.5 }), 'other:key': 'x' };

test('export->import preserves ids, blobs, password; idempotent re-import', () => {
  const dir = tmp(); const bundle = exportBundle(sourceDb(dir), kv);
  assert.equal(bundle.manifest.counts.account, 2);
  assert.equal(bundle.manifest.counts.image, 2);
  assert.equal(bundle.manifest.counts.image_interaction, 1);
  assert.equal(bundle.manifest.counts.flux_photo_visibility, 1);
  assert.equal(bundle.manifest.counts.catalog, 2);
  assert.equal(bundle.manifest.counts.store_items, 1);
  assert.equal(bundle.manifest.counts.message, 1);
  assert.ok(!JSON.stringify(bundle).includes('should-never-export'), 'refresh tokens excluded');
  const target = path.join(dir, 'vm.db');
  const s1 = importSqlite(bundle, target);
  assert.equal(s1.accounts.inserted, 2); assert.equal(s1.rooms.inserted, 1);
  assert.equal(s1.image.inserted, 2); assert.equal(s1.image_interaction.inserted, 1);
  assert.equal(s1.flux_photo_visibility.inserted, 1); assert.equal(s1.catalog.inserted, 2);
  assert.equal(s1.store_items.inserted, 1); assert.equal(s1.chat_messages.inserted, 1);
  const db = new DatabaseSync(target, { readOnly: true });
  const a = db.prepare('SELECT * FROM accounts WHERE id=7').get();
  assert.equal(a.username, 'Ripo6000');
  assert.deepEqual(verifyPassword('hunter2', a.pass_hash), { ok: true, needsRehash: true });
  assert.equal(verifyPassword('wrong', a.pass_hash).ok, false);
  const plat = db.prepare('SELECT * FROM accounts WHERE id=9').get();
  assert.equal(plat.pass_hash, LOCKED); assert.equal(plat.email, '');
  assert.equal(JSON.parse(db.prepare('SELECT data FROM account_blob WHERE account_id=7').get().data).hasPlus, true);
  assert.equal(db.prepare('SELECT visits FROM rooms WHERE id=42').get().visits, 123);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM room_favorites').get().n, 1);
  assert.equal(db.prepare('SELECT body FROM chat_messages WHERE id=99').get().body, 'hi there');
  assert.match(db.prepare('SELECT contents FROM chat_message_raw WHERE message_id=99').get().contents, /"Data"/);
  assert.equal(db.prepare('SELECT last_read_message_id FROM chat_member_state WHERE thread_id=5 AND account_id=7').get().last_read_message_id, 99);
  assert.equal(JSON.parse(db.prepare('SELECT settings_json FROM player_settings WHERE account_id=7').get().settings_json).volume, 0.5);
  const img = db.prepare('SELECT * FROM image WHERE id=8100').get();
  assert.equal(img.image_name, 'photo8100.jpg'); assert.equal(img.player_id, 7); assert.equal(img.room_id, 42);
  assert.deepEqual(JSON.parse(img.data).TaggedPlayerIds, [9]); // full SavedImage blob preserved
  assert.equal(db.prepare('SELECT cheered FROM image_interaction WHERE player_id=9 AND saved_image_id=8100').get().cheered, 1);
  assert.equal(db.prepare('SELECT visibility FROM flux_photo_visibility WHERE image_id=8100').get().visibility, 'public');
  assert.equal(db.prepare("SELECT friendly_name FROM catalog WHERE item_key='hat-guid-1'").get().friendly_name, "O'Brien Hat");
  assert.equal(db.prepare("SELECT catalog_id FROM catalog WHERE item_key='skin-guid-2'").get().catalog_id, null);
  assert.equal(db.prepare("SELECT price_tokens FROM store_items WHERE id='hat1'").get().price_tokens, 100);
  db.close();
  const s2 = importSqlite(bundle, target);
  for (const [t, s] of Object.entries(s2)) assert.equal(s.inserted + s.updated, 0, `${t} not idempotent`);
  assert.equal(verifySqlite(bundle, target).ok, true);
});

test('rehash-on-login survives re-sync (no downgrade to PBKDF2)', () => {
  const dir = tmp(); const bundle = exportBundle(sourceDb(dir), kv);
  const target = path.join(dir, 'vm.db'); importSqlite(bundle, target);
  const db = new DatabaseSync(target);
  db.prepare('UPDATE accounts SET pass_hash=? WHERE id=7').run(hashScrypt('hunter2')); db.close();
  importSqlite(bundle, target);
  const db2 = new DatabaseSync(target, { readOnly: true });
  const h = db2.prepare('SELECT pass_hash FROM accounts WHERE id=7').get().pass_hash; db2.close();
  assert.deepEqual(verifyPassword('hunter2', h), { ok: true, needsRehash: false });
  assert.equal(verifySqlite(bundle, target).ok, true);
});

test('username conflict vs target aborts whole import', () => {
  const dir = tmp(); const bundle = exportBundle(sourceDb(dir), kv);
  const target = path.join(dir, 'vm.db');
  const db = new DatabaseSync(target);
  db.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY, username TEXT COLLATE NOCASE UNIQUE,
    display_name TEXT, email TEXT, pass_hash TEXT, created_at INTEGER);
    INSERT INTO accounts VALUES(999,'ripo6000','Squatter','',?,0)`); db.close();
  assert.throws(() => importSqlite(bundle, target), /aborted/);
  const db2 = new DatabaseSync(target, { readOnly: true });
  assert.equal(db2.prepare('SELECT COUNT(*) n FROM accounts').get().n, 1); db2.close();
});

test('tampered bundle rejected; delta update applies only changed rows', () => {
  const dir = tmp(); const src = sourceDb(dir);
  const bundle = exportBundle(src, kv);
  const bad = structuredClone(bundle); bad.tables.account[0].data = '{"accountId":7,"username":"Evil"}';
  assert.throws(() => checkBundle(bad), /checksum/);
  const target = path.join(dir, 'vm.db'); importSqlite(bundle, target);
  const db = new DatabaseSync(src);
  db.prepare("UPDATE message SET contents=? WHERE chat_message_id=99")
    .run(JSON.stringify({ Type: 0, Data: 'edited' })); db.close();
  const s = importSqlite(exportBundle(src, kv), target);
  assert.equal(s.chat_messages.updated, 1); assert.equal(s.accounts.updated, 0);
});

test('prune off by default; prune never deletes accounts', () => {
  const dir = tmp(); const bundle = exportBundle(sourceDb(dir), kv);
  const target = path.join(dir, 'vm.db'); importSqlite(bundle, target);
  const empty = structuredClone(bundle);
  for (const t of Object.keys(empty.tables)) empty.tables[t] = [];
  empty.kv = {};
  // rebuild manifest honestly for the empty snapshot
  const dir2 = tmp(); const p = path.join(dir2, 'empty.db');
  const edb = new DatabaseSync(p); edb.exec('CREATE TABLE account(data TEXT, avatar TEXT)'); edb.close();
  const emptyBundle = exportBundle(p, {});
  importSqlite(emptyBundle, target); // no prune: nothing deleted
  let db = new DatabaseSync(target, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rooms').get().n, 1); db.close();
  const s = importSqlite(emptyBundle, target, { prune: true });
  assert.equal(s.rooms.pruned, 1); assert.equal(s.accounts.pruned, 0);
  db = new DatabaseSync(target, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM accounts').get().n, 2); db.close();
});

test('postgres SQL: upserts, escaping, pass_hash downgrade guard', () => {
  const dir = tmp(); const sql = postgresSql(exportBundle(sourceDb(dir), kv));
  assert.match(sql, /BEGIN;[\s\S]*COMMIT;/);
  assert.match(sql, /O''Brien Room/); assert.match(sql, /It''s live/);
  assert.match(sql, /ON CONFLICT \(id\) DO UPDATE/);
  assert.match(sql, /CASE WHEN accounts\.pass_hash/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS image \(/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS catalog \(/);
  assert.match(sql, /O''Brien Hat/);
  assert.ok(!sql.includes('should-never-export'));
});

test('login proof: imported PBKDF2 account logs into vm-server and rehashes to scrypt', async () => {
  const dir = tmp(); const bundle = exportBundle(sourceDb(dir), kv);
  const target = path.join(dir, 'vm.db'); importSqlite(bundle, target);
  const before = new DatabaseSync(target, { readOnly: true });
  assert.ok(isPbkdf2(before.prepare('SELECT pass_hash FROM accounts WHERE id=7').get().pass_hash),
    'imported hash is wrapped PBKDF2'); before.close();

  const PORT = 18799, BASE = `http://127.0.0.1:${PORT}`;
  const proc = spawn(process.execPath,
    [new URL('./server.mjs', import.meta.url).pathname],
    { env: { ...process.env, PORT, DB_PATH: target, SEED_PATH: path.join(dir, 'no-seed.json') },
      stdio: ['ignore', 'pipe', 'pipe'] });
  const login = async (password) => {
    const r = await fetch(BASE + '/fluxsocial/login', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Ripo6000', password }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch {}
      if (!up) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(up, 'vm-server started on imported DB');
    assert.equal((await login('wrong-password')).status, 401);
    const ok1 = await login('hunter2'); // worker PBKDF2 password, no reset
    assert.equal(ok1.status, 200); assert.equal(ok1.body.success, true);
    assert.equal(ok1.body.account.accountId, 7); assert.ok(ok1.body.token);
    const mid = new DatabaseSync(target, { readOnly: true });
    const h = mid.prepare('SELECT pass_hash FROM accounts WHERE id=7').get().pass_hash; mid.close();
    assert.ok(isScrypt(h), 'pass_hash rehashed PBKDF2 -> scrypt after first login');
    assert.deepEqual(verifyPassword('hunter2', h), { ok: true, needsRehash: false });
    assert.equal((await login('hunter2')).status, 200); // scrypt path still logs in
    assert.equal((await login('wrong-password')).status, 401);
  } finally { proc.kill(); }
  // Re-sync after the rehash must not downgrade back to PBKDF2.
  importSqlite(bundle, target);
  const after = new DatabaseSync(target, { readOnly: true });
  assert.ok(isScrypt(after.prepare('SELECT pass_hash FROM accounts WHERE id=7').get().pass_hash));
  after.close();
  assert.equal(verifySqlite(bundle, target).ok, true);
});
