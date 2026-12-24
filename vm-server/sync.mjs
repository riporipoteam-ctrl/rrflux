#!/usr/bin/env node
// Flux Rec data sync: Cloudflare D1/KV (+DO inventory) -> CMO/vm-server
// SQLite or Postgres. Zero dependencies, Node >=22.5 (node:sqlite).
//
//   node sync.mjs export --from-sqlite d1-export.db [--kv kv.json] --out bundle.json
//   node sync.mjs import --bundle bundle.json --to-sqlite flux-vm.db [--dry-run] [--prune]
//   node sync.mjs verify --bundle bundle.json --to-sqlite flux-vm.db
//   node sync.mjs export-postgres --bundle bundle.json --out import.sql
//   node sync.mjs inspect --bundle bundle.json
//
// Safety properties (see PLAN.md):
//  - IDs preserved verbatim (accounts, rooms, threads, messages).
//  - Full account/room JSON blobs preserved alongside the vm-server
//    projection, so fields the VM schema does not model are not lost.
//  - Password hashes carried over wrapped (PBKDF2) for dual-verify +
//    rehash on login; platform-only accounts get a locked placeholder.
//  - Idempotent: re-importing the same bundle reports all-unchanged.
//  - Identity conflicts (same username, different id) abort the whole
//    transaction. Nothing is pruned unless --prune, and accounts are
//    never pruned. Sessions/refresh/link-codes/presence never exported.
//  - Bundles contain password hashes, emails and IPs: written 0600,
//    never logged. Treat like a database backup.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { wrapWorkerHash, isScrypt, isPbkdf2, LOCKED } from './password-compat.mjs';

export const SOURCE_TABLES = ['account', 'platform_account', 'flux_social_links',
  'flux_social_privacy', 'flux_photo_visibility', 'rooms', 'interaction',
  'message_thread', 'thread_member', 'message', 'item_wishlist',
  'announcement', 'store_items',
  // photos metadata (img worker): SavedImage JSON blob + per-player cheers.
  // Image BYTES live in R2/object storage and are NOT in D1 -- metadata only.
  'image', 'image_interaction',
  // store catalogue (econ worker): the D1 store table. vm-server shop reads
  // store_items (seed shape, no D1 source); catalog is preserved verbatim
  // here -- it carries no token price, so no store_items rows are invented.
  'catalog'];
export const EXCLUDED = ['refresh_tokens', 'flux_link_codes', 'flux_exchange_attempts',
  'sessions', 'presence', 'commands']; // ephemeral / single-use / rotated: never migrate

// Target schema = vm-server tables (verbatim column names) + preservation
// tables (additive; vm-server CREATE TABLE IF NOT EXISTS leaves them alone).
export const TARGET = {
  accounts:        { pk: ['id'], cols: ['id','username','display_name','email','pass_hash','created_at'] },
  account_blob:    { pk: ['account_id'], cols: ['account_id','data','avatar'] },
  platform_account:{ pk: ['platform','platform_id','account_id'], cols: ['account_id','platform','platform_id','linked_at'] },
  flux_social_links:{ pk: ['account_id'], cols: ['account_id','session_hash','created_at','last_used_at','expires_at'] },
  flux_social_privacy:{ pk: ['account_id'], cols: ['account_id','show_profile','show_rooms','show_photos','show_inventions','updated_at'] },
  flux_photo_visibility:{ pk: ['image_id'], cols: ['image_id','account_id','visibility','updated_at'] },
  rooms:           { pk: ['id'], cols: ['id','name','description','creator_id','accessibility','visits','image_name','created_at','scene_location','data_blob','max_capacity'] },
  room_blob:       { pk: ['room_id'], cols: ['room_id','data'] },
  interaction:     { pk: ['player_id','room_id'], cols: ['player_id','room_id','cheered','favorited','last_visited_at'] },
  room_favorites:  { pk: ['account_id','room_id'], cols: ['account_id','room_id'] },
  chat_threads:    { pk: ['id'], cols: ['id','name','created_by','created_at'] },
  chat_members:    { pk: ['thread_id','account_id'], cols: ['thread_id','account_id'] },
  chat_member_state:{ pk: ['thread_id','account_id'], cols: ['thread_id','account_id','last_read_message_id','snoozed_until','is_favorited'] },
  chat_messages:   { pk: ['id'], cols: ['id','thread_id','account_id','body','created_at'] },
  chat_message_raw:{ pk: ['message_id'], cols: ['message_id','contents','moderation_state','time_sent'] },
  item_wishlist:   { pk: ['account_id','item_key'], cols: ['account_id','item_key','payload','created_at'] },
  announcement:    { pk: ['id'], cols: ['id','announcement_id','title','body','image_name','link_uri','link_label','created_by','created_at','expires_at','target_account_ids'] },
  store_items:     { pk: ['id'], cols: ['id','name','price_tokens','payload'] },
  image:           { pk: ['id'], cols: ['id','image_name','player_id','room_id','data'] },
  image_interaction:{ pk: ['player_id','saved_image_id'], cols: ['player_id','saved_image_id','cheered','created_at'] },
  catalog:         { pk: ['item_key'], cols: ['item_key','kind','friendly_name','tooltip','rarity',
                     'platform_mask','thumbnail_image','avatar_item_type','avatar_item_id',
                     'is_base_avatar_item','tag_list','created_at','prefab_name','unlocked_level','catalog_id'] },
  player_settings: { pk: ['account_id'], cols: ['account_id','settings_json','updated_at'] },
};
const NEVER_PRUNE = new Set(['accounts', 'account_blob', 'platform_account']);

