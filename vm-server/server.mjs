// Flux Rec VM API — zero-dependency Node + SQLite (WAL).
// Purpose: bypass Cloudflare Workers 100k/day meter. Hot paths (presence
// heartbeat, client-command long-poll, bundled bootstrap, health/stats)
// plus full-parity surface mirrored from server/apps worker code:
//   auth      POST /fluxsocial/signup|login|logout, POST /connect/token,
//             GET /fluxsocial/me, GET /account/me
//   rooms     GET /rooms, GET /rooms/:id, POST /rooms (auth),
//             GET /fluxsocial/rooms, /rooms/createdby/me,
//             /rooms/favoritedby/me, /featuredrooms/current,
//             POST /rooms/:id/interactionby/me/favorite
//   chat      REST /thread, /thread/:id, /thread/:id/message +
//             WebSocket /chat/ws?token= (RFC6455, zero-dep)
//   presence  POST /player/heartbeat, GET /api/presence/online,
//             GET /fluxsocial/stats
//   store     GET /fluxsocial/shop, GET /api/catalog/v1/all (read-only)
//   wishlist  GET /api/itemWishlists/v1/wishlist/me|/:accountId,
//             POST .../wishlist/add|remove, POST .../isonwishlist/bulk
//   announce  GET /api/announcement/v1/get (worker DTO shape),
//             POST /api/admin/v1/announcements/create|delete,
//             GET /api/admin/v1/announcements/list (ADMIN_TOKEN env;
//             unset = admin disabled, safe public default)
// Cloudflare stays DB-of-record until data migration is proven; local
// accounts/rooms/chat here are VM-local and additive with CF fallback.
// Optional seed.json next to server: {storeItems,announcements,rooms}
// loaded once when the matching table is empty (deploy-time catalogue).
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const PORT = process.env.PORT || 8787;
// Default DB lives in /home/data (persistent on Azure App Service, where
// wwwroot is replaced on deploy). Fall back to ./data next to the server
// when /home/data cannot be created (local dev / other hosts).
function defaultDbPath() {
  try { fs.mkdirSync('/home/data', { recursive: true }); fs.accessSync('/home/data', fs.constants.W_OK);
    return '/home/data/flux-vm.db'; }
  catch { return fileURLToPath(new URL('./data/flux-vm.db', import.meta.url)); }
}
const DB_PATH = process.env.DB_PATH || defaultDbPath();
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
// Only trust X-Forwarded-For when a known proxy fronts us (deploy configs
// set TRUST_PROXY=1); otherwise clients could spoof it to dodge throttling.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PRESENCE_TTL_MS = Math.max(1000, +process.env.PRESENCE_TTL_MS || 90_000);
// Relative DB_PATH (e.g. ./data/flux-vm.db) must create its dir, not crash.
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
const db = new DatabaseSync(DB_PATH);
// Journal fallback: WAL needs shared-memory mmap, which network filesystems
// (e.g. Azure /home SMB) may reject. Try WAL, fall back to DELETE journal
// instead of crashing or silently running in a broken mode.
let journalMode = 'delete';
try {
  const r = db.prepare('PRAGMA journal_mode=WAL').get();
  journalMode = String(r?.journal_mode || '').toLowerCase();
  if (journalMode !== 'wal') throw new Error('wal unavailable: ' + journalMode);
} catch (e) {
  console.error('WAL unavailable, falling back to DELETE journal:', e.message);
  try { journalMode = String(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode || 'delete').toLowerCase(); }
  catch { journalMode = 'delete'; }
}
db.exec(`PRAGMA synchronous=${journalMode === 'wal' ? 'NORMAL' : 'FULL'};
PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS presence(account_id INTEGER PRIMARY KEY, room TEXT, seen_at INTEGER);
CREATE TABLE IF NOT EXISTS commands(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER, body TEXT, created_at INTEGER, delivered INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_cmd_acct ON commands(account_id, delivered);
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '',
  creator_id INTEGER NOT NULL, accessibility INTEGER DEFAULT 1, visits INTEGER DEFAULT 0, image_name TEXT DEFAULT '',
  created_at INTEGER NOT NULL);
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
  expires_at TEXT, target_account_ids TEXT);`);