const stable = (v) => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : v && typeof v === 'object'
    ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v ?? null);
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tableHash = (rows) => sha256(rows.map(stable).sort().join('\n'));
const ms = (v, fallback = 0) => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) ? Math.trunc(n) : fallback; };
const parseJson = (s, dflt) => { try { return JSON.parse(s); } catch { return dflt; } };

// ---------- export ----------
export function exportBundle(dbPath, kv = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const tables = {}, counts = {}, hashes = {};
  for (const t of SOURCE_TABLES) {
    // Generated columns (account_id, room_id, ...) are recomputed on the
    // target side from the blob; exporting them would also break re-import
    // into a table that defines them GENERATED. Select stored columns only.
    tables[t] = present.has(t)
      ? db.prepare(`SELECT * FROM "${t}"`).all().map(r => ({ ...r }))
      : [];
    counts[t] = tables[t].length; hashes[t] = tableHash(tables[t]);
  }
  db.close();
  const kvNorm = normalizeKv(kv);
  counts.kv = Object.keys(kvNorm).length; hashes.kv = tableHash(Object.entries(kvNorm));
  return { format: 'flux-sync-bundle', version: 1, createdAt: new Date().toISOString(),
    sensitive: 'contains password hashes, emails, IPs - handle as a DB backup',
    excluded: EXCLUDED, tables, kv: kvNorm, manifest: { counts, sha256: hashes } };
}

export function normalizeKv(kv) {
  const out = {};
  const put = (k, v) => { if (typeof k === 'string') out[k] = typeof v === 'string' ? v : JSON.stringify(v ?? null); };
  if (Array.isArray(kv)) for (const e of kv) put(e.key ?? e.name, e.value);
  else if (kv && Array.isArray(kv.keys)) for (const e of kv.keys) put(e.key ?? e.name, e.value);
  else if (kv && typeof kv === 'object') for (const [k, v] of Object.entries(kv)) put(k, v);
  return out;
}

export function checkBundle(bundle) {
  if (bundle?.format !== 'flux-sync-bundle' || bundle.version !== 1)
    throw new Error('not a flux-sync-bundle v1');
  for (const t of SOURCE_TABLES) {
    // Bundles exported before image/catalog joined SOURCE_TABLES have no
    // manifest entry for them: accept as empty, still checksum the rest.
    if (bundle.manifest.sha256[t] === undefined && bundle.tables?.[t] === undefined) continue;
    if (tableHash(bundle.tables?.[t] ?? []) !== bundle.manifest.sha256[t])
      throw new Error(`bundle checksum mismatch: ${t} (tampered or truncated export)`);
  }
  if (tableHash(Object.entries(bundle.kv ?? {})) !== bundle.manifest.sha256.kv)
    throw new Error('bundle checksum mismatch: kv');
  return bundle;
}