// ---- optional deploy-time seed (catalogue/announcements/rooms) ----
try {
  const seedPath = process.env.SEED_PATH || fileURLToPath(new URL('./seed.json', import.meta.url));
  if (fs.existsSync(seedPath)) {
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    const empty = t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n === 0;
    if (Array.isArray(seed.storeItems) && empty('store_items'))
      for (const it of seed.storeItems) db.prepare('INSERT OR IGNORE INTO store_items VALUES(?,?,?,?)')
        .run(String(it.id), String(it.name || it.id), +it.priceTokens || 0, JSON.stringify(it));
    if (Array.isArray(seed.announcements) && empty('announcement'))
      for (const a of seed.announcements) db.prepare(`INSERT OR IGNORE INTO announcement
        (announcement_id,title,body,image_name,link_uri,link_label,created_by) VALUES(?,?,?,?,?,?,0)`)
        .run(+a.AnnouncementId || Date.now() % 2_000_000_000, String(a.Title || ''), String(a.Body || ''),
          a.ImageName || '', a.LinkUri || '', a.LinkButtonLabel || '');
    if (Array.isArray(seed.rooms) && empty('rooms'))
      for (const r of seed.rooms) db.prepare(`INSERT INTO rooms(name,description,creator_id,accessibility,visits,image_name,created_at)
        VALUES(?,?,?,?,?,?,?)`).run(String(r.name || 'Room'), String(r.description || ''), +r.creatorId || 0,
          r.accessibility ?? 1, +r.visits || 0, String(r.imageName || ''), Date.now());
  }
} catch (e) { console.error('seed load failed:', e.message); }

const presence = new Map(); // accountId -> {room, seen, dirty}
const waiters = new Map();  // accountId -> Set<resolve>
const sockets = new Set();  // {sock, accountId, threads:Set}
const socketsByAccount = new Map(); // accountId -> Set<client> (fan-out index)
let reqs = 0; const started = Date.now();
// Presence cap: bound memory against heartbeat spam with fake account ids.
// Oldest-seen entries evict first (Map order refreshed on every touch).
const PRESENCE_CAP = Math.max(100, +process.env.PRESENCE_CAP || 10_000);
const touchPresence = (id, room) => {
  const prev = presence.get(id);
  if (prev) presence.delete(id); // refresh eviction order
  presence.set(id, { room: room || prev?.room || 'lobby', seen: Date.now(), dirty: true });
  while (presence.size > PRESENCE_CAP) presence.delete(presence.keys().next().value);
};

// Flush dirty presence only (not all rows every 5s) and evict stale
// entries so the map/DB don't grow forever or rewrite 500 rows/5s idle.
setInterval(() => {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const dirty = [];
  for (const [id, p] of presence) {
    if (p.seen < cutoff) presence.delete(id);
    else if (p.dirty) dirty.push([id, p]);
  }
  if (!dirty.length) return;
  const stmt = db.prepare('INSERT INTO presence VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET room=excluded.room, seen_at=excluded.seen_at');
  db.exec('BEGIN');
  try { for (const [id, p] of dirty) { stmt.run(id, p.room, p.seen); p.dirty = false; } db.exec('COMMIT'); }
  catch { db.exec('ROLLBACK'); }
}, Math.min(5000, Math.max(250, PRESENCE_TTL_MS / 2))).unref();

const json = (res, code, obj, extra = {}) => { const b = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b),
    'access-control-allow-origin': '*', ...extra }); res.end(b); };
const readBody = req => new Promise(r => { let d = ''; let over = false;
  req.on('data', c => { d += c; if (d.length > 1_000_000) { over = true; req.destroy(); } });
  req.on('end', () => r(over ? '' : d)); req.on('error', () => r('')); });
const body = async req => { const d = await readBody(req);
  if ((req.headers['content-type'] || '').includes('application/x-www-form-urlencoded'))
    return Object.fromEntries(new URLSearchParams(d));
  try { return JSON.parse(d || '{}'); } catch { return Object.fromEntries(new URLSearchParams(d)); } };

// ---- auth helpers ----
const hashPass = pw => { const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPass = (pw, stored) => { try { const [s, h] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), Buffer.from(h, 'hex')); }
  catch { return false; } };
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
function newSession(accountId) { const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha256(token), accountId, Date.now() + SESSION_TTL_MS);
  return token; }
function authedId(req, url) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const token = m ? m[1].trim() : (url?.searchParams.get('token') || '');
  if (!token) return null;
  const row = db.prepare('SELECT account_id, expires_at FROM sessions WHERE token_hash=?').get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return row.account_id;
}
const accountDTO = a => a && ({ accountId: a.id, id: a.id, username: a.username,
  displayName: a.display_name, email: a.email, createdAt: a.created_at });
const getAccount = id => db.prepare('SELECT * FROM accounts WHERE id=?').get(id);

// Per-IP throttle for credential endpoints (30/min). Behind a proxy every
// user shares remoteAddress, so key on the first X-Forwarded-For hop when
// TRUST_PROXY=1 — otherwise one global bucket caps all signups/logins.
const throttle = new Map();
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (/^[0-9a-fA-F:.]+$/.test(xff)) return xff;
    const real = String(req.headers['x-real-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]+$/.test(real)) return real;
  }
  return req.socket.remoteAddress || '?';
}
function throttled(req) { const ip = clientIp(req); const now = Date.now();
  const hits = (throttle.get(ip) || []).filter(t => now - t < 60_000); hits.push(now);
  throttle.set(ip, hits);
  if (throttle.size > 10_000) // bound memory: drop expired buckets
    for (const [k, v] of throttle) if (!v.some(t => now - t < 60_000)) throttle.delete(k);
  return hits.length > 30; }

function login(usernameOrEmail, password) {
  const a = db.prepare('SELECT * FROM accounts WHERE username=? OR email=?')
    .get(String(usernameOrEmail || ''), String(usernameOrEmail || ''));
  if (!a || !checkPass(String(password || ''), a.pass_hash)) return null;
  return { account: a, token: newSession(a.id) };
}

// ---- DTOs mirrored from worker shapes ----
const roomDTO = (r, favCount) => ({ RoomId: r.id, id: r.id, Name: r.name, name: r.name,
  Description: r.description, description: r.description, CreatorAccountId: r.creator_id,
  creatorId: r.creator_id, Accessibility: r.accessibility,
  accessibility: ['private', 'public', 'unlisted'][r.accessibility] || 'public',
  ImageName: r.image_name || '', Stats: { VisitCount: r.visits || 0, CheerCount: 0,
    FavoriteCount: favCount ?? db.prepare('SELECT COUNT(*) n FROM room_favorites WHERE room_id=?').get(r.id).n },
  visits: r.visits || 0, createdAt: r.created_at });
// List form: ONE grouped favorite-count query for all rooms (was N+1).
function roomsDTO(rows) {
  if (!rows.length) return [];
  const counts = new Map(db.prepare(`SELECT room_id, COUNT(*) n FROM room_favorites
    WHERE room_id IN (${rows.map(() => '?').join(',')}) GROUP BY room_id`)
    .all(...rows.map(r => r.id)).map(r => [r.room_id, r.n]));
  return rows.map(r => roomDTO(r, counts.get(r.id) || 0));
}
const announcementDTO = r => ({ AnnouncementId: r.announcement_id > 2_147_483_647
    ? 100_000_000 + (Math.abs(r.announcement_id) % 1_900_000_000) : r.announcement_id,
  AnnouncementType: 1, Title: r.title, Body: r.body, CreatedAt: r.created_at,
  ImageName: r.image_name || '', LinkButtonLabel: r.link_label || '', LinkName: '',
  LinkType: 0, LinkUri: r.link_uri || '', Platform: 0 });
function announcementsFor(callerId) {
  return db.prepare(`SELECT * FROM announcement WHERE expires_at IS NULL OR expires_at > datetime('now')
    ORDER BY created_at DESC LIMIT 50`).all()
    .filter(r => { if (!r.target_account_ids) return true;
      try { const t = JSON.parse(r.target_account_ids); return callerId !== null && t.includes(callerId); }
      catch { return false; } }).map(announcementDTO);
}
const storeItems = () => db.prepare('SELECT * FROM store_items ORDER BY name').all()
  .map(r => { try { return { ...JSON.parse(r.payload), id: r.id, name: r.name, priceTokens: r.price_tokens }; }
    catch { return { id: r.id, name: r.name, priceTokens: r.price_tokens }; } });
// wishlist dedupe key: same id-field preference as econ wishlist-db.ts
const WISH_ID_FIELDS = ['CustomAvatarItemId', 'AvatarItemId', 'PurchasableItemId', 'GiftDropId',
  'ItemId', 'ConsumableItemDesc', 'AvatarItemDesc', 'EquipmentPrefabName'];
function wishlistKey(f) { for (const k of WISH_ID_FIELDS) { const v = f?.[k];
    if (typeof v === 'string' && v.trim()) return `${k}:${v.trim()}`;
    if (typeof v === 'number' && Number.isFinite(v)) return `${k}:${v}`; }
  if (f?.id != null && f.id !== '') return `id:${f.id}`;
  const e = Object.entries(f || {}).filter(([, v]) => v !== '' && v != null);
  return e.length ? `raw:${JSON.stringify(e.sort())}` : null; }