// ---------- transform: source rows -> target rows (pure, testable) ----------
export function transform(bundle) {
  const T = bundle.tables, out = Object.fromEntries(Object.keys(TARGET).map(k => [k, []]));
  const conflicts = [];

  const seenNames = new Map();
  for (const row of T.account ?? []) {
    const a = parseJson(row.data, null);
    if (!a || !Number.isInteger(a.accountId) || !a.username) { conflicts.push(`account row without accountId/username`); continue; }
    const lower = String(a.username).toLowerCase();
    if (seenNames.has(lower) && seenNames.get(lower) !== a.accountId)
      conflicts.push(`username "${a.username}" claimed by ids ${seenNames.get(lower)} and ${a.accountId}`);
    seenNames.set(lower, a.accountId);
    out.accounts.push({ id: a.accountId, username: String(a.username),
      display_name: String(a.displayName || a.username), email: String(a.email || ''),
      pass_hash: wrapWorkerHash(a.passwordHash), created_at: ms(a.createdAt) });
    out.account_blob.push({ account_id: a.accountId, data: row.data, avatar: row.avatar ?? null });
  }
  for (const r of T.platform_account ?? []) out.platform_account.push(
    { account_id: r.account_id, platform: r.platform, platform_id: String(r.platform_id), linked_at: r.linked_at });
  for (const r of T.flux_social_links ?? []) out.flux_social_links.push({ ...pick(r, TARGET.flux_social_links.cols) });
  for (const r of T.flux_social_privacy ?? []) out.flux_social_privacy.push(
    { account_id: r.account_id, show_profile: r.show_profile ?? 1, show_rooms: r.show_rooms ?? 1,
      show_photos: r.show_photos ?? 1, show_inventions: r.show_inventions ?? 1, updated_at: r.updated_at ?? 0 });
  for (const r of T.flux_photo_visibility ?? []) out.flux_photo_visibility.push({ ...pick(r, TARGET.flux_photo_visibility.cols) });

  for (const row of T.rooms ?? []) {
    const r = parseJson(row.data, null);
    if (!r || !Number.isInteger(r.RoomId)) { conflicts.push('room row without RoomId'); continue; }
    const sub = Array.isArray(r.SubRooms) ? r.SubRooms[0] : null;
    out.rooms.push({ id: r.RoomId, name: String(r.Name || 'Room'), description: String(r.Description || ''),
      creator_id: r.CreatorAccountId ?? 0, accessibility: r.Accessibility ?? 1,
      visits: r.Stats?.VisitCount ?? r.Stats?.VisitorCount ?? 0,
      image_name: String(r.ImageName || ''), created_at: ms(r.CreatedAt),
      // Scene fields matchmaking needs (empty location = client rejects join).
      scene_location: String(sub?.UnitySceneId || ''),
      data_blob: String(sub?.CurrentSave?.DataBlob || sub?.DataBlob || ''),
      max_capacity: typeof sub?.MaxPlayers === 'number' && sub.MaxPlayers > 0 ? sub.MaxPlayers : 4 });
    out.room_blob.push({ room_id: r.RoomId, data: row.data });
  }
  for (const r of T.interaction ?? []) {
    out.interaction.push({ ...pick(r, TARGET.interaction.cols) });
    if (r.favorited) out.room_favorites.push({ account_id: r.player_id, room_id: r.room_id });
  }

  const membersByThread = new Map();
  for (const m of T.thread_member ?? []) {
    if (!membersByThread.has(m.chat_thread_id)) membersByThread.set(m.chat_thread_id, []);
    membersByThread.get(m.chat_thread_id).push(m.player_id);
    out.chat_members.push({ thread_id: m.chat_thread_id, account_id: m.player_id });
    out.chat_member_state.push({ thread_id: m.chat_thread_id, account_id: m.player_id,
      last_read_message_id: m.last_read_message_id ?? null, snoozed_until: m.snoozed_until ?? null,
      is_favorited: m.is_favorited ?? 0 });
  }
  for (const t of T.message_thread ?? []) out.chat_threads.push({ id: t.chat_thread_id,
    name: t.chat_thread_name || '', created_by: Math.min(...(membersByThread.get(t.chat_thread_id) ?? [0])),
    created_at: ms(t.created_at) });
  for (const m of T.message ?? []) {
    const env = parseJson(m.contents, null);
    out.chat_messages.push({ id: m.chat_message_id, thread_id: m.chat_thread_id,
      account_id: m.sender_player_id,
      body: typeof env?.Data === 'string' ? env.Data : String(m.contents ?? ''),
      created_at: ms(m.time_sent) });
    out.chat_message_raw.push({ message_id: m.chat_message_id, contents: m.contents,
      moderation_state: m.moderation_state ?? 0, time_sent: m.time_sent });
  }

  for (const r of T.item_wishlist ?? []) out.item_wishlist.push({ ...pick(r, TARGET.item_wishlist.cols) });
  let annSeq = 0;
  for (const r of [...(T.announcement ?? [])].sort((a, b) => a.announcement_id - b.announcement_id))
    out.announcement.push({ id: r.id ?? ++annSeq, announcement_id: r.announcement_id, title: r.title,
      body: r.body, image_name: r.image_name ?? null, link_uri: r.link_uri ?? null,
      link_label: r.link_label ?? null, created_by: r.created_by ?? 0,
      created_at: r.created_at, expires_at: r.expires_at ?? null,
      target_account_ids: r.target_account_ids ?? null });
  for (const r of T.store_items ?? []) out.store_items.push(
    { id: String(r.id), name: String(r.name || r.id), price_tokens: r.price_tokens ?? r.priceTokens ?? 0,
      payload: typeof r.payload === 'string' ? r.payload : JSON.stringify(r) });

  for (const row of T.image ?? []) {
    const im = parseJson(row.data, null);
    if (!im || !Number.isInteger(im.Id)) { conflicts.push('image row without Id'); continue; }
    out.image.push({ id: im.Id, image_name: String(im.ImageName || ''),
      player_id: im.PlayerId ?? null, room_id: im.RoomId ?? null, data: row.data });
  }
  for (const r of T.image_interaction ?? []) out.image_interaction.push(
    { player_id: r.player_id, saved_image_id: r.saved_image_id,
      cheered: r.cheered ?? 0, created_at: r.created_at ?? null });
  // pick() fills NULL for cols an older D1 lacks (e.g. catalog_id pre-0016).
  for (const r of T.catalog ?? []) out.catalog.push({ ...pick(r, TARGET.catalog.cols) });

  for (const [key, value] of Object.entries(bundle.kv ?? {})) {
    const m = /^player:(\d+)$/.exec(key);
    if (m) out.player_settings.push({ account_id: Number(m[1]),
      settings_json: typeof value === 'string' ? value : JSON.stringify(value), updated_at: 0 });
    // Non-player KV keys are not guessed at: reported by inspect, left on CF.
  }
  return { rows: out, conflicts };
}
const pick = (r, cols) => Object.fromEntries(cols.map(c => [c, r[c] ?? null]));