const wishlistOf = id => db.prepare('SELECT payload FROM item_wishlist WHERE account_id=? ORDER BY created_at').all(id)
  .map(r => { try { return JSON.parse(r.payload); } catch { return {}; } });
const msgDTO = m => ({ messageId: m.id, id: m.id, threadId: m.thread_id, accountId: m.account_id,
  senderAccountId: m.account_id, body: m.body, contents: m.body, createdAt: m.created_at });
function threadDTO(t, me) { const members = db.prepare('SELECT account_id FROM chat_members WHERE thread_id=?')
    .all(t.id).map(r => r.account_id);
  const last = db.prepare('SELECT * FROM chat_messages WHERE thread_id=? ORDER BY id DESC LIMIT 1').get(t.id);
  return { threadId: t.id, id: t.id, name: t.name, memberAccountIds: members,
    isMember: members.includes(me), lastMessage: last ? msgDTO(last) : null, createdAt: t.created_at }; }
const isMember = (threadId, accountId) =>
  !!db.prepare('SELECT 1 FROM chat_members WHERE thread_id=? AND account_id=?').get(threadId, accountId);
function postMessage(threadId, accountId, text) {
  const now = Date.now();
  const info = db.prepare('INSERT INTO chat_messages(thread_id,account_id,body,created_at) VALUES(?,?,?,?)')
    .run(threadId, accountId, text, now);
  const dto = msgDTO({ id: Number(info.lastInsertRowid), thread_id: threadId,
    account_id: accountId, body: text, created_at: now });
  // Fan out via member->socket index: one members query + one prebuilt
  // frame, delivered only to members' sockets. (Was: an isMember DB query
  // for every connected socket not joined — ~490 queries/msg at 500.)
  const frame = wsFrameBuffer(JSON.stringify({ type: 'message', message: dto }));
  for (const { account_id } of db.prepare('SELECT account_id FROM chat_members WHERE thread_id=?').all(threadId))
    for (const s of socketsByAccount.get(account_id) || [])
      if (!s.sock.destroyed) s.sock.write(frame);
  return dto;
}
// 5s read caches: bootstrap/stats are the hot paths, catalogue changes rarely
let cache = { at: 0, ann: [], rooms: [], accounts: 0 };
function refreshCache() { if (Date.now() - cache.at < 5000) return cache;
  cache = { at: Date.now(), ann: announcementsFor(null),
    rooms: roomsDTO(db.prepare('SELECT * FROM rooms WHERE accessibility=1 ORDER BY visits DESC LIMIT 20').all()),
    accounts: db.prepare('SELECT COUNT(*) n FROM accounts').get().n }; return cache; }
const onlineIds = () => { const c = Date.now() - PRESENCE_TTL_MS;
  return [...presence.entries()].filter(([, p]) => p.seen >= c).map(([id]) => id); };
const onlineCount = () => { const c = Date.now() - PRESENCE_TTL_MS; let n = 0;
  for (const p of presence.values()) if (p.seen >= c) n++; return n; };

// ---- WebSocket (RFC6455 minimal: text/ping/pong/close, no fragmentation in) ----
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsFrameBuffer(text) { const data = Buffer.from(text); let head;
  if (data.length < 126) head = Buffer.from([0x81, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  return Buffer.concat([head, data]); }
function wsSend(sock, text) { if (!sock.destroyed) sock.write(wsFrameBuffer(text)); }
function wsFrame(sock, opcode, data) { if (sock.destroyed) return;
  sock.write(Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data])); }
function handleUpgrade(req, sock, url) {
  const accountId = authedId(req, url);
  if (accountId === null) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.write('HTTP/1.1 400 Bad Request\r\n\r\n'); sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const client = { sock, accountId, threads: new Set() }; sockets.add(client);
  if (!socketsByAccount.has(accountId)) socketsByAccount.set(accountId, new Set());
  socketsByAccount.get(accountId).add(client);
  touchPresence(accountId);
  wsSend(sock, JSON.stringify({ type: 'hello', accountId, online: onlineIds().length }));
  let buf = Buffer.alloc(0);
  sock.on('data', chunk => { buf = Buffer.concat([buf, chunk]);
    for (;;) { if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f; const masked = buf[1] & 0x80; let len = buf[1] & 0x7f; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1_000_000) { sock.destroy(); return; }
      const maskOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) { const mask = buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buf = buf.subarray(off + len);
      if (opcode === 0x8) { wsFrame(sock, 0x8, Buffer.alloc(0)); sock.end(); return; }
      if (opcode === 0x9) { wsFrame(sock, 0xA, payload); continue; }
      if (opcode !== 0x1) continue;
      let msg; try { msg = JSON.parse(payload.toString()); } catch { continue; }
      touchPresence(accountId);
      if (msg.type === 'join' && isMember(+msg.threadId, accountId)) {
        client.threads.add(+msg.threadId);
        wsSend(sock, JSON.stringify({ type: 'joined', threadId: +msg.threadId })); }
      else if (msg.type === 'message' && typeof msg.body === 'string' && msg.body.trim() &&
               (client.threads.has(+msg.threadId) || isMember(+msg.threadId, accountId))) {
        client.threads.add(+msg.threadId);
        postMessage(+msg.threadId, accountId, msg.body.slice(0, 4000)); }
      else if (msg.type === 'ping')
        wsSend(sock, JSON.stringify({ type: 'pong', online: onlineIds().length }));
    } });
  const drop = () => { sockets.delete(client);
    const set = socketsByAccount.get(accountId);
    if (set) { set.delete(client); if (!set.size) socketsByAccount.delete(accountId); } };
  sock.on('close', drop); sock.on('error', drop);
}