// ---------- SQLite target ----------
const SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '',
  creator_id INTEGER NOT NULL, accessibility INTEGER DEFAULT 1, visits INTEGER DEFAULT 0, image_name TEXT DEFAULT '',
  created_at INTEGER NOT NULL, scene_location TEXT DEFAULT '', data_blob TEXT DEFAULT '',
  max_capacity INTEGER DEFAULT 4);
CREATE TABLE IF NOT EXISTS room_favorites(account_id INTEGER NOT NULL, room_id INTEGER NOT NULL, PRIMARY KEY(account_id, room_id));
CREATE TABLE IF NOT EXISTS chat_threads(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT DEFAULT '', created_by INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat_members(thread_id INTEGER NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY(thread_id, account_id));
CREATE TABLE IF NOT EXISTS chat_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_msg_thread ON chat_messages(thread_id, id);
CREATE TABLE IF NOT EXISTS item_wishlist(account_id INTEGER NOT NULL, item_key TEXT NOT NULL, payload TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY(account_id, item_key));
CREATE TABLE IF NOT EXISTS store_items(id TEXT PRIMARY KEY, name TEXT NOT NULL, price_tokens INTEGER DEFAULT 0, payload TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS announcement(id INTEGER PRIMARY KEY AUTOINCREMENT, announcement_id INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL, body TEXT NOT NULL, image_name TEXT, link_uri TEXT, link_label TEXT,
  created_by INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT, target_account_ids TEXT);
CREATE TABLE IF NOT EXISTS account_blob(account_id INTEGER PRIMARY KEY, data TEXT NOT NULL, avatar TEXT);
CREATE TABLE IF NOT EXISTS room_blob(room_id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS platform_account(account_id INTEGER NOT NULL, platform INTEGER NOT NULL,
  platform_id TEXT NOT NULL, linked_at TEXT NOT NULL, PRIMARY KEY(platform, platform_id, account_id));
CREATE TABLE IF NOT EXISTS flux_social_links(account_id INTEGER PRIMARY KEY, session_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS flux_social_privacy(account_id INTEGER PRIMARY KEY, show_profile INTEGER NOT NULL DEFAULT 1,
  show_rooms INTEGER NOT NULL DEFAULT 1, show_photos INTEGER NOT NULL DEFAULT 1,
  show_inventions INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS flux_photo_visibility(image_id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS interaction(player_id INTEGER NOT NULL, room_id INTEGER NOT NULL,
  cheered INTEGER NOT NULL DEFAULT 0, favorited INTEGER NOT NULL DEFAULT 0, last_visited_at TEXT,
  PRIMARY KEY(player_id, room_id));
CREATE TABLE IF NOT EXISTS chat_member_state(thread_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
  last_read_message_id INTEGER, snoozed_until TEXT, is_favorited INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(thread_id, account_id));
CREATE TABLE IF NOT EXISTS chat_message_raw(message_id INTEGER PRIMARY KEY, contents TEXT NOT NULL,
  moderation_state INTEGER NOT NULL DEFAULT 0, time_sent TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS image(id INTEGER PRIMARY KEY, image_name TEXT DEFAULT '',
  player_id INTEGER, room_id INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_image_player ON image(player_id);
CREATE INDEX IF NOT EXISTS idx_image_room ON image(room_id);
CREATE TABLE IF NOT EXISTS image_interaction(player_id INTEGER NOT NULL, saved_image_id INTEGER NOT NULL,
  cheered INTEGER NOT NULL DEFAULT 0, created_at TEXT, PRIMARY KEY(player_id, saved_image_id));
CREATE TABLE IF NOT EXISTS catalog(item_key TEXT PRIMARY KEY, kind TEXT NOT NULL, friendly_name TEXT NOT NULL,
  tooltip TEXT, rarity INTEGER NOT NULL DEFAULT 0, platform_mask INTEGER NOT NULL DEFAULT -1,
  thumbnail_image TEXT, avatar_item_type INTEGER, avatar_item_id INTEGER, is_base_avatar_item INTEGER,
  tag_list TEXT, created_at TEXT, prefab_name TEXT, unlocked_level INTEGER, catalog_id INTEGER);
CREATE TABLE IF NOT EXISTS player_settings(account_id INTEGER PRIMARY KEY, settings_json TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sync_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`;

export function importSqlite(bundle, dbPath, { dryRun = false, prune = false } = {}) {
  checkBundle(bundle);
  const { rows, conflicts } = transform(bundle);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(SQLITE_DDL);
    // Additive scene columns for targets created before matchmaking parity.
    { const cols = db.prepare('PRAGMA table_info(rooms)').all().map(r => r.name);
      for (const [c, ddl] of [['scene_location',"TEXT DEFAULT ''"],['data_blob',"TEXT DEFAULT ''"],
          ['max_capacity','INTEGER DEFAULT 4']])
        if (!cols.includes(c)) db.exec(`ALTER TABLE rooms ADD COLUMN ${c} ${ddl}`); }
    // Identity guard vs existing target: same username, different id = abort.
    const existing = db.prepare('SELECT id, username, pass_hash FROM accounts').all();
    const byName = new Map(existing.map(a => [a.username.toLowerCase(), a]));
    for (const a of rows.accounts) {
      const clash = byName.get(a.username.toLowerCase());
      if (clash && clash.id !== a.id)
        conflicts.push(`username "${a.username}" exists on target as id ${clash.id}, bundle says ${a.id}`);
    }
    if (conflicts.length) throw new Error('import aborted, no changes: ' + conflicts.join('; '));

    const stats = {};
    db.exec('BEGIN');
    try {
      for (const [table, spec] of Object.entries(TARGET)) {
        const cur = new Map(db.prepare(`SELECT ${spec.cols.join(',')} FROM "${table}"`).all()
          .map(r => [spec.pk.map(c => r[c]).join('\0'), r]));
        const upsert = db.prepare(`INSERT INTO "${table}"(${spec.cols.join(',')})
          VALUES(${spec.cols.map(() => '?').join(',')})
          ON CONFLICT(${spec.pk.join(',')}) DO UPDATE SET
          ${spec.cols.filter(c => !spec.pk.includes(c)).map(c => `${c}=excluded.${c}`).join(',') || spec.pk[0] + '=' + spec.pk[0]}`);
        let ins = 0, upd = 0, same = 0;
        const seen = new Set();
        for (const row of rows[table]) {
          const key = spec.pk.map(c => row[c]).join('\0'); seen.add(key);
          const prev = cur.get(key);
          const next = { ...row };
          // Never downgrade a rehashed scrypt (or a locally-set password)
          // back to the imported PBKDF2/locked placeholder on re-sync.
          if (table === 'accounts' && prev && isScrypt(prev.pass_hash) &&
              (isPbkdf2(next.pass_hash) || next.pass_hash === LOCKED))
            next.pass_hash = prev.pass_hash;
          if (!prev) { upsert.run(...spec.cols.map(c => next[c] ?? null)); ins++; }
          else if (stable(pick(prev, spec.cols)) !== stable(pick(next, spec.cols))) {
            upsert.run(...spec.cols.map(c => next[c] ?? null)); upd++;
          } else same++;
        }
        let pruned = 0;
        if (prune && !NEVER_PRUNE.has(table)) {
          const del = db.prepare(`DELETE FROM "${table}" WHERE ${spec.pk.map(c => `${c}=?`).join(' AND ')}`);
          for (const [key, prev] of cur) if (!seen.has(key)) { del.run(...spec.pk.map(c => prev[c])); pruned++; }
        }
        stats[table] = { inserted: ins, updated: upd, unchanged: same, pruned };
      }
      db.prepare(`INSERT INTO sync_meta VALUES('last_import',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .run(JSON.stringify({ at: new Date().toISOString(), bundleCreatedAt: bundle.createdAt,
          counts: bundle.manifest.counts }));
      db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return stats;
  } finally { db.close(); }
}

export function verifySqlite(bundle, dbPath) {
  checkBundle(bundle);
  const { rows } = transform(bundle);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const report = {}, problems = [];
  try {
    for (const [table, spec] of Object.entries(TARGET)) {
      let actual = [];
      try { actual = db.prepare(`SELECT ${spec.cols.join(',')} FROM "${table}"`).all(); }
      catch { problems.push(`${table}: table missing`); continue; }
      // pass_hash may legitimately have been rehashed scrypt after login.
      const norm = (rs) => rs.map(r => table === 'accounts'
        ? { ...pick(r, spec.cols), pass_hash: isScrypt(r.pass_hash) ? '<scrypt>' : r.pass_hash }
        : pick(r, spec.cols));
      const want = norm(rows[table]), got = norm(actual);
      const gotKeys = new Set(got.map(r => spec.pk.map(c => r[c]).join('\0')));
      const missing = want.filter(r => !gotKeys.has(spec.pk.map(c => r[c]).join('\0'))).length;
      report[table] = { expected: want.length, actual: got.length, missing,
        hashMatch: tableHash(want) === tableHash(got.filter(r =>
          want.some(w => spec.pk.every(c => w[c] === r[c])))) };
      if (missing) problems.push(`${table}: ${missing} bundle rows missing on target`);
    }
    // Orphans are warnings, not failures: worker chat deliberately has no
    // FK to accounts (threads outlive accounts).
    const orphans = {};
    const q = (label, sql) => { try { orphans[label] = db.prepare(sql).get().n; } catch { /* table absent */ } };
    q('roomsCreatorMissing', 'SELECT COUNT(*) n FROM rooms WHERE creator_id NOT IN (SELECT id FROM accounts)');
    q('chatMembersMissingAccount', 'SELECT COUNT(*) n FROM chat_members WHERE account_id NOT IN (SELECT id FROM accounts)');
    q('imagesMissingOwner', 'SELECT COUNT(*) n FROM image WHERE player_id IS NOT NULL AND player_id NOT IN (SELECT id FROM accounts)');
    q('photoVisibilityMissingImage', 'SELECT COUNT(*) n FROM flux_photo_visibility WHERE image_id NOT IN (SELECT id FROM image)');
    q('favoritesMissingRoom', 'SELECT COUNT(*) n FROM room_favorites WHERE room_id NOT IN (SELECT id FROM rooms)');
    return { report, orphans, problems, ok: problems.length === 0 };
  } finally { db.close(); }
}

// ---------- Postgres (CMO) ----------
const pgLit = (v) => v === null || v === undefined ? 'NULL'
  : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
export function postgresSql(bundle) {
  checkBundle(bundle);
  const { rows, conflicts } = transform(bundle);
  if (conflicts.length) throw new Error('export aborted: ' + conflicts.join('; '));
  const lines = ['-- Flux Rec CMO Postgres import. Idempotent upserts; run in one session.',
    '-- Contains password hashes/emails: handle as a DB backup. Do not commit.',
    'BEGIN;'];
  for (const [table, spec] of Object.entries(TARGET)) {
    const types = spec.cols.map(c => c === 'id' || c.endsWith('_id') || ['platform','accessibility','visits','price_tokens','cheered','favorited','is_favorited','show_profile','show_rooms','show_photos','show_inventions','moderation_state','announcement_id','created_by','rarity','platform_mask','avatar_item_type','avatar_item_id','is_base_avatar_item','unlocked_level','catalog_id','max_capacity'].includes(c)
      ? 'BIGINT' : c.endsWith('_at') && !['announcement','item_wishlist','platform_account','catalog','image_interaction'].includes(table) ? 'BIGINT' : 'TEXT');
    lines.push(`CREATE TABLE IF NOT EXISTS ${table} (${spec.cols.map((c, i) => `${c} ${types[i]}`).join(', ')}, PRIMARY KEY (${spec.pk.join(', ')}));`);
    if (table === 'accounts') lines.push('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username_lower ON accounts (lower(username));');
    if (table === 'announcement') lines.push('CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_ann_id ON announcement (announcement_id);');
    const nonPk = spec.cols.filter(c => !spec.pk.includes(c));
    for (const r of rows[table])
      lines.push(`INSERT INTO ${table} (${spec.cols.join(', ')}) VALUES (${spec.cols.map(c => pgLit(r[c])).join(', ')})` +
        ` ON CONFLICT (${spec.pk.join(', ')}) DO ${nonPk.length
          ? 'UPDATE SET ' + nonPk.map(c => table === 'accounts' && c === 'pass_hash'
              ? `pass_hash = CASE WHEN accounts.pass_hash ~ '^[0-9a-f]+:[0-9a-f]+$' THEN accounts.pass_hash ELSE EXCLUDED.pass_hash END`
              : `${c} = EXCLUDED.${c}`).join(', ')
          : 'NOTHING'};`);
  }
  lines.push('COMMIT;');
  return lines.join('\n') + '\n';
}

// ---------- CLI ----------
const arg = (name) => { const i = process.argv.indexOf('--' + name); return i > -1 ? process.argv[i + 1] : undefined; };
const has = (name) => process.argv.includes('--' + name);
const readBundle = () => checkBundle(JSON.parse(fs.readFileSync(arg('bundle'), 'utf8')));
if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'export') {
      const kv = arg('kv') ? JSON.parse(fs.readFileSync(arg('kv'), 'utf8')) : {};
      const bundle = exportBundle(arg('from-sqlite'), kv);
      fs.writeFileSync(arg('out'), JSON.stringify(bundle), { mode: 0o600 });
      console.log('exported', bundle.manifest.counts, '->', arg('out'), '(0600, sensitive)');
    } else if (cmd === 'import') {
      console.log(JSON.stringify(importSqlite(readBundle(), arg('to-sqlite'),
        { dryRun: has('dry-run'), prune: has('prune') }), null, 1));
    } else if (cmd === 'verify') {
      const v = verifySqlite(readBundle(), arg('to-sqlite'));
      console.log(JSON.stringify(v, null, 1)); process.exit(v.ok ? 0 : 2);
    } else if (cmd === 'export-postgres') {
      fs.writeFileSync(arg('out'), postgresSql(readBundle()), { mode: 0o600 });
      console.log('postgres import written ->', arg('out'), '(0600, sensitive)');
    } else if (cmd === 'inspect') {
      const b = readBundle();
      console.log(JSON.stringify({ createdAt: b.createdAt, counts: b.manifest.counts,
        excluded: b.excluded,
        nonPlayerKvKeys: Object.keys(b.kv).filter(k => !/^player:\d+$/.test(k)) }, null, 1));
    } else { console.error('usage: export|import|verify|export-postgres|inspect (see header)'); process.exit(64); }
  } catch (e) { console.error('ERROR:', e.message); process.exit(1); }
}