const server = http.createServer(async (req, res) => {
  reqs++;
  const u = new URL(req.url, 'http://x'); const p = u.pathname; const m = req.method;
  try {
    if (m === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization' }); return res.end(); }

    // ---- existing hot paths (unchanged shapes) ----
    if (p === '/health') {
      let dbWritable = false;
      try { db.prepare('SELECT 1').get();
        if (DB_PATH === ':memory:') dbWritable = true;
        else { fs.accessSync(path.dirname(path.resolve(DB_PATH)), fs.constants.W_OK);
          if (fs.existsSync(DB_PATH)) fs.accessSync(DB_PATH, fs.constants.W_OK);
          dbWritable = true; } } catch { dbWritable = false; }
      return json(res, dbWritable ? 200 : 503, { ok: dbWritable, dbWritable, journalMode,
        uptime_s: (Date.now() - started) / 1000 | 0, online: onlineCount(), reqs });
    }
    if (p === '/fluxsocial/stats') return json(res, 200, { playersOnline: onlineIds().length,
      accounts: refreshCache().accounts },
      { 'cache-control': 'public, max-age=15, stale-while-revalidate=60' });
    if (p === '/player/heartbeat' && m === 'POST') {
      const b = await body(req); const id = authedId(req, u) ?? (+b.accountId || 0);
      if (id) touchPresence(id, b.room || 'lobby');
      return json(res, 200, { ok: true, online: onlineCount(), nextHeartbeatSec: 60 });
    }
    if (p === '/api/bootstrap') {
      const id = authedId(req, u) ?? (+u.searchParams.get('accountId') || 0);
      return json(res, 200, { accountId: id, online: onlineCount(), presence: presence.get(id) || null,
        account: id ? accountDTO(getAccount(id)) : null, announcements: id ? announcementsFor(id) : refreshCache().ann,
        featuredRooms: refreshCache().rooms,
        config: { pollSec: 30, heartbeatSec: 60, imageCacheSec: 86400 }, serverTime: Date.now() });
    }
    if (p === '/api/client-commands/poll') {
      const id = authedId(req, u) ?? (+u.searchParams.get('accountId') || 0);
      const take = () => { const rows = db.prepare('SELECT id,body FROM commands WHERE account_id=? AND delivered=0').all(id);
        if (rows.length) db.prepare('UPDATE commands SET delivered=1 WHERE account_id=? AND delivered=0').run(id);
        return rows; };
      let rows = take(); if (rows.length) return json(res, 200, { commands: rows });
      await new Promise(r => { const s = waiters.get(id) || new Set(); s.add(r); waiters.set(id, s);
        setTimeout(() => { s.delete(r); r(); }, 25000); });
      return json(res, 200, { commands: take() });
    }
    if (p === '/api/client-commands' && m === 'POST') {
      const b = await body(req);
      db.prepare('INSERT INTO commands(account_id,body,created_at) VALUES(?,?,?)').run(+b.accountId || 0, JSON.stringify(b.command || {}), Date.now());
      (waiters.get(+b.accountId || 0) || []).forEach(r => r());
      return json(res, 200, { ok: true });
    }

    // ---- auth / login ----
    if (p === '/fluxsocial/signup' && m === 'POST') {
      if (throttled(req)) return json(res, 429, { success: false, error: 'Too many attempts — wait a minute and try again.' });
      const b = await body(req);
      const username = String(b.username || '').trim(), displayName = String(b.displayName || '').trim();
      const email = String(b.email || '').trim(), password = String(b.password || '');
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username))
        return json(res, 400, { success: false, error: 'Username must be 3-20 characters of letters, numbers, or underscore.' });
      if (!displayName || displayName.length > 32 || /[\u0000-\u001f\u007f]/.test(displayName))
        return json(res, 400, { success: false, error: 'Enter a display name (max 32 characters).' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return json(res, 400, { success: false, error: 'Enter a valid email address.' });
      if (password.length < 6)
        return json(res, 400, { success: false, error: 'Password must be at least 6 characters.' });
      if (db.prepare('SELECT 1 FROM accounts WHERE username=?').get(username))
        return json(res, 409, { success: false, error: 'That username is already taken.' });
      const info = db.prepare('INSERT INTO accounts(username,display_name,email,pass_hash,created_at) VALUES(?,?,?,?,?)')
        .run(username, displayName, email, hashPass(password), Date.now());
      const account = getAccount(info.lastInsertRowid);
      return json(res, 200, { success: true, token: newSession(account.id), account: accountDTO(account) });
    }
    if (p === '/fluxsocial/login' && m === 'POST') {
      if (throttled(req)) return json(res, 429, { success: false, error: 'Too many attempts — wait a minute and try again.' });
      const b = await body(req);
      const r = login(b.username || b.email, b.password);
      if (!r) return json(res, 401, { success: false, error: 'Invalid username or password.' });
      return json(res, 200, { success: true, token: r.token, account: accountDTO(r.account) });
    }
    if (p === '/connect/token' && m === 'POST') { // game-client OAuth shape
      if (throttled(req)) return json(res, 429, { error: 'too_many_requests' });
      const b = await body(req);
      const r = login(b.username || b.email, b.password);
      if (!r) return json(res, 401, { error: 'invalid_grant', error_description: 'Invalid username or password.' });
      return json(res, 200, { access_token: r.token, token_type: 'Bearer',
        expires_in: SESSION_TTL_MS / 1000, accountId: r.account.id, username: r.account.username });
    }
    if (p === '/fluxsocial/logout' && m === 'POST') {
      const mm = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      if (mm) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(mm[1].trim()));
      return json(res, 200, { success: true });
    }
    if ((p === '/fluxsocial/me' || p === '/account/me') && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const a = getAccount(id); if (!a) return json(res, 401, { success: false, error: 'auth required' });
      return json(res, 200, { success: true, account: accountDTO(a), ...accountDTO(a),
        online: onlineIds().includes(id) });
    }

    // ---- presence ----
    if (p === '/api/presence/online' && m === 'GET')
      return json(res, 200, { playersOnline: onlineIds().length,
        players: onlineIds().map(id => ({ accountId: id, room: presence.get(id)?.room || 'lobby',
          seenAt: presence.get(id)?.seen })) });

    // ---- rooms ----
    if (p === '/rooms' && m === 'GET') {
      const q = (u.searchParams.get('q') || '').trim();
      const rows = q
        ? db.prepare('SELECT * FROM rooms WHERE accessibility=1 AND name LIKE ? ORDER BY visits DESC LIMIT 100').all(`%${q}%`)
        : db.prepare('SELECT * FROM rooms WHERE accessibility=1 ORDER BY visits DESC LIMIT 100').all();
      return json(res, 200, { rooms: roomsDTO(rows) });
    }
    if (p === '/featuredrooms/current' && m === 'GET')
      return json(res, 200, { rooms: roomsDTO(db.prepare('SELECT * FROM rooms WHERE accessibility=1 ORDER BY visits DESC LIMIT 20').all()) });
    if (p === '/rooms' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req); const name = String(b.name || b.Name || '').trim();
      if (!name || name.length > 64) return json(res, 400, { success: false, error: 'Room name required (max 64).' });
      const acc = [0, 1, 2].includes(+b.accessibility) ? +b.accessibility
        : ({ private: 0, public: 1, unlisted: 2 })[b.accessibility] ?? 1;
      const info = db.prepare('INSERT INTO rooms(name,description,creator_id,accessibility,image_name,created_at) VALUES(?,?,?,?,?,?)')
        .run(name, String(b.description || b.Description || '').slice(0, 2000), id, acc, String(b.imageName || ''), Date.now());
      return json(res, 200, { success: true, room: roomDTO(db.prepare('SELECT * FROM rooms WHERE id=?').get(info.lastInsertRowid)) });
    }
    if ((p === '/fluxsocial/rooms' || p === '/rooms/createdby/me') && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      return json(res, 200, { rooms: roomsDTO(db.prepare('SELECT * FROM rooms WHERE creator_id=? ORDER BY visits DESC LIMIT 100').all(id)) });
    }
    if (p === '/rooms/favoritedby/me' && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      return json(res, 200, { rooms: roomsDTO(db.prepare(`SELECT r.* FROM rooms r JOIN room_favorites f ON f.room_id=r.id
        WHERE f.account_id=? ORDER BY r.visits DESC`).all(id)) });
    }
    let mm2;
    if ((mm2 = /^\/rooms\/(\d+)\/interactionby\/me\/favorite$/.exec(p)) && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const roomId = +mm2[1];
      if (!db.prepare('SELECT 1 FROM rooms WHERE id=?').get(roomId)) return json(res, 404, { success: false, error: 'no such room' });
      const has = db.prepare('SELECT 1 FROM room_favorites WHERE account_id=? AND room_id=?').get(id, roomId);
      if (has) db.prepare('DELETE FROM room_favorites WHERE account_id=? AND room_id=?').run(id, roomId);
      else db.prepare('INSERT INTO room_favorites VALUES(?,?)').run(id, roomId);
      return json(res, 200, { success: true, favorited: !has });
    }
    if ((mm2 = /^\/rooms\/(\d+)$/.exec(p)) && m === 'GET') {
      const r = db.prepare('SELECT * FROM rooms WHERE id=?').get(+mm2[1]);
      if (!r || (r.accessibility === 0 && authedId(req, u) !== r.creator_id))
        return json(res, 404, { success: false, error: 'no such room' });
      const dto = roomDTO(r);
      return json(res, 200, { room: dto, ...dto,
        playersOnline: onlineIds().filter(id => presence.get(id)?.room === r.name).length });
    }

    // ---- chat (REST; live fan-out over /chat/ws) ----
    if (p === '/thread' && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const rows = db.prepare(`SELECT t.* FROM chat_threads t JOIN chat_members cm ON cm.thread_id=t.id
        WHERE cm.account_id=? ORDER BY t.id DESC LIMIT 100`).all(id);
      return json(res, 200, { threads: rows.map(t => threadDTO(t, id)) });
    }
    if ((p === '/thread' || p === '/thread/withmembers') && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req);
      const members = [...new Set([id, ...(Array.isArray(b.memberAccountIds) ? b.memberAccountIds : [])
        .map(Number).filter(n => Number.isInteger(n) && n > 0)])].slice(0, 100);
      const info = db.prepare('INSERT INTO chat_threads(name,created_by,created_at) VALUES(?,?,?)')
        .run(String(b.name || '').slice(0, 64), id, Date.now());
      for (const member of members) db.prepare('INSERT OR IGNORE INTO chat_members VALUES(?,?)').run(info.lastInsertRowid, member);
      const t = db.prepare('SELECT * FROM chat_threads WHERE id=?').get(info.lastInsertRowid);
      return json(res, 200, { success: true, thread: threadDTO(t, id) });
    }
    if ((mm2 = /^\/thread\/(\d+)$/.exec(p)) && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const t = db.prepare('SELECT * FROM chat_threads WHERE id=?').get(+mm2[1]);
      if (!t || !isMember(t.id, id)) return json(res, 404, { success: false, error: 'no such thread' });
      const after = +u.searchParams.get('after') || 0;
      const msgs = db.prepare('SELECT * FROM chat_messages WHERE thread_id=? AND id>? ORDER BY id LIMIT 200').all(t.id, after);
      return json(res, 200, { thread: threadDTO(t, id), messages: msgs.map(msgDTO) });
    }
    if ((mm2 = /^\/thread\/(\d+)\/message$/.exec(p)) && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      if (!isMember(+mm2[1], id)) return json(res, 404, { success: false, error: 'no such thread' });
      const b = await body(req); const text = String(b.body || b.contents || b.message || '').trim();
      if (!text) return json(res, 400, { success: false, error: 'message body required' });
      return json(res, 200, { success: true, message: postMessage(+mm2[1], id, text.slice(0, 4000)) });
    }

    // ---- store (read) + wishlist ----
    if ((p === '/fluxsocial/shop' || p === '/api/catalog/v1/all') && m === 'GET')
      return json(res, 200, { items: storeItems() });
    if (p === '/api/itemWishlists/v1/wishlist/me' && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      return json(res, 200, wishlistOf(id));
    }
    if ((mm2 = /^\/api\/itemWishlists\/v1\/wishlist\/(\d+)$/.exec(p)) && m === 'GET')
      return json(res, 200, wishlistOf(+mm2[1]));
    if ((p === '/api/itemWishlists/v1/wishlist/add' || p === '/api/itemWishlists/v1/wishlist/remove') && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req); const key = wishlistKey(b);
      if (!key) return json(res, 400, { success: false, error: 'item id required' });
      if (p.endsWith('/add')) db.prepare('INSERT OR REPLACE INTO item_wishlist VALUES(?,?,?,?)')
        .run(id, key, JSON.stringify(b), new Date().toISOString());
      else db.prepare('DELETE FROM item_wishlist WHERE account_id=? AND item_key=?').run(id, key);
      return json(res, 200, { success: true, wishlist: wishlistOf(id) });
    }
    if (p === '/api/itemWishlists/v1/isonwishlist/bulk' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req); const items = Array.isArray(b) ? b : (b.items || []);
      const mine = new Set(db.prepare('SELECT item_key FROM item_wishlist WHERE account_id=?').all(id).map(r => r.item_key));
      return json(res, 200, items.map(it => ({ ...it, isOnWishlist: mine.has(wishlistKey(it)) })));
    }

    // ---- announcements ----
    if (p === '/api/announcement/v1/get' && m === 'GET')
      return json(res, 200, announcementsFor(authedId(req, u)), { 'cache-control': 'private, no-store' });
    if (p.startsWith('/api/admin/v1/announcements/')) {
      if (!ADMIN_TOKEN) return json(res, 503, { success: false, error: 'admin_disabled' });
      const given = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (given.length !== ADMIN_TOKEN.length ||
          !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN)))
        return json(res, 401, { success: false, error: 'unauthorized' });
      if (p.endsWith('/create') && m === 'POST') {
        const b = await body(req);
        const title = String(b.title || '').trim(), text = String(b.body || '').trim();
        if (!title || title.length > 120 || !text || text.length > 4000)
          return json(res, 400, { success: false, error: 'title_or_body_invalid' });
        const targets = Array.isArray(b.targetAccountIds)
          ? b.targetAccountIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : null;
        const annId = 100_000_000 + (Date.now() % 1_900_000_000);
        db.prepare(`INSERT INTO announcement(announcement_id,title,body,image_name,link_uri,link_label,created_by,target_account_ids)
          VALUES(?,?,?,?,?,?,?,?)`).run(annId, title, text, String(b.imageName || ''), String(b.linkUri || ''),
          String(b.linkLabel || ''), +b.createdBy || 0, targets?.length ? JSON.stringify(targets) : null);
        const dto = announcementDTO(db.prepare('SELECT * FROM announcement WHERE announcement_id=?').get(annId));
        const frame = wsFrameBuffer(JSON.stringify({ type: 'AnnouncementUpdate', announcement: dto }));
        for (const s of sockets) if (!s.sock.destroyed) s.sock.write(frame);
        return json(res, 200, { success: true, announcement: dto });
      }
      if (p.endsWith('/list') && m === 'GET')
        return json(res, 200, { announcements: db.prepare('SELECT * FROM announcement ORDER BY created_at DESC LIMIT 100')
          .all().map(r => ({ ...announcementDTO(r), storedId: r.announcement_id })) });
      if (p.endsWith('/delete') && m === 'POST') {
        const b = await body(req);
        const info = db.prepare('DELETE FROM announcement WHERE announcement_id=?').run(+b.announcementId || 0);
        if (!info.changes) return json(res, 404, { success: false, error: 'no such announcement' });
        return json(res, 200, { success: true, deleted: +b.announcementId });
      }
    }

    json(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); if (!res.headersSent) json(res, 500, { error: 'internal' }); }
});
server.on('upgrade', (req, sock) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/chat/ws') handleUpgrade(req, sock, u);
  else { sock.write('HTTP/1.1 404 Not Found\r\n\r\n'); sock.destroy(); }
});
server.listen(PORT, () => console.log(`flux-vm-api on :${PORT} db=${DB_PATH}`));
