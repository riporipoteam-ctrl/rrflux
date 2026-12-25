// Flux Rec VM API — zero-dependency Node + SQLite (WAL).
// Purpose: bypass Cloudflare Workers 100k/day meter. Hot paths (presence
// heartbeat, client-command long-poll, bundled bootstrap, health/stats)
// plus full-parity surface mirrored from server/apps worker code:
//   auth      POST /fluxsocial/signup|login|logout, GET /fluxsocial/me,
//             GET /account/me, POST /connect/token grant dispatch
//             (password by account_id|username|email, create_account
//             with per-IP signup cap, rotating single-use refresh_token;
//             cached_login refused — no platform proof/link table here)
//   rooms     GET /rooms, GET /rooms/:id, POST /rooms (auth),
//             GET /fluxsocial/rooms, /rooms/createdby/me,
//             /rooms/favoritedby/me, /featuredrooms/current,
//             POST /rooms/:id/interactionby/me/favorite
//   social    website-session reads over the seeded CMO tables:
//             GET /fluxsocial/me|status|privacy|rooms|photos (own,
//             privacy-gated), /fluxsocial/rooms/public,
//             /fluxsocial/creators/public?ids=,
//             /fluxsocial/profile/public/:id,
//             /fluxsocial/photos/public/:id, /fluxsocial/photo/:id,
//             /fluxsocial/presence (CMO presence only). Blob fields
//             are whitelisted — hashes/ids/IPs never leave.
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
//   photos    metadata CRUD + visibility mirroring apps/api images.ts
//             (/api/images/*, /api/social/v1/photos/*); BYTES stay on
//             CF/R2 — uploadsaved registers an ImageName/URL only,
//             multipart byte uploads fail closed to CF (415)
//   watch     GET /api/videos[/lookup|/:id|/:id/stream] (apps/videos)
//   discovery GET / — nameserver document (same labels as
//             server/apps/ns endpoints.ts); every label is this
//             origin (services route by path: /connect/token,
//             /api/*, /rooms, /matchmake/*) except WWW =
//             https://flux.sitey.my. Launcher v1.1.87 only points
//             the game here when Cloudflare discovery has failed
//             and this document validates same-origin.
//   match     POST /matchmake/room|v2/room|instance|player|dorm|none
//             room-instance join stub, CF envelope/DTO shapes; the
//             realtime relay/Photon session itself is NOT on the VM
//   store     storefront catalog reads; balance/purchase fail closed
//             to CF (proxied only when CF_ECON_BASE is set, else 503 —
//             the VM never spends, so no dual-spend is possible)
//   cf-jwt    HS256 verify with JWT_SECRET env (same shared secret as
//             CF workers, packages/jwt): CF tokens authenticate here;
//             /connect/token mints CF-shaped JWTs when secret is set
// Heartbeat + client-commands are auth-gated (session or CF JWT);
// a body/query accountId can no longer impersonate another player.
// Cloudflare stays DB-of-record until data migration is proven; local
// accounts/rooms/chat here are VM-local and additive with CF fallback.
// Replication: every durable write enqueues a transactional-outbox event
// (replication.mjs); POST /replication/apply + GET /replication/outbox
// (REPL_TOKEN env; unset = replication endpoints disabled, writes still
// enqueue so nothing is lost before the relay is switched on).
// Never replicated: econ/balance/store, pass hashes, sessions, presence,
// client-commands. See CF-REPLICATION.md for the Cloudflare-side spec.
// Optional seed.json next to server: {storeItems,announcements,rooms}
// loaded once when the matching table is empty (deploy-time catalogue).
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { verifyPassword, hashScrypt, LOCKED } from './password-compat.mjs';
import { createReplication } from './replication.mjs';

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
const REPL_TOKEN = process.env.REPL_TOKEN || '';
// Shared HS256 secret with the CF workers (packages/jwt JWT_SECRET).
// Unset = CF JWTs are not accepted and /connect/token mints opaque
// VM session tokens only. Never hardcode a value here.
const JWT_SECRET = process.env.JWT_SECRET || '';
// Photo bytes live on the CF img worker / R2; metadata rows store the
// ImageName key and DTOs hand back `${IMG_BASE_URL}/<ImageName>`.
const IMG_BASE_URL = (process.env.IMG_BASE_URL || 'https://img.ripo-ripoteam.workers.dev').replace(/\/$/, '');
// Econ authority stays on CF. When set (e.g. https://econ.<domain>),
// balance/purchase requests are forwarded verbatim with the caller's
// Authorization header and CF's status/body returned — one spend, on
// CF. Unset/unreachable = 503 fail-closed; VM never mutates balances.
const CF_ECON_BASE = (process.env.CF_ECON_BASE || '').replace(/\/$/, '');
// Credential authority fallback (Lane D): accounts replicated from CF
// carry a sentinel pass_hash (hashes never replicate). When set
// (https://auth.<domain>), a sentinel-hash login is verified against
// CF auth ONCE and the presented password is rehashed locally
// (scrypt, conditional on the sentinel still being there), so every
// later login — including a CF outage — verifies locally. No hash or
// plaintext is stored or replicated; unset = sentinel accounts stay
// locked out here exactly as before.
const CF_AUTH_BASE = (process.env.CF_AUTH_BASE || '').replace(/\/$/, '');
const PHOTON_REGION = process.env.PHOTON_REGION || 'us';
// Photon app ids + relay Ed25519 PUBLIC key: same public vars as the CF
// match worker (server/apps/match/wrangler.jsonc) — handed to every client
// in the clear, not secrets. Env overrides; set empty to disable.
const PHOTON_REALTIME_APP_ID = process.env.PHOTON_REALTIME_APP_ID ?? 'ec2eaafc-0c8d-4e68-8f5f-fe4b1d3fb02f';
const PHOTON_VOICE_APP_ID = process.env.PHOTON_VOICE_APP_ID ?? 'cfd2741f-4fab-46b3-a925-54d8bf922f0d';
const PHOTON_CHAT_APP_ID = process.env.PHOTON_CHAT_APP_ID ?? '';
const TACHYON_RELAY_PUBKEY = (process.env.TACHYON_RELAY_PUBKEY ??
  'REEkNBukZTcg2uG1dD3u0rkseJS82ZR1s8zWrBbKKdc=').trim();
const TACHYON_RELAY_TOKEN = (process.env.TACHYON_RELAY_TOKEN || '').trim();
const TACHYON_HOST_PORT = process.env.TACHYON_HOST_PORT || '';
const TACHYON_STATIC_FALLBACK = (process.env.TACHYON_STATIC_FALLBACK || '').trim().toLowerCase() === 'on';
const RELAY_TTL_MS = Math.max(1000, (+process.env.TACHYON_RELAY_TTL_SECONDS || 180) * 1000);
// Instance membership lapses like CF presence (15m) unless heartbeated.
const MEMBER_TTL_MS = Math.max(1000, +process.env.MEMBER_TTL_MS || 15 * 60_000);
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
CREATE TABLE IF NOT EXISTS refresh_tokens(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_account ON refresh_tokens(account_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens(expires_at);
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
  expires_at TEXT, target_account_ids TEXT);
CREATE TABLE IF NOT EXISTS photos(id INTEGER PRIMARY KEY AUTOINCREMENT, image_name TEXT NOT NULL UNIQUE,
  url TEXT, player_id INTEGER NOT NULL, type INTEGER DEFAULT 1, accessibility INTEGER DEFAULT 0,
  description TEXT, room_id INTEGER, player_event_id INTEGER, tagged_ids TEXT DEFAULT '[]',
  cheer_count INTEGER DEFAULT 0, comment_count INTEGER DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_photo_player ON photos(player_id, id);
CREATE INDEX IF NOT EXISTS idx_photo_room ON photos(room_id, id);
CREATE TABLE IF NOT EXISTS photo_cheers(account_id INTEGER NOT NULL, photo_id INTEGER NOT NULL,
  PRIMARY KEY(account_id, photo_id));
CREATE TABLE IF NOT EXISTS player_settings(account_id INTEGER NOT NULL, key TEXT NOT NULL,
  value TEXT NOT NULL, PRIMARY KEY(account_id, key));
CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS room_instances(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL,
  sub_room_id INTEGER DEFAULT 1, owner_id INTEGER NOT NULL, name TEXT DEFAULT '', location TEXT DEFAULT '',
  max_capacity INTEGER DEFAULT 4, is_private INTEGER DEFAULT 0, is_in_progress INTEGER DEFAULT 0,
  join_disabled INTEGER DEFAULT 0, room_instance_type INTEGER DEFAULT 0, photon_room_id TEXT DEFAULT '',
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS instance_members(instance_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
  joined_at INTEGER NOT NULL, PRIMARY KEY(instance_id, account_id));
CREATE TABLE IF NOT EXISTS tachyon_relay(slot INTEGER PRIMARY KEY CHECK (slot = 1),
  host_port TEXT NOT NULL, public_host TEXT NOT NULL DEFAULT '', verified TEXT NOT NULL,
  registered_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, signed_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS room_blob(room_id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS econ_queue(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER,
  method TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE TABLE IF NOT EXISTS player_subscription(subscriber_id INTEGER NOT NULL,
  subscribed_to_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(subscriber_id, subscribed_to_id));
CREATE INDEX IF NOT EXISTS idx_player_subscription_to ON player_subscription(subscribed_to_id);
CREATE TABLE IF NOT EXISTS room_invite(id INTEGER PRIMARY KEY AUTOINCREMENT, from_player_id INTEGER NOT NULL,
  to_player_id INTEGER NOT NULL, room_id INTEGER NOT NULL DEFAULT 0, room_instance_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL);`);
// Additive columns for pre-existing DBs (CF-seeded rooms carry no scene yet).
for (const [t, c, ddl] of [['rooms','scene_location',"TEXT DEFAULT ''"],['rooms','data_blob',"TEXT DEFAULT ''"],
    ['rooms','max_capacity','INTEGER DEFAULT 4'],['room_instances','data_blob',"TEXT DEFAULT ''"],
    ['instance_members','last_seen','INTEGER DEFAULT 0']]) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name);
  if (!cols.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${ddl}`);
}
// Instance ids start above 1,000,000 like CF room-instance-db (dorm=1
// sentinel must never collide with a real instance).
db.exec(`INSERT OR IGNORE INTO sqlite_sequence(name, seq) VALUES('room_instances', 1000000)`);
// create_account bookkeeping on pre-existing DBs: signup_ip feeds the
// per-IP signup cap (CF MAX_ACCOUNTS_PER_IP), is_junior persists the
// under-13 flag so refreshed tokens keep junior role/privilege claims.
{
  const cols = db.prepare('PRAGMA table_info(accounts)').all().map(r => r.name);
  if (!cols.includes('signup_ip')) db.exec('ALTER TABLE accounts ADD COLUMN signup_ip TEXT');
  if (!cols.includes('is_junior')) db.exec('ALTER TABLE accounts ADD COLUMN is_junior INTEGER');
}

const repl = createReplication(db, { tokenConfigured: !!REPL_TOKEN }); // outbox/applied/entity_versions + replication_id cols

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
    if (Array.isArray(seed.videos) && empty('videos'))
      for (const v of seed.videos) if (v?.id && /^https?:\/\//.test(v.url || ''))
        db.prepare('INSERT OR IGNORE INTO videos VALUES(?,?,?)')
          .run(String(v.id), String(v.title || v.id), String(v.url));
    if (Array.isArray(seed.photos) && empty('photos'))
      for (const ph of seed.photos) if (ph?.imageName)
        db.prepare(`INSERT OR IGNORE INTO photos(image_name,url,player_id,type,accessibility,description,room_id,created_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(String(ph.imageName), ph.url || null, +ph.playerId || 0,
          +ph.type || 1, [0, 1, 2].includes(+ph.accessibility) ? +ph.accessibility : 0,
          ph.description || null, +ph.roomId || null, ph.createdAt || new Date().toISOString());
  }
} catch (e) { console.error('seed load failed:', e.message); }
repl.backfillIds(); // origin-scope pre-existing/seeded rows (no events emitted)
if (process.env.REPL_BACKFILL === '1') {
  const n = repl.backfillSnapshot();
  if (n) console.log(`replication: backfilled ${n} snapshot events into outbox`);
}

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

// ---- nameserver discovery document (GET /) ----
// Same label set as server/apps/ns/src/endpoints.ts. Every label is
// this server's own origin: vm-server is a single host and routes
// services by path (/connect/token, /api/*, /rooms, /matchmake/*,
// /thread, ...), so Auth/API/Matchmaking/... all resolve here.
// WWW stays the Flux social site (photo share-link base), matching
// the Cloudflare document. Origin: PUBLIC_ORIGIN env when set to a
// bare https origin, else derived from the Host header (https, http
// for localhost); a spoofed Host only makes the launcher's
// same-origin validation fail closed to Cloudflare.
const DISCOVERY_LABELS = ['Accounts','AI','API','Auth','BugReporting','Cards',
  'CDN','Chat','Clubs','CMS','Commerce','Data','DataCollection','Discovery',
  'Econ','GameLogs','Geo','Images','Leaderboard','Link','Lists','Matchmaking',
  'Moderation','Notifications','PlatformNotifications','PlayerSettings',
  'RoomComments','RoomieIntegrations','Rooms','Storage','Strings',
  'StringsCDN','Studio','Thorn','Videos','WWW'];
const PUBLIC_ORIGIN = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(process.env.PUBLIC_ORIGIN || '')
  ? process.env.PUBLIC_ORIGIN.replace(/\/$/, '') : '';
function discoveryDoc(req) {
  let origin = PUBLIC_ORIGIN;
  if (!origin) {
    const host = String(req.headers.host || '').trim();
    if (/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
      const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
      origin = `${local ? 'http' : 'https'}://${host}`;
    } else origin = 'https://vm-server.madebycmo.com';
  }
  const doc = {};
  for (const label of DISCOVERY_LABELS) doc[label] = origin;
  doc.WWW = 'https://flux.sitey.my';
  return doc;
}
const readBody = req => new Promise(r => { let d = ''; let over = false;
  req.on('data', c => { d += c; if (d.length > 1_000_000) { over = true; req.destroy(); } });
  req.on('end', () => r(over ? '' : d)); req.on('error', () => r('')); });
const body = async req => { const d = await readBody(req);
  if ((req.headers['content-type'] || '').includes('application/x-www-form-urlencoded'))
    return Object.fromEntries(new URLSearchParams(d));
  try { return JSON.parse(d || '{}'); } catch { return Object.fromEntries(new URLSearchParams(d)); } };

// ---- auth helpers ----
// Dual-verify: VM-native scrypt + imported worker PBKDF2 hashes
// (`pbkdf2-sha256$100000$salt$hash`, see sync.mjs/password-compat.mjs).
// A good PBKDF2 login rehashes to scrypt in login() below, so migrated
// players keep their password -- no reset. Locked platform-only hashes
// never verify here; those accounts use platform login.
const hashPass = hashScrypt;
const checkPass = (pw, stored) => verifyPassword(pw, stored).ok;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
function newSession(accountId) { const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha256(token), accountId, Date.now() + SESSION_TTL_MS);
  return token; }
// ---- CF JWT compat (HS256, packages/jwt shapes) ----
// CF tokens: header {alg:HS256,typ:JWT}, claims sub="<accountId>",
// iss/aud https://auth.recflare.net, role[], scope[], rn.ver,
// rn.plus, nbf/iat/exp (24h). Verify exactly like hono/jwt does:
// signature + exp/nbf; sub must be a canonical positive integer
// (same regex as validateAndGetAccountId — no "42junk" partials).
const b64url = buf => Buffer.from(buf).toString('base64url');
function verifyCfJwt(token) {
  if (!JWT_SECRET || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch { return null; }
  if (header.alg !== 'HS256') return null; // no alg confusion / none
  const expect = crypto.createHmac('sha256', JWT_SECRET)
    .update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expect.length || !crypto.timingSafeEqual(given, expect)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp <= now) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > now) return null;
  if (typeof payload.sub !== 'string' || !/^[1-9]\d*$/.test(payload.sub)) return null;
  const id = Number(payload.sub);
  if (!Number.isSafeInteger(id)) return null;
  return { id, via: 'cf-jwt', roles: Array.isArray(payload.role) ? payload.role : [],
    version: typeof payload['rn.ver'] === 'string' ? payload['rn.ver'] : null,
    plus: payload['rn.plus'] === true };
}
// CF token response constants (auth.app.ts TOKEN_SCOPE + key kludge;
// scope CLAIM array order is packages/jwt TOKEN_SCOPES, kept below).
const TOKEN_SCOPE = 'offline_access profile rn rn.accounts rn.accounts.gc rn.api rn.chat rn.clubs rn.commerce rn.match.read rn.match.write rn.notify rn.rooms rn.storage';
const TOKEN_KEY = '8oQ+e+WQaOBPbEcakhqs3dwZZdOmmyDUmJSD9u4AHMY=';
const REFRESH_TTL_SEC = 30 * 24 * 3600; // refresh-db.ts REFRESH_TTL_SECONDS
const GAME_VERSION = process.env.GAME_VERSION || '20230414'; // @repo/domain fallback
const truthy = v => v === true || v === 1 || v === '1' || v === 'true';
// Staff/plus/junior/platform claims for a VM account row. The base VM
// schema has no such columns: synced CF accounts carry them in the
// account_blob JSON (sync.mjs preservation table), and a migrated DB
// may carry real columns — read both, row column wins when present.
// Absent everywhere = plain gameClient, no rn.plus (CF omits it too).
function accountClaims(a) {
  let blob = {};
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_blob'").get()) {
      const row = db.prepare('SELECT data FROM account_blob WHERE account_id=?').get(a.id);
      if (row) blob = JSON.parse(row.data) || {};
    }
  } catch { blob = {}; }
  const pick = (...keys) => { for (const k of keys) {
      if (a[k] !== undefined && a[k] !== null) return a[k];
      if (blob[k] !== undefined && blob[k] !== null) return blob[k]; } return undefined; };
  const developer = truthy(pick('is_developer', 'isDeveloper'));
  const moderator = truthy(pick('is_moderator', 'isModerator'));
  const junior = truthy(pick('is_junior', 'isJunior'));
  const roles = ['gameClient'];
  if (developer) roles.push('developer');
  if (moderator) roles.push('moderator');
  if (truthy(pick('can_screenshare', 'canScreenshare')) || developer || moderator) roles.push('screenshare');
  if (junior) roles.push('junior');
  const platform = Number.parseInt(pick('platform'), 10);
  const platformId = pick('platform_id', 'platformId');
  return { roles, junior, plus: truthy(pick('has_plus', 'hasPlus')),
    platform: Number.isNaN(platform) ? undefined : platform,
    platformId: platformId === undefined ? undefined : String(platformId) };
}
function mintCfJwt(account, { version, platform, platformId } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = accountClaims(account);
  const plat = platform !== undefined ? platform : (claims.platform ?? 0);
  const platId = platformId !== undefined ? platformId : (claims.platformId ?? '');
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const bodyPart = b64url(JSON.stringify({
    iss: 'https://auth.recflare.net', aud: 'https://auth.recflare.net',
    nbf: now, iat: now, exp: now + 86400, auth_time: now, amr: 'cached_login',
    client_id: 'recroom', sub: String(account.id), idp: 'local', platform: plat,
    platform_id: platId, 'rn.ver': version || GAME_VERSION, 'rn.plat': plat,
    role: claims.roles,
    ...(claims.junior ? { 'rn.privilege': ['BanVChat', 'BanRmChat'] } : {}),
    ...(claims.plus ? { 'rn.plus': true } : {}),
    scope: ['profile', 'rn', 'rn.accounts', 'rn.accounts.gc', 'rn.api', 'rn.chat',
      'rn.clubs', 'rn.commerce', 'rn.match.read', 'rn.match.write', 'rn.notify',
      'rn.rooms', 'rn.storage', 'offline_access'],
    jti: crypto.randomUUID() }));
  const sig = crypto.createHmac('sha256', JWT_SECRET)
    .update(`${head}.${bodyPart}`).digest('base64url');
  return `${head}.${bodyPart}.${sig}`;
}
// Refresh tokens mirror CF refresh-db.ts: UUID, only SHA-256 hash stored,
// 30-day expiry, single-use — redeeming deletes the row (atomic
// DELETE..RETURNING) and the grant issues a fresh one (rotation), so a
// replayed token finds nothing.
function issueRefreshToken(accountId) {
  const token = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO refresh_tokens VALUES(?,?,?,?)')
    .run(sha256(token), accountId, now, now + REFRESH_TTL_SEC);
  return token;
}
function consumeRefreshToken(token) {
  if (!token) return null;
  const row = db.prepare('DELETE FROM refresh_tokens WHERE token_hash=? RETURNING account_id, expires_at')
    .get(sha256(token));
  if (!row || row.expires_at < Math.floor(Date.now() / 1000)) return null;
  return row.account_id;
}
function authedClaims(req, url) {
  const m = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
  const token = m ? m[1].trim() : (url?.searchParams.get('token') || '');
  if (!token) return null;
  const row = db.prepare('SELECT account_id, expires_at FROM sessions WHERE token_hash=?').get(sha256(token));
  if (row && row.expires_at >= Date.now())
    return { id: row.account_id, via: 'session', roles: [], version: null, plus: false };
  return verifyCfJwt(token);
}
function authedId(req, url) { return authedClaims(req, url)?.id ?? null; }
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

function verifyAccountPassword(a, password) {
  const pw = String(password || '');
  const { ok, needsRehash } = a ? verifyPassword(pw, a.pass_hash) : { ok: false };
  if (!a || !ok) return false;
  if (needsRehash) { // PBKDF2 (imported) -> scrypt, once, on first good login
    try { db.prepare('UPDATE accounts SET pass_hash=? WHERE id=?').run(hashPass(pw), a.id); }
    catch (e) { console.error('pass rehash failed (login still ok):', e.message); }
  }
  return true;
}
function login(usernameOrEmail, password) {
  const a = db.prepare('SELECT * FROM accounts WHERE username=? OR email=?')
    .get(String(usernameOrEmail || ''), String(usernameOrEmail || ''));
  return verifyAccountPassword(a, password) ? { account: a, token: newSession(a.id) } : null;
}
const SENTINEL_HASHES = new Set(['!replicated-no-login', '!locked-no-password']);
// Verify a sentinel-hash account against CF auth and plant a local
// scrypt hash. Returns 'ok' | 'bad' | 'unavailable'. Only ever called
// for sentinel hashes (a real local hash that fails is just wrong —
// proxying it would turn CMO into a CF password-guessing oracle and
// burn CF quota on every typo). Callers are already IP-throttled.
async function cfVerifyAndPlant(account, password) {
  if (!CF_AUTH_BASE || !account || !SENTINEL_HASHES.has(account.pass_hash)) return 'bad';
  const pw = String(password || '');
  if (!pw || SENTINEL_HASHES.has(pw)) return 'bad';
  let r;
  try {
    r = await fetch(CF_AUTH_BASE + '/connect/token', { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password',
        username: account.username, password: pw }),
      signal: AbortSignal.timeout(8000) });
  } catch { return 'unavailable'; }
  if (r.status >= 500) return 'unavailable';
  if (!r.ok) return 'bad';
  const bodyJson = await r.json().catch(() => null);
  if (!bodyJson?.access_token) return 'bad';
  // Conditional plant: never overwrite a hash set concurrently
  // (password change / another login winning the race).
  try { db.prepare('UPDATE accounts SET pass_hash=? WHERE id=? AND pass_hash=?')
    .run(hashPass(pw), account.id, account.pass_hash); } catch { /* login still ok */ }
  return 'ok';
}
async function loginAsync(usernameOrEmail, password) {
  const local = login(usernameOrEmail, password);
  if (local) return local;
  const a = db.prepare('SELECT * FROM accounts WHERE username=? OR email=?')
    .get(String(usernameOrEmail || ''), String(usernameOrEmail || ''));
  const verdict = await cfVerifyAndPlant(a, password);
  if (verdict === 'ok') return { account: a, token: newSession(a.id) };
  return verdict === 'unavailable' ? { unavailable: true } : null;
}
// Full CF /connect/token success body (auth.app.ts): access + rotating
// refresh token, scope string and the key kludge, on every grant.
// accountId/username are VM extras kept for existing failover clients.
// Without JWT_SECRET the access token is the opaque VM session (CF
// refuses 500 instead; VM stays usable locally — see report caveat).
function tokenResponse(res, account, opts = {}) {
  const access = JWT_SECRET ? mintCfJwt(account, opts) : newSession(account.id);
  return json(res, 200, { access_token: access,
    expires_in: JWT_SECRET ? 86400 : SESSION_TTL_MS / 1000, token_type: 'Bearer',
    refresh_token: issueRefreshToken(account.id), scope: TOKEN_SCOPE, key: TOKEN_KEY,
    accountId: account.id, username: account.username });
}
const oauthError = (res, error, description) =>
  json(res, 400, { error, error_description: description });
// CF parseBirthday/isJuniorBirthday (domain accounts-db.ts).
function parseBirthday(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (date.getUTCFullYear() !== +m[1] || date.getUTCMonth() !== +m[2] - 1 ||
      date.getUTCDate() !== +m[3] || date.getTime() > Date.now()) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - +m[1];
  if (now.getUTCMonth() + 1 < +m[2] || (now.getUTCMonth() + 1 === +m[2] && now.getUTCDate() < +m[3])) age--;
  return age > 120 ? null : { birthday: m[0], junior: age < 13 };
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
  const info = repl.tx(() => {
    const r = db.prepare('INSERT INTO chat_messages(thread_id,account_id,body,created_at) VALUES(?,?,?,?)')
      .run(threadId, accountId, text, now);
    const rid = repl.replId(Number(r.lastInsertRowid));
    db.prepare('UPDATE chat_messages SET replication_id=? WHERE id=?').run(rid, r.lastInsertRowid);
    repl.enqueue('chat_message', rid, 'append', repl.payloads.messagePayload(
      db.prepare('SELECT * FROM chat_messages WHERE id=?').get(r.lastInsertRowid)));
    return r; });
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

// ---- photos (metadata only; bytes stay CF/R2) ----
// Accessibility: 0 private, 1 public, 2 friends (apps/api images.ts).
// VM has no friend graph yet, so friends-visible = owner-only here
// (fail-closed, never wider than CF). Slideshow serves public only —
// CF's slideshow also lists Accessibility 0, which social treats as
// private; VM deliberately does not reproduce that leak.
const photoUrl = r => r.url || `${IMG_BASE_URL}/${r.image_name}`;
const canSeePhoto = (r, callerId) =>
  r.accessibility === 1 || (callerId !== null && callerId === r.player_id);
const savedImageDTO = r => ({ Id: r.id, Type: r.type, Accessibility: r.accessibility,
  AccessibilityLocked: false, ImageName: r.image_name, Description: r.description ?? null,
  PlayerId: r.player_id, TaggedPlayerIds: JSON.parse(r.tagged_ids || '[]'),
  RoomId: r.room_id ?? null, PlayerEventId: r.player_event_id ?? null,
  CreatedAt: r.created_at, CheerCount: r.cheer_count, CommentCount: r.comment_count });
const imagesPlayerDTO = r => ({ Accessibility: r.accessibility, AccessibilityLocked: false,
  CheerCount: r.cheer_count, CommentCount: r.comment_count, CreatedAt: r.created_at,
  Description: r.description ?? null, ImageName: r.image_name,
  PlayerEventId: r.player_event_id ?? null, PlayerId: r.player_id,
  RoomId: r.room_id ?? null, SavedImageId: r.id, SavedImageType: r.type });
const imageMetadataDTO = r => ({ SavedImageId: r.id, ImageName: r.image_name,
  PlayerId: r.player_id, RoomId: r.room_id ?? 0, PlayerEventId: r.player_event_id ?? 0,
  ClubId: 0, Description: r.description ?? '', Accessibility: r.accessibility,
  AccessibilityLocked: false, SavedImageType: r.type, CreatedAt: r.created_at,
  CheerCount: r.cheer_count, CommentCount: r.comment_count });
const socialPhotoDTO = r => ({ id: r.id, imageName: r.image_name, url: photoUrl(r),
  takenAt: r.created_at,
  visibility: r.accessibility === 1 ? 'public' : r.accessibility === 2 ? 'friends' : 'private',
  roomId: r.room_id ?? null,
  roomName: r.room_id ? (db.prepare('SELECT name FROM rooms WHERE id=?').get(r.room_id)?.name ?? null) : null,
  cheerCount: r.cheer_count, description: r.description ?? null });
const getPhotoById = id => db.prepare('SELECT * FROM photos WHERE id=?').get(id);
const getPhotoByName = name => db.prepare('SELECT * FROM photos WHERE image_name=?').get(name);
const pageOf = u => ({ skip: Math.max(0, +u.searchParams.get('skip') || 0),
  take: Math.min(100, Math.max(1, +u.searchParams.get('take') || 100)) });
const visToAcc = v => v === 'public' ? 1 : v === 'friends' ? 2 : v === 'private' ? 0 : -1;

// ---- Flux social reads (CMO-seeded tables; CF accounts.app.ts shapes) ----
// Seeded tables (account_blob, image, flux_social_links,
// flux_social_privacy, flux_photo_visibility) exist only after a sync
// seed — every read guards on the table existing so a fresh DB answers
// empty/404/401 instead of 500. account_blob.data carries SENSITIVE
// fields (password hashes, platform/device ids, IPs): social DTOs are
// built field-by-field from a whitelist, never by spreading the blob.
const NO_STORE = 'private, no-store';
const PUBLIC_CACHE = 'public, max-age=30, stale-while-revalidate=60';
const PUBLIC_CACHE_SHORT = 'public, max-age=5, stale-while-revalidate=30';
const hasTable = name => !!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
// Website session: opaque token, only its SHA-256 hex is stored in
// flux_social_links (expires_at in SECONDS). Header-only, like CF.
function websiteSessionId(req) {
  const m = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
  const token = m ? m[1].trim() : '';
  if (!token || !hasTable('flux_social_links')) return null;
  try {
    const row = db.prepare(
      'SELECT account_id, expires_at FROM flux_social_links WHERE session_hash=?')
      .get(sha256(token));
    if (!row || !(row.expires_at > Math.floor(Date.now() / 1000))) return null;
    return row.account_id;
  } catch { return null; }
}
// Either credential: website session first, then VM session / CF JWT.
const socialAuthedId = (req, url) => websiteSessionId(req) ?? authedId(req, url);
function hasLiveWebsiteSession(accountId) {
  if (!hasTable('flux_social_links')) return false;
  try {
    const row = db.prepare(
      'SELECT expires_at FROM flux_social_links WHERE account_id=?').get(accountId);
    return !!row && row.expires_at > Math.floor(Date.now() / 1000);
  } catch { return false; }
}
const DEFAULT_PRIVACY = { showProfile: true, showRooms: true,
  showPhotos: true, showInventions: true };
// Missing table/row/column = all visible (CF default). SELECT * so a
// pre-show_inventions table still reads (undefined !== 0 = visible).
function privacyOf(accountId) {
  if (!hasTable('flux_social_privacy')) return { ...DEFAULT_PRIVACY };
  try {
    const row = db.prepare(
      'SELECT * FROM flux_social_privacy WHERE account_id=?').get(accountId);
    if (!row) return { ...DEFAULT_PRIVACY };
    return { showProfile: row.show_profile !== 0, showRooms: row.show_rooms !== 0,
      showPhotos: row.show_photos !== 0, showInventions: row.show_inventions !== 0 };
  } catch { return { ...DEFAULT_PRIVACY }; }
}
function privacyMap(accountIds) {
  const map = new Map(accountIds.map(id => [id, { ...DEFAULT_PRIVACY }]));
  if (!accountIds.length || !hasTable('flux_social_privacy')) return map;
  try {
    const rows = db.prepare(`SELECT * FROM flux_social_privacy
      WHERE account_id IN (${accountIds.map(() => '?').join(',')})`).all(...accountIds);
    for (const row of rows) map.set(row.account_id, {
      showProfile: row.show_profile !== 0, showRooms: row.show_rooms !== 0,
      showPhotos: row.show_photos !== 0, showInventions: row.show_inventions !== 0 });
  } catch { /* defaults stand */ }
  return map;
}
// Whitelisted social account view: accounts row + named blob fields
// only. Null when neither row nor blob exists (unknown account).
function socialAccount(accountId) {
  const row = getAccount(accountId);
  let blob = null;
  if (hasTable('account_blob')) {
    try {
      const r = db.prepare(
        'SELECT data FROM account_blob WHERE account_id=?').get(accountId);
      if (r) { try { blob = JSON.parse(r.data) || {}; } catch { blob = {}; } }
    } catch { blob = null; }
  }
  if (!row && !blob) return null;
  const b = blob || {};
  const str = v => typeof v === 'string' && v !== '' ? v : null;
  return {
    accountId,
    username: str(b.username) ?? row?.username ?? null,
    displayName: str(b.displayName) ?? row?.display_name ?? null,
    profileImage: str(b.profileImage),
    bannerImage: str(b.bannerImage),
    displayEmoji: str(b.displayEmoji),
    personalPronouns: str(b.personalPronouns),
    createdAt: b.createdAt ?? row?.created_at ?? null,
    isDeveloper: truthy(b.isDeveloper),
    isModerator: truthy(b.isModerator),
    isVolunteerModerator: truthy(b.isVolunteerModerator),
    hasPlus: truthy(b.hasPlus),
    isJunior: truthy(b.isJunior) || truthy(row?.is_junior),
    level: typeof b.level === 'number' && Number.isFinite(b.level) ? b.level
      : typeof b.Level === 'number' && Number.isFinite(b.Level) ? b.Level : 1,
    xp: typeof b.xp === 'number' && Number.isFinite(b.xp) ? b.xp
      : typeof b.XP === 'number' && Number.isFinite(b.XP) ? b.XP : 0,
    // Setup flags only (booleans) — never the birthday value itself.
    setup: {
      credentials: typeof b.setup?.credentials === 'boolean'
        ? b.setup.credentials : Boolean(str(b.username) ?? row?.username),
      birthday: typeof b.setup?.birthday === 'boolean'
        ? b.setup.birthday : Boolean(b.birthday),
      avatar: b.setup?.avatar === true,
      orientationSeeded: b.setup?.orientationSeeded === true,
    },
  };
}
const creatorDTO = a => ({ accountId: a.accountId, username: a.username,
  displayName: a.displayName, profileImage: a.profileImage });
// In-game photos live in the seeded `image` table (columns + data
// JSON); bytes stay on the CF img worker. Visibility comes from
// flux_photo_visibility; no row = private (CF rule).
function photoVisibilities(accountId) {
  const map = new Map();
  if (!hasTable('flux_photo_visibility')) return map;
  try {
    for (const r of db.prepare(
      'SELECT image_id, visibility FROM flux_photo_visibility WHERE account_id=?')
      .all(accountId))
      map.set(r.image_id, r.visibility === 'public' ? 'public' : 'private');
  } catch { /* missing table/columns = all private */ }
  return map;
}
function imageRowsForAccount(accountId, limit = 100) {
  if (!hasTable('image')) return [];
  try {
    return db.prepare('SELECT * FROM image WHERE player_id=? ORDER BY id DESC LIMIT ?')
      .all(accountId, limit);
  } catch {
    try { // seeded image table without player_id column: read the blob
      return db.prepare(`SELECT * FROM image
        WHERE json_extract(data, '$.PlayerId')=? ORDER BY rowid DESC LIMIT ?`)
        .all(accountId, limit);
    } catch { return []; }
  }
}
function imageRowById(imageId) {
  if (!hasTable('image')) return null;
  try {
    return db.prepare('SELECT * FROM image WHERE id=?').get(imageId) ?? null;
  } catch {
    try {
      return db.prepare("SELECT * FROM image WHERE json_extract(data, '$.Id')=?")
        .get(imageId) ?? null;
    } catch { return null; }
  }
}
function imageData(row) {
  try { return JSON.parse(row?.data || '{}') || {}; } catch { return {}; }
}
const imageOwnerId = row => row.player_id ?? imageData(row).PlayerId ?? null;
function fluxPhotoDTO(row, visibility) {
  const d = imageData(row);
  const imageId = row.id ?? d.Id ?? null;
  const imageName = row.image_name || d.ImageName || '';
  return { imageId, id: imageId, imageName,
    imageUrl: imageName ? `${IMG_BASE_URL}/${imageName}` : null,
    roomId: row.room_id ?? d.RoomId ?? null,
    takenAt: d.CreatedAt ?? null, visibility };
}
function publicPhotoCount(accountId) {
  const vis = photoVisibilities(accountId);
  if (![...vis.values()].includes('public')) return 0;
  return imageRowsForAccount(accountId, 100000)
    .filter(r => vis.get(r.id ?? imageData(r).Id) === 'public').length;
}

// ---- watch / videos catalog (apps/videos shapes) ----
const BUILTIN_VIDEOS = {
  'big-buck-bunny': ['Big Buck Bunny (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4'],
  'elephants-dream': ['Elephants Dream (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4'],
  'for-bigger-blazes': ['For Bigger Blazes (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4'],
  'for-bigger-escapes': ['For Bigger Escapes (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4'],
  'for-bigger-fun': ['For Bigger Fun (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4'],
  'for-bigger-joyrides': ['For Bigger Joyrides (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyrides.mp4'],
  'for-bigger-meltdowns': ['For Bigger Meltdowns (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerMeltdowns.mp4'],
  'sintel': ['Sintel (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4'],
  'tears-of-steel': ['Tears of Steel (sample)', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4'],
};
function videoCatalog() {
  const out = new Map(Object.entries(BUILTIN_VIDEOS)
    .map(([id, [title, url]]) => [id, { id, title, url }]));
  for (const r of db.prepare('SELECT * FROM videos').all())
    out.set(r.id, { id: r.id, title: r.title, url: r.url });
  // VIDEOS_MAP env wins, same parsing as the CF videos worker.
  try {
    const parsed = JSON.parse(process.env.VIDEOS_MAP || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      for (const [id, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && /^https?:\/\//.test(v)) out.set(id, { id, title: id, url: v });
        else if (v && typeof v.url === 'string' && /^https?:\/\//.test(v.url))
          out.set(id, { id, title: typeof v.title === 'string' ? v.title : id, url: v.url });
      }
  } catch { /* malformed var ignored, like CF */ }
  return out;
}
function extractYouTubeId(input) {
  const t = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t;
  for (const re of [/[?&]v=([A-Za-z0-9_-]{11})/, /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /\/embed\/([A-Za-z0-9_-]{11})/, /\/shorts\/([A-Za-z0-9_-]{11})/, /\/live\/([A-Za-z0-9_-]{11})/]) {
    const m = re.exec(t); if (m) return m[1];
  }
  return null;
}

// ---- matchmaking room-instance stub (apps/match shapes) ----
// Join allocation is real VM state (reuse public instance / create /
// private), but the realtime session is not: photonRoomId names the
// instance for a relay/Photon layer that still lives outside the VM.
const instanceDTO = r => ({ roomInstanceId: r.id, roomId: r.room_id,
  subRoomId: r.sub_room_id, roomInstanceType: r.room_instance_type,
  location: r.location || '', dataBlob: r.data_blob || '', eventId: 0, clubId: 0, roomCode: '',
  photonRegion: PHOTON_REGION, photonRegionId: PHOTON_REGION,
  photonRoomId: r.photon_room_id, name: r.name, maxCapacity: r.max_capacity,
  isFull: instanceMembers(r.id).length >= r.max_capacity,
  isPrivate: !!r.is_private, isInProgress: !!r.is_in_progress,
  EncryptVoiceChat: false, matchmakingPolicy: 0, createdAt: r.created_at });
const instanceV2DTO = r => { const d = instanceDTO(r); return {
  RoomInstanceId: d.roomInstanceId, RoomId: d.roomId, SubRoomId: d.subRoomId,
  Location: d.location, EventId: 0, ClubId: 0, RoomCode: '', Name: d.name,
  MaxCapacity: d.maxCapacity, IsFull: d.isFull, IsPrivate: d.isPrivate,
  IsInProgress: d.isInProgress, EncryptVoiceChat: false,
  RoomInstanceType: d.roomInstanceType, MatchmakingPolicy: 0 }; };
const instanceMembers = id => db.prepare(
  `SELECT account_id FROM instance_members WHERE instance_id=?
   AND (last_seen=0 OR last_seen>=?) ORDER BY joined_at`).all(id, Date.now() - MEMBER_TTL_MS)
  .map(r => r.account_id);
const getInstance = id => db.prepare('SELECT * FROM room_instances WHERE id=?').get(id);
function createInstance({ roomId, subRoomId = 1, ownerId, name, isPrivate = 0, type = 0,
    maxCapacity = 4, location = '', dataBlob = '' }) {
  // photonRoomId is a UUID like CF (crypto.randomUUID), shared by joiners.
  const info = db.prepare(`INSERT INTO room_instances(room_id,sub_room_id,owner_id,name,location,
    data_blob,max_capacity,is_private,room_instance_type,photon_room_id,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(roomId, subRoomId, ownerId, name, location, dataBlob, maxCapacity, isPrivate, type,
      crypto.randomUUID(), new Date().toISOString());
  return getInstance(Number(info.lastInsertRowid));
}
function joinInstance(instance, accountId) {
  db.prepare('DELETE FROM instance_members WHERE account_id=?').run(accountId);
  db.prepare('INSERT OR REPLACE INTO instance_members VALUES(?,?,?,?)')
    .run(instance.id, accountId, Date.now(), Date.now());
  touchPresence(accountId, instance.name.replace(/^\^/, '') || 'lobby');
  return instance;
}
const currentInstanceOf = accountId => {
  const row = db.prepare(`SELECT instance_id FROM instance_members WHERE account_id=?
    AND (last_seen=0 OR last_seen>=?)`).get(accountId, Date.now() - MEMBER_TTL_MS);
  return row ? getInstance(row.instance_id) : null;
};
// ---- Tachyon relay registry (mirror of match/src/tachyon-relay.ts) ----
// The HF relay Space POSTs its live public host:port (Ed25519-signed, or
// TACHYON_RELAY_TOKEN bearer) and heartbeats every minute; connection-info
// hands it out only while fresh (TTL 180s), never stale.
function parseRelayHostPort(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(v.trim());
  if (!m) return null;
  const o = m.slice(1, 5).map(Number), port = Number(m[5]);
  if (o.some(x => x > 255) || port < 1 || port > 65535) return null;
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224) return null;
  return `${o.join('.')}:${port}`;
}
const readRelay = () => db.prepare('SELECT * FROM tachyon_relay WHERE slot=1').get() || null;
function liveRelay(now = Date.now()) {
  const r = readRelay(); if (!r) return null;
  if (now - r.heartbeat_at > RELAY_TTL_MS || r.heartbeat_at > now + 300_000) return null;
  return r;
}
const configuredPool = () => TACHYON_HOST_PORT.split(',').map(x => x.trim()).filter(Boolean)
  .map((hostPort, i) => ({ hostPort, serverId: `tachyon-${i + 1}` }));
const staticPoolServed = () =>
  !(TACHYON_RELAY_PUBKEY || TACHYON_RELAY_TOKEN) || TACHYON_STATIC_FALLBACK;
function tachyonServerFor(roomInstanceId) {
  if (!(roomInstanceId > 0)) return { hostPort: '', serverId: '' };
  const live = liveRelay();
  if (live) return { hostPort: live.host_port, serverId: 'tachyon-1' };
  const pool = staticPoolServed() ? configuredPool() : [];
  return pool.length ? pool[roomInstanceId % pool.length] : { hostPort: '', serverId: '' };
}
function verifyRelayRequest(req, rawBody) {
  const nowSec = Math.floor(Date.now() / 1000);
  const auth = req.headers.authorization || '';
  if (TACHYON_RELAY_TOKEN && auth.startsWith('Bearer ')) {
    const given = auth.slice(7).trim();
    if (given.length !== TACHYON_RELAY_TOKEN.length ||
        !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TACHYON_RELAY_TOKEN)))
      return { ok: false, error: 'bad token' };
    const ts = Number.parseInt(req.headers['x-relay-timestamp'] || '', 10);
    return { ok: true, signedAt: Number.isInteger(ts) ? ts : nowSec };
  }
  const sig = req.headers['x-relay-signature'] || '';
  const tsRaw = req.headers['x-relay-timestamp'] || '';
  if (!TACHYON_RELAY_PUBKEY) return { ok: false, error: 'relay auth not configured' };
  if (!sig || !tsRaw) return { ok: false, error: 'missing signature' };
  const ts = Number.parseInt(tsRaw, 10);
  if (!Number.isInteger(ts) || String(ts) !== tsRaw.trim()) return { ok: false, error: 'bad timestamp' };
  if (Math.abs(nowSec - ts) > 300) return { ok: false, error: 'stale timestamp' };
  try {
    // Raw 32-byte Ed25519 public key -> SPKI DER (fixed 12-byte prefix).
    const key = crypto.createPublicKey({ key: Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(TACHYON_RELAY_PUBKEY, 'base64')]), format: 'der', type: 'spki' });
    const valid = crypto.verify(null,
      Buffer.from(`${req.method}\n/relay/tachyon\n${tsRaw.trim()}\n${rawBody}`),
      key, Buffer.from(sig, 'base64'));
    return valid ? { ok: true, signedAt: ts } : { ok: false, error: 'bad signature' };
  } catch (e) { return { ok: false, error: `signature check failed: ${e.message}` }; }
}
function mintPhotonToken(accountId) {
  if (!JWT_SECRET) return '';
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const bodyPart = b64url(JSON.stringify({ sub: String(accountId), 'rn.platid': '',
    'rn.plat': '0', 'rn.deviceclass': '0', 'rn.env': 'prod',
    exp: Math.floor(Date.now() / 1000) + 86400, aud: PHOTON_REALTIME_APP_ID }));
  return `${head}.${bodyPart}.${crypto.createHmac('sha256', JWT_SECRET)
    .update(`${head}.${bodyPart}`).digest('base64url')}`;
}
// Scene fields for an instance: CF room_blob (seeded/synced full room JSON,
// SubRooms[].UnitySceneId/DataBlob/MaxPlayers) wins, room columns fallback.
// Empty location = client rejects session ("unknown scene location ID").
function roomScene(room, subRoomId) {
  let location = room.scene_location || '', dataBlob = room.data_blob || '',
    maxCapacity = room.max_capacity > 0 ? room.max_capacity : 4;
  try {
    const row = db.prepare('SELECT data FROM room_blob WHERE room_id=?').get(room.id);
    const subs = row ? JSON.parse(row.data)?.SubRooms : null;
    const sub = Array.isArray(subs)
      ? (subs.find(x => x?.SubRoomId === subRoomId) ?? subs[0]) : null;
    if (sub) {
      if (typeof sub.UnitySceneId === 'string' && sub.UnitySceneId) location = sub.UnitySceneId;
      const blob = sub.CurrentSave?.DataBlob || sub.DataBlob;
      if (typeof blob === 'string' && blob) dataBlob = blob;
      if (typeof sub.MaxPlayers === 'number' && sub.MaxPlayers > 0) maxCapacity = sub.MaxPlayers;
    }
  } catch { /* malformed blob: column fallback */ }
  return { location, dataBlob, maxCapacity };
}
const EMPTY_CORRELATION_ID = '00000000-0000-0000-0000-000000000000';
function matchmakeReply(res, p, b, u, errorCode, instance) {
  const correlationId = String(b?.CorrelationId || b?.correlationId ||
    u.searchParams.get('CorrelationId') || u.searchParams.get('correlationId') || EMPTY_CORRELATION_ID);
  if (p.startsWith('/matchmake/v2/') || p.startsWith('/matchmake/invite/'))
    return json(res, 200, { ErrorCode: errorCode, CorrelationId: correlationId,
      RoomInstance: instance ? instanceV2DTO(instance) : null });
  return json(res, 200, { errorCode, result: errorCode,
    roomInstance: instance ? instanceDTO(instance) : null, correlationId });
}

// ---- econ fail-closed proxy (balance/purchase authority = CF) ----
function queueEconIntent(req, p, rawBody, reason) {
  // Fail-closed queueing: a purchase attempted while CF econ is down
  // is recorded (no auth token stored) so the intent is never silently
  // lost, but it is NEVER auto-replayed — buyItem has no idempotency
  // key, so replay could double-spend. Reconciliation is manual /
  // client retry; the queue row is the audit trail.
  try {
    const info = db.prepare(`INSERT INTO econ_queue(account_id,method,path,body,reason,created_at)
      VALUES(?,?,?,?,?,?)`).run(authedId(req, null), req.method, p,
      String(rawBody || '').slice(0, 4000), reason, Date.now());
    return Number(info.lastInsertRowid);
  } catch { return null; }
}
async function econProxy(req, res, p, rawBody) {
  if (!CF_ECON_BASE) {
    const queueId = req.method === 'GET' ? null : queueEconIntent(req, p, rawBody, 'econ_authority_cf');
    return json(res, 503, { success: false, error: 'econ_authority_cf', queued: queueId !== null, queueId,
      message: 'Balance/purchase are served by Cloudflare econ; VM never spends (no dual-spend). Set CF_ECON_BASE to proxy, or route this path to CF.' });
  }
  try {
    const r = await fetch(CF_ECON_BASE + p, { method: req.method,
      headers: { authorization: req.headers.authorization || '',
        'content-type': req.headers['content-type'] || 'application/json' },
      body: req.method === 'GET' ? undefined : rawBody,
      signal: AbortSignal.timeout(8000) });
    const text = await r.text();
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json',
      'access-control-allow-origin': '*', 'cache-control': 'private, no-store' });
    return res.end(text);
  } catch {
    const queueId = req.method === 'GET' ? null : queueEconIntent(req, p, rawBody, 'econ_authority_unreachable');
    return json(res, 503, { success: false, error: 'econ_authority_unreachable', queued: queueId !== null, queueId,
      message: 'Cloudflare econ unreachable; purchase/balance fail closed, nothing spent on VM. Intent queued for reconciliation, never auto-replayed.' });
  }
}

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
  const u = new URL(req.url, 'http://x'); const m = req.method;
  // The client fetches orientation rooms as //rooms on the ns host
  // (see server/apps/ns ns.app.ts); collapse that one double-slash.
  const p = u.pathname.replace(/^\/{2,}(rooms(?:\/|$))/, '/$1');
  try {
    if (m === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization' }); return res.end(); }

    // ---- nameserver discovery (game client fetches GET / first) ----
    if (p === '/' && m === 'GET')
      return json(res, 200, discoveryDoc(req),
        { 'cache-control': 'public, max-age=300, stale-while-revalidate=3600' });

    // ---- existing hot paths (unchanged shapes) ----
    if (p === '/health') {
      let dbWritable = false;
      try { db.prepare('SELECT 1').get();
        if (DB_PATH === ':memory:') dbWritable = true;
        else { fs.accessSync(path.dirname(path.resolve(DB_PATH)), fs.constants.W_OK);
          if (fs.existsSync(DB_PATH)) fs.accessSync(DB_PATH, fs.constants.W_OK);
          dbWritable = true; } } catch { dbWritable = false; }
      let replication = null;
      try { replication = repl.status(); } catch { /* health stays dbWritable-driven */ }
      let takeover = null;
      try {
        const sentinel = db.prepare(
          `SELECT COUNT(*) n FROM accounts WHERE pass_hash IN ('!replicated-no-login','!locked-no-password')`).get().n;
        const econQueued = db.prepare(
          'SELECT COUNT(*) n FROM econ_queue WHERE resolved_at IS NULL').get().n;
        const room47 = !!db.prepare(
          `SELECT 1 FROM rooms WHERE id=47 AND name='RecHolidayMarket'`).get();
        takeover = { econProxyConfigured: !!CF_ECON_BASE,
          authProxyConfigured: !!CF_AUTH_BASE, jwtParityConfigured: !!JWT_SECRET,
          sentinelHashAccounts: sentinel, econQueuedIntents: econQueued, room47Present: room47,
          playerSubscriptions: db.prepare('SELECT COUNT(*) n FROM player_subscription').get().n,
          outboundProven: replication?.outboundProven ?? false,
          inboundProven: replication?.inboundProven ?? false };
      } catch { /* health stays dbWritable-driven */ }
      return json(res, dbWritable ? 200 : 503, { ok: dbWritable, dbWritable, journalMode,
        uptime_s: (Date.now() - started) / 1000 | 0, online: onlineCount(), reqs, replication, takeover });
    }
    if (p === '/fluxsocial/stats') return json(res, 200, { playersOnline: onlineIds().length,
      accounts: refreshCache().accounts },
      { 'cache-control': 'public, max-age=15, stale-while-revalidate=60' });
    if (p === '/player/heartbeat' && m === 'POST') {
      const id = authedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req);
      if (b.accountId != null && +b.accountId !== id)
        return json(res, 403, { success: false, error: 'accountId does not match token' });
      touchPresence(id, b.room || undefined);
      db.prepare('UPDATE instance_members SET last_seen=? WHERE account_id=?').run(Date.now(), id);
      const inst = currentInstanceOf(id);
      // VM fields + CF match playerPayload shape in one body.
      return json(res, 200, { ok: true, online: onlineCount(), nextHeartbeatSec: 60,
        playerId: id, isOnline: true, errorCode: 0, statusVisibility: 0,
        roomInstance: inst ? instanceDTO(inst) : null });
    }
    if (p === '/api/bootstrap') {
      // Public bundle anonymously; account/presence/targeted
      // announcements only for the token's own account (a bare
      // ?accountId= no longer reads another player's bundle).
      const id = authedId(req, u) ?? 0;
      return json(res, 200, { accountId: id, online: onlineCount(), presence: id ? presence.get(id) || null : null,
        account: id ? accountDTO(getAccount(id)) : null, announcements: id ? announcementsFor(id) : refreshCache().ann,
        featuredRooms: refreshCache().rooms,
        config: { pollSec: 30, heartbeatSec: 60, imageCacheSec: 86400 }, serverTime: Date.now() });
    }
    if (p === '/api/client-commands/poll') {
      const id = authedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const take = () => { const rows = db.prepare('SELECT id,body FROM commands WHERE account_id=? AND delivered=0').all(id);
        if (rows.length) db.prepare('UPDATE commands SET delivered=1 WHERE account_id=? AND delivered=0').run(id);
        return rows; };
      let rows = take(); if (rows.length) return json(res, 200, { commands: rows });
      await new Promise(r => { const s = waiters.get(id) || new Set(); s.add(r); waiters.set(id, s);
        setTimeout(() => { s.delete(r); r(); }, 25000); });
      return json(res, 200, { commands: take() });
    }
    if (p === '/api/client-commands' && m === 'POST') {
      // Server->client commands: ADMIN_TOKEN may target anyone; a
      // player token may only queue for itself. Unauth = 401 (was:
      // anyone could push commands to any accountId).
      const given = (req.headers.authorization || '').replace(/^Bearer /i, '');
      const isAdmin = !!ADMIN_TOKEN && given.length === ADMIN_TOKEN.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN));
      const id = authedId(req, u);
      if (!isAdmin && id === null) return json(res, 401, { success: false, error: 'auth required' });
      const b = await body(req);
      const target = +b.accountId || id || 0;
      if (!isAdmin && target !== id)
        return json(res, 403, { success: false, error: 'cannot queue commands for another account' });
      db.prepare('INSERT INTO commands(account_id,body,created_at) VALUES(?,?,?)').run(target, JSON.stringify(b.command || {}), Date.now());
      (waiters.get(target) || []).forEach(r => r());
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
      const passHash = hashPass(password); // scrypt outside the write tx
      const account = repl.tx(() => {
        const info = db.prepare('INSERT INTO accounts(username,display_name,email,pass_hash,created_at) VALUES(?,?,?,?,?)')
          .run(username, displayName, email, passHash, Date.now());
        const rid = repl.replId(Number(info.lastInsertRowid));
        db.prepare('UPDATE accounts SET replication_id=? WHERE id=?').run(rid, info.lastInsertRowid);
        const a = getAccount(info.lastInsertRowid);
        repl.enqueue('account', rid, 'upsert', repl.payloads.accountPayload(a));
        return a; });
      return json(res, 200, { success: true, token: newSession(account.id), account: accountDTO(account) });
    }
    if (p === '/fluxsocial/login' && m === 'POST') {
      if (throttled(req)) return json(res, 429, { success: false, error: 'Too many attempts — wait a minute and try again.' });
      const b = await body(req);
      const r = await loginAsync(b.username || b.email, b.password);
      if (r?.unavailable) return json(res, 503, { success: false, error: 'auth_authority_unreachable', message: 'Login authority unreachable; try again shortly.' });
      if (!r) return json(res, 401, { success: false, error: 'Invalid username or password.' });
      return json(res, 200, { success: true, token: r.token, account: accountDTO(r.account) });
    }
    if (p === '/connect/token' && m === 'POST') { // game-client OAuth grants
      if (throttled(req)) return json(res, 429, { error: 'too_many_requests' });
      const b = await body(req);
      const str = v => typeof v === 'string' ? v : (typeof v === 'number' ? String(v) : '');
      const grantType = str(b.grant_type);
      const version = (str(b.ver) || str(b.version)).slice(0, 64) || undefined;
      // Fresh grants echo the posted platform like CF (unverified, claim
      // only — never a credential here); refresh takes it from the row.
      const postedPlatform = Number.parseInt(str(b.platform), 10);
      const freshOpts = { version,
        platform: Number.isNaN(postedPlatform) ? 0 : postedPlatform,
        platformId: str(b.platform_id).slice(0, 128) };

      if (grantType === 'create_account') {
        // Per-IP signup cap, CF default 3 (MAX_ACCOUNTS_PER_IP, 0 = off),
        // checked before minting so a refused signup leaves no row.
        const maxPerIpRaw = Number.parseInt(process.env.MAX_ACCOUNTS_PER_IP ?? '', 10);
        const maxPerIp = Number.isNaN(maxPerIpRaw) ? 3 : maxPerIpRaw;
        const ip = clientIp(req);
        if (maxPerIp > 0 && db.prepare('SELECT COUNT(*) n FROM accounts WHERE signup_ip=?')
            .get(ip).n >= maxPerIp)
          return oauthError(res, 'invalid_grant', 'too many accounts created from this network');
        // CF validation/shape: username optional (client prompts later),
        // display name/email/password/birthday validated when posted.
        const postedUsername = str(b.username).trim();
        if (postedUsername !== '') {
          if (!/^[A-Za-z0-9_]{3,20}$/.test(postedUsername))
            return oauthError(res, 'invalid_grant',
              'username must be 3-20 characters of letters, numbers, or underscore');
          if (db.prepare('SELECT 1 FROM accounts WHERE username=?').get(postedUsername))
            return oauthError(res, 'invalid_grant', 'username is already taken');
        }
        const displayName = (str(b.display_name) || str(b.displayName)).trim();
        if (displayName.length > 32 || /[\u0000-\u001f\u007f]/.test(displayName))
          return oauthError(res, 'invalid_grant', 'invalid display name');
        const email = str(b.email).trim();
        if (email !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
          return oauthError(res, 'invalid_grant', 'invalid email');
        const password = str(b.password);
        if (password !== '' && password.length < 6)
          return oauthError(res, 'invalid_grant', 'password must be at least 6 characters');
        const postedBirthday = str(b.birthday) || str(b.date_of_birth) || str(b.dateOfBirth);
        let junior = false;
        if (postedBirthday.trim() !== '') {
          const parsed = parseBirthday(postedBirthday);
          if (!parsed) return oauthError(res, 'invalid_grant', 'invalid birthday');
          junior = parsed.junior;
        }
        // VM accounts.username is NOT NULL UNIQUE and replication rejects
        // a nameless account, so a username-less CF signup gets a unique
        // placeholder here instead of CF's empty username (deviation:
        // the client's choose-username step has no VM endpoint yet).
        const username = postedUsername ||
          'player' + crypto.randomBytes(6).toString('hex');
        const passHash = password !== '' ? hashPass(password) : LOCKED;
        let account;
        try {
          account = repl.tx(() => {
            const info = db.prepare(`INSERT INTO accounts
              (username,display_name,email,pass_hash,created_at,signup_ip,is_junior)
              VALUES(?,?,?,?,?,?,?)`).run(username, displayName || username, email,
              passHash, Date.now(), ip, junior ? 1 : 0);
            const rid = repl.replId(Number(info.lastInsertRowid));
            db.prepare('UPDATE accounts SET replication_id=? WHERE id=?').run(rid, info.lastInsertRowid);
            const a = getAccount(info.lastInsertRowid);
            repl.enqueue('account', rid, 'upsert', repl.payloads.accountPayload(a));
            return a; });
        } catch (e) { // placeholder/username race on the UNIQUE index
          if (String(e.message).includes('UNIQUE'))
            return oauthError(res, 'invalid_grant', 'username is already taken');
          throw e;
        }
        return tokenResponse(res, account, freshOpts);
      }

      if (grantType === 'refresh_token') {
        const accountId = consumeRefreshToken(str(b.refresh_token));
        const account = accountId === null ? null : getAccount(accountId);
        if (!account)
          return oauthError(res, 'invalid_grant', 'refresh_token is invalid or expired');
        return tokenResponse(res, account, { version }); // platform from row/blob
      }

      if (grantType === 'cached_login')
        // No platform proof verification or link table on the VM: refuse
        // like CF does for an unverifiable platform_auth, never trust a
        // posted platform_id/account_id as a credential.
        return oauthError(res, 'invalid_grant', 'invalid or missing platform_auth');

      // password grant (CF fallback for absent/unrecognised grant_type):
      // account_id numeric, else username, else email (VM extra).
      const postedId = str(b.account_id).trim();
      const postedUsername = str(b.username).trim();
      const postedEmail = str(b.email).trim();
      let account = null;
      if (/^\d+$/.test(postedId)) account = getAccount(Number(postedId));
      else if (postedUsername !== '')
        account = db.prepare('SELECT * FROM accounts WHERE username=?').get(postedUsername);
      else if (postedEmail !== '')
        account = db.prepare('SELECT * FROM accounts WHERE email=?').get(postedEmail);
      else return oauthError(res, 'invalid_request', 'account_id or username is required');
      // Same error for unknown account / locked hash / wrong password:
      // no existence probing (CF wording).
      if (!verifyAccountPassword(account, b.password)) {
        const verdict = await cfVerifyAndPlant(account, b.password);
        if (verdict === 'unavailable')
          return json(res, 503, { error: 'temporarily_unavailable',
            error_description: 'login authority unreachable; retry' });
        if (verdict !== 'ok')
          return oauthError(res, 'invalid_grant', 'invalid account_id or password');
      }
      return tokenResponse(res, account, freshOpts);
    }
    if (p === '/fluxsocial/logout' && m === 'POST') {
      const mm = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      if (mm) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(mm[1].trim()));
      return json(res, 200, { success: true });
    }
    if (p === '/fluxsocial/me' && m === 'GET') {
      // Website session: exact CF shape (accounts.app.ts), whitelisted
      // blob fields only. Expired/unknown sessions fall through to the
      // VM-session/JWT check below, which 401s the same token.
      const webId = websiteSessionId(req);
      if (webId !== null) {
        const a = socialAccount(webId);
        return json(res, 200, {
          accountId: webId,
          username: a?.username ?? null,
          displayName: a?.displayName ?? null,
          profileImage: a?.profileImage ?? null,
          isJunior: a?.isJunior ?? false,
          setup: a?.setup ?? { credentials: false, birthday: false,
            avatar: false, orientationSeeded: false },
          isDeveloper: a?.isDeveloper ?? false,
          isModerator: a?.isModerator ?? false,
          isVolunteerModerator: a?.isVolunteerModerator ?? false,
          privacy: privacyOf(webId),
        }, { 'cache-control': NO_STORE });
      }
    }
    if ((p === '/fluxsocial/me' || p === '/account/me') && m === 'GET') {
      const claims = authedClaims(req, u);
      if (claims === null) return json(res, 401, { success: false, error: 'auth required' },
        { 'cache-control': NO_STORE });
      const a = getAccount(claims.id);
      // A CF-JWT account may have no VM-local row yet (CF is
      // DB-of-record): answer identity from the token, don't 401 a
      // valid CF login. Profile fields fill in after data migration.
      if (!a) return json(res, 200, { success: true, via: claims.via,
        account: { accountId: claims.id, id: claims.id, username: null, displayName: null },
        accountId: claims.id, id: claims.id, username: null,
        roles: claims.roles, plus: claims.plus, online: onlineIds().includes(claims.id) },
        { 'cache-control': NO_STORE });
      return json(res, 200, { success: true, via: claims.via, account: accountDTO(a), ...accountDTO(a),
        online: onlineIds().includes(claims.id) }, { 'cache-control': NO_STORE });
    }
    if (p === '/fluxsocial/status' && m === 'GET') {
      const id = socialAuthedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' },
        { 'cache-control': NO_STORE });
      return json(res, 200, { linked: hasLiveWebsiteSession(id), privacy: privacyOf(id) },
        { 'cache-control': NO_STORE });
    }
    if (p === '/fluxsocial/privacy' && m === 'GET') {
      const id = socialAuthedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' },
        { 'cache-control': NO_STORE });
      return json(res, 200, privacyOf(id), { 'cache-control': NO_STORE });
    }

    // ---- presence ----
    let mm2;
    if (p === '/api/presence/online' && m === 'GET')
      return json(res, 200, { playersOnline: onlineIds().length,
        players: onlineIds().map(id => ({ accountId: id, room: presence.get(id)?.room || 'lobby',
          seenAt: presence.get(id)?.seen })) });
    // CMO presence only — players heartbeating THIS server, never a
    // merged/invented count from elsewhere.
    if (p === '/fluxsocial/presence' && m === 'GET') {
      const players = onlineIds().map(id => ({ accountId: id,
        room: presence.get(id)?.room || 'lobby' }));
      return json(res, 200, { playersOnline: players.length, players, source: 'cmo' },
        { 'cache-control': PUBLIC_CACHE_SHORT });
    }

    // ---- Flux social public reads (seeded CMO data, privacy-gated) ----
    if (p === '/fluxsocial/rooms/public' && m === 'GET') {
      const take = Math.min(100, Math.max(1, +u.searchParams.get('take') || 100));
      // Over-fetch, then drop creators who hid their rooms, so the
      // page still fills to `take` when opt-outs sit at the top.
      const rows = db.prepare(`SELECT * FROM rooms WHERE accessibility=1
        ORDER BY visits DESC LIMIT ?`).all(take * 4);
      const privacy = privacyMap([...new Set(rows.map(r => r.creator_id))]);
      const visible = rows
        .filter(r => privacy.get(r.creator_id)?.showRooms !== false)
        .slice(0, take);
      return json(res, 200, { rooms: roomsDTO(visible), source: 'cmo' },
        { 'cache-control': PUBLIC_CACHE });
    }
    if (p === '/fluxsocial/creators/public' && m === 'GET') {
      const ids = [...new Set((u.searchParams.get('ids') || '').split(',')
        .map(s => s.trim()).filter(s => /^\d+$/.test(s)).map(Number)
        .filter(id => id > 0))].slice(0, 100);
      const privacy = privacyMap(ids);
      const creators = [];
      for (const id of ids) {
        if (privacy.get(id)?.showProfile === false) continue;
        const a = socialAccount(id);
        if (a) creators.push(creatorDTO(a));
      }
      return json(res, 200, { creators },
        { 'cache-control': 'public, max-age=60, stale-while-revalidate=300' });
    }
    if ((mm2 = /^\/fluxsocial\/profile\/public\/(\d+)$/.exec(p)) && m === 'GET') {
      const accountId = +mm2[1];
      const a = socialAccount(accountId);
      const privacy = privacyOf(accountId);
      if (!a || !privacy.showProfile)
        return json(res, 404, { success: false, error: 'no such player' },
          { 'cache-control': NO_STORE });
      return json(res, 200, {
        account: { accountId: a.accountId, username: a.username,
          displayName: a.displayName, profileImage: a.profileImage,
          bannerImage: a.bannerImage, displayEmoji: a.displayEmoji,
          personalPronouns: a.personalPronouns, createdAt: a.createdAt,
          isDeveloper: a.isDeveloper, isModerator: a.isModerator,
          hasPlus: a.hasPlus },
        level: a.level, xp: a.xp, friendCount: 0,
        roomCount: db.prepare('SELECT COUNT(*) n FROM rooms WHERE creator_id=?')
          .get(accountId).n,
        photoCount: privacy.showPhotos ? publicPhotoCount(accountId) : 0,
        online: onlineIds().includes(accountId),
        source: 'cmo',
      }, { 'cache-control': PUBLIC_CACHE_SHORT });
    }
    if ((mm2 = /^\/fluxsocial\/photos\/public\/(\d+)$/.exec(p)) && m === 'GET') {
      const accountId = +mm2[1];
      if (!privacyOf(accountId).showPhotos)
        return json(res, 200, { photos: [] }, { 'cache-control': PUBLIC_CACHE });
      const vis = photoVisibilities(accountId);
      const photos = imageRowsForAccount(accountId)
        .filter(r => vis.get(r.id ?? imageData(r).Id) === 'public')
        .map(r => fluxPhotoDTO(r, 'public'));
      return json(res, 200, { photos }, { 'cache-control': PUBLIC_CACHE });
    }
    if ((mm2 = /^\/fluxsocial\/photo\/(\d+)$/.exec(p)) && m === 'GET') {
      const row = imageRowById(+mm2[1]);
      if (!row) return json(res, 404, { success: false, error: 'photo not found' },
        { 'cache-control': NO_STORE });
      const ownerId = imageOwnerId(row);
      const visibility = ownerId === null ? 'private'
        : photoVisibilities(ownerId).get(row.id ?? imageData(row).Id) ?? 'private';
      const isOwner = ownerId !== null && socialAuthedId(req, u) === ownerId;
      if (visibility !== 'public' && !isOwner)
        return json(res, 404, { success: false, error: 'photo not found' },
          { 'cache-control': NO_STORE });
      const owner = ownerId === null ? null : socialAccount(ownerId);
      return json(res, 200, { photo: { ...fluxPhotoDTO(row, visibility),
        owner: owner ? creatorDTO(owner) : null } },
        { 'cache-control': visibility === 'public' && !isOwner ? PUBLIC_CACHE : NO_STORE });
    }
    if (p === '/fluxsocial/photos' && m === 'GET') {
      const id = socialAuthedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' },
        { 'cache-control': NO_STORE });
      if (!privacyOf(id).showPhotos)
        return json(res, 200, { photos: [] }, { 'cache-control': NO_STORE });
      const vis = photoVisibilities(id);
      const photos = imageRowsForAccount(id)
        .map(r => fluxPhotoDTO(r, vis.get(r.id ?? imageData(r).Id) ?? 'private'));
      return json(res, 200, { photos }, { 'cache-control': NO_STORE });
    }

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
      const room = repl.tx(() => {
        const info = db.prepare('INSERT INTO rooms(name,description,creator_id,accessibility,image_name,created_at) VALUES(?,?,?,?,?,?)')
          .run(name, String(b.description || b.Description || '').slice(0, 2000), id, acc, String(b.imageName || ''), Date.now());
        const rid = repl.replId(Number(info.lastInsertRowid));
        db.prepare('UPDATE rooms SET replication_id=? WHERE id=?').run(rid, info.lastInsertRowid);
        const r = db.prepare('SELECT * FROM rooms WHERE id=?').get(info.lastInsertRowid);
        repl.enqueue('room', rid, 'upsert', repl.payloads.roomPayload(r));
        return r; });
      return json(res, 200, { success: true, room: roomDTO(room) });
    }
    if ((p === '/fluxsocial/rooms' || p === '/rooms/createdby/me') && m === 'GET') {
      // Social form accepts the website session and honors showRooms;
      // the game form keeps VM-session/JWT auth and always lists own
      // rooms (privacy toggles govern the website, not My Rooms).
      const isSocial = p === '/fluxsocial/rooms';
      const id = isSocial ? socialAuthedId(req, u) : authedId(req, u);
      if (id === null) return json(res, 401, { success: false, error: 'auth required' },
        { 'cache-control': NO_STORE });
      if (isSocial && !privacyOf(id).showRooms)
        return json(res, 200, { rooms: [] }, { 'cache-control': NO_STORE });
      return json(res, 200, { rooms: roomsDTO(db.prepare(
        'SELECT * FROM rooms WHERE creator_id=? ORDER BY visits DESC LIMIT 100').all(id)) },
        { 'cache-control': NO_STORE });
    }
    if (p === '/rooms/favoritedby/me' && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      return json(res, 200, { rooms: roomsDTO(db.prepare(`SELECT r.* FROM rooms r JOIN room_favorites f ON f.room_id=r.id
        WHERE f.account_id=? ORDER BY r.visits DESC`).all(id)) });
    }
    if ((mm2 = /^\/rooms\/(\d+)\/interactionby\/me\/favorite$/.exec(p)) && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { success: false, error: 'auth required' });
      const roomId = +mm2[1];
      if (!db.prepare('SELECT 1 FROM rooms WHERE id=?').get(roomId)) return json(res, 404, { success: false, error: 'no such room' });
      const favorited = repl.tx(() => {
        const has = db.prepare('SELECT 1 FROM room_favorites WHERE account_id=? AND room_id=?').get(id, roomId);
        if (has) db.prepare('DELETE FROM room_favorites WHERE account_id=? AND room_id=?').run(id, roomId);
        else db.prepare('INSERT INTO room_favorites VALUES(?,?)').run(id, roomId);
        // Explicit set-state, never a bare toggle: replay cannot flip twice.
        const a = repl.replOf('accounts', id), r = repl.replOf('rooms', roomId);
        repl.enqueue('room_favorite', `${a}|${r}`, 'set',
          { accountReplicationId: a, roomReplicationId: r, present: !has });
        return !has; });
      return json(res, 200, { success: true, favorited });
    }
    if ((mm2 = /^\/rooms\/(\d+)$/.exec(p)) && m === 'GET') {
      const r = db.prepare('SELECT * FROM rooms WHERE id=?').get(+mm2[1]);
      if (!r || (r.accessibility === 0 && authedId(req, u) !== r.creator_id))
        return json(res, 404, { success: false, error: 'no such room' });
      const dto = roomDTO(r);
      return json(res, 200, { room: dto, ...dto,
        playersOnline: onlineIds().filter(id => presence.get(id)?.room === r.name).length });
    }

    // ---- subscriptions (clubs worker parity; was entirely missing, so
    // GET /subscription/subscriberCount/:id 404'd on CMO while CF
    // answered) ---- player_subscription mirrors CF migration 0028;
    // writes enqueue a 'subscription' set-state event in the same tx.
    // MembershipType: None=0 Member=10 Creator=100 (domain enum).
    {
      const subCount = id => db.prepare(
        'SELECT COUNT(*) n FROM player_subscription WHERE subscribed_to_id=?').get(id).n;
      const isSub = (me, target) => me !== null && me !== target && !!db.prepare(
        'SELECT 1 FROM player_subscription WHERE subscriber_id=? AND subscribed_to_id=?')
        .get(me, target);
      const memberType = (me, target) => me === target ? 100 : isSub(me, target) ? 10 : 0;
      const subResult = (res2, me, target, subscribed) => {
        const n = subCount(target);
        const mt = subscribed ? 10 : 0;
        const dto = { AccountId: target, CreatorAccountId: target, ClubId: target,
          SubscriberCount: n, IsSubscribed: subscribed,
          MembershipType: mt, MyMembershipType: mt };
        return json(res2, 200, { success: true, error: '', value: dto, ...dto,
          accountId: target, clubId: target, subscriberCount: n,
          isSubscribed: subscribed }, { 'cache-control': 'no-store' });
      };
      const setSub = (me, target, present) => repl.tx(() => {
        if (present) db.prepare(
          'INSERT OR IGNORE INTO player_subscription(subscriber_id,subscribed_to_id) VALUES(?,?)')
          .run(me, target);
        else db.prepare(
          'DELETE FROM player_subscription WHERE subscriber_id=? AND subscribed_to_id=?')
          .run(me, target);
        const a = repl.replOf('accounts', me), b = repl.replOf('accounts', target);
        if (a && b) repl.enqueue('subscription', `${a}|${b}`, 'set',
          { subscriberReplicationId: a, subscribedToReplicationId: b, present });
      });
      if ((mm2 = /^\/subscription\/subscriberCount\/(\d+)$/.exec(p)) && m === 'GET')
        return json(res, 200, subCount(+mm2[1])); // bare JSON integer, like CF
      if (p === '/subscription/mine/member' && m === 'GET') {
        const me = authedId(req, u); if (me === null) return json(res, 200, []);
        const mine = db.prepare(`SELECT s.subscribed_to_id a,
          (SELECT COUNT(*) FROM player_subscription x WHERE x.subscribed_to_id=s.subscribed_to_id) n
          FROM player_subscription s WHERE s.subscriber_id=?`).all(me)
          .map(r => ({ AccountId: r.a, ClubId: r.a, SubscriberCount: r.n,
            MembershipType: 10, MyMembershipType: 10 }));
        if (!mine.some(r => r.AccountId === me)) mine.push({ AccountId: me, ClubId: me,
          SubscriberCount: subCount(me), MembershipType: 100, MyMembershipType: 100 });
        return json(res, 200, mine);
      }
      if ((mm2 = /^\/subscription\/details\/(\d+)$/.exec(p)) && m === 'GET') {
        const target = +mm2[1], me = authedId(req, u), n = subCount(target);
        const subscribed = isSub(me, target), mt = memberType(me, target);
        return json(res, 200, { accountId: target, clubId: target, subscriberCount: n,
          isSubscribed: subscribed, AccountId: target, ClubId: target,
          SubscriberCount: n, IsSubscribed: subscribed, MembershipType: mt,
          MyMembershipType: mt, IsCreator: me === target });
      }
      if (/^\/subscription\/details\/[^/]+$/.test(p) && m === 'GET')
        return json(res, 200, {}); // named subscription (rrplus): CF returns {}
      if (p === '/subscription/my/subscriptions' && m === 'GET') {
        const me = authedId(req, u); if (me === null) return json(res, 200, []);
        return json(res, 200, db.prepare(
          'SELECT subscribed_to_id v FROM player_subscription WHERE subscriber_id=?')
          .all(me).map(r => r.v));
      }
      if (p === '/subscription/my/subscribers' && m === 'GET') {
        const me = authedId(req, u); if (me === null) return json(res, 200, []);
        return json(res, 200, db.prepare(
          'SELECT subscriber_id v FROM player_subscription WHERE subscribed_to_id=?')
          .all(me).map(r => r.v));
      }
      if (p === '/subscription/top/creators' && m === 'GET')
        return json(res, 200, db.prepare(`SELECT subscribed_to_id v FROM player_subscription
          GROUP BY subscribed_to_id ORDER BY COUNT(*) DESC LIMIT 50`).all().map(r => r.v));
      if (p === '/subscription/top/creators/count' && m === 'GET')
        return json(res, 200, db.prepare(
          'SELECT COUNT(DISTINCT subscribed_to_id) n FROM player_subscription').get().n);
      if ((mm2 = /^\/subscription\/(\d+)\/subscribers$/.exec(p)) && m === 'GET')
        return json(res, 200, db.prepare(
          'SELECT subscriber_id v FROM player_subscription WHERE subscribed_to_id=?')
          .all(+mm2[1]).map(r => r.v));
      if ((mm2 = /^\/subscription\/(\d+)\/subscriptions$/.exec(p)) && m === 'GET')
        return json(res, 200, db.prepare(
          'SELECT subscribed_to_id v FROM player_subscription WHERE subscriber_id=?')
          .all(+mm2[1]).map(r => r.v));
      if ((mm2 = /^\/(?:subscription\/(?:subscribe\/|player\/)?(\d+)(?:\/subscribe)?|subscriptions\/v1\/(\d+))$/.exec(p))
          && (m === 'POST' || m === 'PUT')) {
        const me = authedId(req, u);
        if (me === null) return json(res, 401, { success: false, error: 'Unauthorized', value: null });
        const target = +(mm2[1] ?? mm2[2]);
        if (target > 0 && target !== me) setSub(me, target, true);
        return subResult(res, me, target, true);
      }
      if ((mm2 = /^\/(?:subscription\/(?:unsubscribe\/(\d+)|(\d+)\/unsubscribe)|subscriptions\/v1\/(\d+)\/unsubscribe|subscription\/(\d+))$/.exec(p))
          && (m === 'DELETE' || m === 'POST')) {
        const me = authedId(req, u);
        if (me === null) return json(res, 401, { success: false, error: 'Unauthorized', value: null });
        const target = +(mm2[1] ?? mm2[2] ?? mm2[3] ?? mm2[4]);
        setSub(me, target, false);
        return subResult(res, me, target, false);
      }
      // Subscription-club DTO the profile Subscribe button loads.
      // VM has no real clubs table, so this is always the CF fallback
      // shape keyed by the creator's account id.
      if ((mm2 = /^\/club\/(\d+)$/.exec(p)) && m === 'GET') {
        const clubId = +mm2[1], me = authedId(req, u), n = subCount(clubId);
        const mt = memberType(me, clubId);
        return json(res, 200, { ClubId: clubId, Name: 'Subscription', Description: '',
          Category: 'Social', Visibility: 1, Joinability: 0, AllowJuniors: true,
          MainImageName: 'DefaultImgPurple', ClubType: 1, ClubhouseRoomId: null,
          CreatorAccountId: clubId, IsRRO: false, MinLevel: 0, State: 0,
          MemberCount: n, SubscriberCount: n, IsSubscribed: isSub(me, clubId),
          MembershipType: mt, MyMembershipType: mt });
      }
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
      const t = repl.tx(() => {
        const info = db.prepare('INSERT INTO chat_threads(name,created_by,created_at) VALUES(?,?,?)')
          .run(String(b.name || '').slice(0, 64), id, Date.now());
        for (const member of members) db.prepare('INSERT OR IGNORE INTO chat_members VALUES(?,?)').run(info.lastInsertRowid, member);
        const rid = repl.replId(Number(info.lastInsertRowid));
        db.prepare('UPDATE chat_threads SET replication_id=? WHERE id=?').run(rid, info.lastInsertRowid);
        const row = db.prepare('SELECT * FROM chat_threads WHERE id=?').get(info.lastInsertRowid);
        repl.enqueue('chat_thread', rid, 'upsert', repl.payloads.threadPayload(row));
        return row; });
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
      repl.tx(() => {
        const present = p.endsWith('/add');
        if (present) db.prepare('INSERT OR REPLACE INTO item_wishlist VALUES(?,?,?,?)')
          .run(id, key, JSON.stringify(b), new Date().toISOString());
        else db.prepare('DELETE FROM item_wishlist WHERE account_id=? AND item_key=?').run(id, key);
        const a = repl.replOf('accounts', id);
        repl.enqueue('wishlist_item', `${a}|${key}`, 'set',
          { accountReplicationId: a, itemKey: key, present, item: present ? b : null }); });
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
        repl.tx(() => {
          db.prepare(`INSERT INTO announcement(announcement_id,title,body,image_name,link_uri,link_label,created_by,target_account_ids)
            VALUES(?,?,?,?,?,?,?,?)`).run(annId, title, text, String(b.imageName || ''), String(b.linkUri || ''),
            String(b.linkLabel || ''), +b.createdBy || 0, targets?.length ? JSON.stringify(targets) : null);
          repl.enqueue('announcement', String(annId), 'upsert', repl.payloads.announcementPayload(
            db.prepare('SELECT * FROM announcement WHERE announcement_id=?').get(annId))); });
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
        const deleted = repl.tx(() => {
          const info = db.prepare('DELETE FROM announcement WHERE announcement_id=?').run(+b.announcementId || 0);
          if (info.changes) repl.enqueue('announcement', String(+b.announcementId), 'delete',
            { announcementId: +b.announcementId });
          return info.changes; });
        if (!deleted) return json(res, 404, { success: false, error: 'no such announcement' });
        return json(res, 200, { success: true, deleted: +b.announcementId });
      }
    }

    // ---- player settings (CF playersettings parity; was missing, so
    // CMO-route clients lost every setting write) ----
    if (p === '/playersettings' && (m === 'GET' || m === 'PUT' || m === 'DELETE')) {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const readAll = () => Object.fromEntries(db.prepare(
        'SELECT key, value FROM player_settings WHERE account_id=?').all(id)
        .map(r => [r.key, r.value]));
      if (m === 'GET') {
        let stored = readAll();
        if (Object.keys(stored).length === 0) {
          stored = { 'Recroom.OOBE': '77', 'TUTORIAL_COMPLETE_MASK': '0',
            'FIRST_TIME_IN_FLAGS': '0', 'Recroom.AccountCreation.HasStarted': 'true',
            'Recroom.AccountCreation.HasChosenUsername': 'false',
            'Recroom.AccountCreation.HasCreatedPassword': 'false' };
          const ins = db.prepare('INSERT OR IGNORE INTO player_settings VALUES(?,?,?)');
          for (const [k, v] of Object.entries(stored)) ins.run(id, k, v);
        }
        return json(res, 200, Object.entries(stored)
          .filter(([k]) => k !== '__repl_probe')
          .map(([Key, Value]) => ({ PlayerId: id, Key, Value })));
      }
      const b = await body(req);
      const rid = repl.replOf('accounts', id);
      if (m === 'PUT') {
        const entries = (Array.isArray(b) ? b : [b])
          .map(e => ({ key: String(e?.key ?? e?.Key ?? '').slice(0, 128),
                       value: String(e?.value ?? e?.Value ?? '') }))
          .filter(e => e.key);
        if (entries.length) repl.tx(() => {
          for (const { key, value } of entries) {
            db.prepare(`INSERT INTO player_settings VALUES(?,?,?)
              ON CONFLICT(account_id,key) DO UPDATE SET value=excluded.value`).run(id, key, value);
            if (rid) repl.enqueue('settings', `${rid}|${key}`, 'set',
              { accountReplicationId: rid, key, value });
          } });
        res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end();
      }
      // DELETE: value null = tombstone the peer applies as a delete.
      const keys = (Array.isArray(b) ? b : [b?.key ?? b?.Key ?? u.searchParams.get('key')])
        .map(k => String(k ?? '').slice(0, 128)).filter(Boolean);
      if (keys.length) repl.tx(() => {
        for (const key of keys) {
          db.prepare('DELETE FROM player_settings WHERE account_id=? AND key=?').run(id, key);
          if (rid) repl.enqueue('settings', `${rid}|${key}`, 'set',
            { accountReplicationId: rid, key, value: null });
        } });
      res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end();
    }

    // ---- replication (relay-only; REPL_TOKEN unset = disabled) ----
    if (p.startsWith('/replication/')) {
      if (!REPL_TOKEN) return json(res, 503, { success: false, error: 'replication_disabled' });
      const given = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (given.length !== REPL_TOKEN.length ||
          !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(REPL_TOKEN)))
        return json(res, 401, { success: false, error: 'unauthorized' });
      if (p === '/replication/apply' && m === 'POST') {
        const b = await body(req);
        const events = Array.isArray(b) ? b : b.events;
        if (!Array.isArray(events) || events.length > 500)
          return json(res, 400, { success: false, error: 'events_array_max_500_required' });
        return json(res, 200, { success: true, results: repl.applyEvents(events) });
      }
      if (p === '/replication/outbox' && m === 'GET')
        return json(res, 200, { success: true,
          ...repl.pendingOutbox(u.searchParams.get('after'), u.searchParams.get('limit')) });
      if (p === '/replication/outbox/ack' && m === 'POST') {
        const b = await body(req);
        return json(res, 200, { success: true, acked: repl.ackOutbox(b.ids) });
      }
      if (p === '/replication/outbox/prune' && m === 'POST') {
        const b = await body(req);
        const days = Math.min(Math.max(+b.deliveredBeforeDays || 30, 1), 3650);
        return json(res, 200, { success: true,
          pruned: repl.pruneDelivered(Date.now() - days * 86400_000) });
      }
      if (p === '/replication/probe' && m === 'POST') {
        const ev = repl.enqueueProbe();
        if (!ev) return json(res, 409, { success: false, error: 'no_cf_origin_account_to_probe' });
        return json(res, 200, { success: true, enqueued: ev.idempotencyKey });
      }
      if (p === '/replication/status' && m === 'GET')
        return json(res, 200, { success: true, ...repl.status() });
      // Relay heartbeat after EVERY pass, with detail {ok, errors}:
      // a successful pass proves the pipe while idle; a failing pass
      // records poll+error so health reports upstream_error instead
      // of going stale. No detail (legacy relay) = successful pass.
      if (p === '/replication/heartbeat' && m === 'POST') {
        const b = await body(req);
        const detail = b && typeof b === 'object' && ('ok' in b || 'errors' in b)
          ? { ok: b.ok !== false,
              errors: (Array.isArray(b.errors) ? b.errors : [])
                .map(e => String(e).slice(0, 300)).slice(0, 10) }
          : null;
        return json(res, 200, { success: true, ...repl.noteRelayContact(Date.now(), detail) });
      }
      return json(res, 404, { success: false, error: 'not found' });
    }

    // ---- photos: metadata CRUD + visibility (bytes stay CF/R2) ----
    if (p === '/api/images/v2/named' && m === 'GET') return json(res, 200, []);
    if (p === '/api/images/v4/uploadsaved' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      // Byte upload: fail closed to CF img/R2. VM registers metadata
      // for an already-stored ImageName/URL only.
      if ((req.headers['content-type'] || '').includes('multipart/form-data'))
        return json(res, 415, { success: false, error: 'photo_bytes_stay_cf',
          message: 'Upload bytes to the CF img worker/R2, then register metadata here with {ImageName, imgMeta}.' });
      const b = await body(req);
      const meta = (b.imgMeta && typeof b.imgMeta === 'object') ? b.imgMeta
        : (() => { try { return JSON.parse(b.imgMeta || '{}'); } catch { return {}; } })();
      let imageName = String(b.ImageName || b.imageName || meta.ImageName || '').trim();
      let url = null;
      if (/^https?:\/\//.test(imageName)) { url = imageName;
        try { imageName = decodeURIComponent(new URL(imageName).pathname.replace(/^\//, '')); } catch { /* keep */ } }
      if (!imageName || imageName.includes('..') || imageName.startsWith('/') || imageName.length > 512)
        return json(res, 400, { error: 'ImageName (CF/R2 key or URL) is required' });
      const existing = getPhotoByName(imageName);
      if (existing) {
        if (existing.player_id !== id) return json(res, 409, { error: 'ImageName already registered to another account' });
        return json(res, 200, { ...savedImageDTO(existing), SavedImageId: existing.id });
      }
      const num = v => typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
      const acc = num(meta.accessibility) ?? num(meta.Accessibility) ?? num(b.accessibility) ??
        (meta.isPublic === true ? 1 : meta.isPublic === false ? 0 : 0);
      const info = db.prepare(`INSERT INTO photos(image_name,url,player_id,type,accessibility,
        description,room_id,player_event_id,tagged_ids,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(imageName, url, id, num(meta.savedImageType) ?? num(b.savedImageType) ?? 1,
          [0, 1, 2].includes(acc) ? acc : 0,
          typeof (meta.description ?? b.description) === 'string' ? (meta.description ?? b.description).slice(0, 2000) : null,
          (num(meta.roomId) ?? num(b.roomId)) > 0 ? (num(meta.roomId) ?? num(b.roomId)) : null,
          num(meta.playerEventId) > 0 ? num(meta.playerEventId) : null,
          JSON.stringify(Array.isArray(meta.playerIds) ? meta.playerIds.filter(Number.isInteger) : []),
          new Date().toISOString());
      const created = getPhotoById(Number(info.lastInsertRowid));
      return json(res, 200, { ...savedImageDTO(created), SavedImageId: created.id });
    }
    if (p === '/api/images/v1/deletesaved' && m === 'DELETE') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const imageName = typeof b.ImageName === 'string' ? b.ImageName : '';
      if (!imageName) return json(res, 400, { error: 'ImageName is required' });
      const image = getPhotoByName(imageName);
      if (!image) return json(res, 404, { error: 'not found' });
      if (image.player_id !== id) return json(res, 403, { error: 'Not your image' });
      db.prepare('DELETE FROM photo_cheers WHERE photo_id=?').run(image.id);
      db.prepare('DELETE FROM photos WHERE id=?').run(image.id);
      // Metadata gone; the R2 object is CF's to delete.
      return json(res, 200, { success: true, bytesDeleted: false, bytesAuthority: 'cf-r2' });
    }
    if ((mm2 = /^\/api\/images\/v4\/room\/(\d+)$/.exec(p)) && m === 'GET') {
      const { skip, take } = pageOf(u);
      const filter = +u.searchParams.get('filter') || 0;
      const sort = +u.searchParams.get('sort') || 0;
      const rows = db.prepare(`SELECT * FROM photos WHERE room_id=? AND accessibility=1
        ${filter ? 'AND type=?' : ''} ORDER BY ${sort === 1 ? 'cheer_count DESC,' : ''} id DESC LIMIT ? OFFSET ?`)
        .all(...(filter ? [+mm2[1], filter, take, skip] : [+mm2[1], take, skip]));
      return json(res, 200, rows.map(savedImageDTO));
    }
    if ((mm2 = /^\/api\/images\/v[45]\/player\/(\d+)$/.exec(p)) && m === 'GET') {
      const { skip, take } = pageOf(u);
      const sort = +u.searchParams.get('sort') || 0;
      const rows = db.prepare(`SELECT * FROM photos WHERE player_id=? AND accessibility=1
        ORDER BY ${sort === 1 ? 'cheer_count DESC,' : ''} id DESC LIMIT ? OFFSET ?`)
        .all(+mm2[1], take, skip);
      return json(res, 200, rows.map(imagesPlayerDTO));
    }
    if ((mm2 = /^\/api\/images\/v3\/feed\/player\/(\d+)$/.exec(p)) && m === 'GET') {
      const { skip, take } = pageOf(u);
      const rows = db.prepare(`SELECT * FROM photos WHERE accessibility=1 AND
        (player_id=? OR tagged_ids LIKE ?) ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(+mm2[1], `%${+mm2[1]}%`, take, skip)
        .filter(r => r.player_id === +mm2[1] || JSON.parse(r.tagged_ids || '[]').includes(+mm2[1]));
      return json(res, 200, rows.map(imagesPlayerDTO));
    }
    if (p === '/api/images/v1/slideshow' && m === 'GET') {
      const asked = +u.searchParams.get('take');
      const take = asked > 0 ? Math.min(asked, 100) : 10;
      const rows = db.prepare(`SELECT * FROM photos WHERE accessibility=1 AND type=1
        ORDER BY id DESC LIMIT ?`).all(take);
      return json(res, 200, { Images: rows.map(r => ({ SavedImageId: r.id,
          ImageName: r.image_name, url: photoUrl(r), PlayerId: r.player_id,
          username: getAccount(r.player_id)?.username ?? null, RoomId: r.room_id,
          roomName: r.room_id ? (db.prepare('SELECT name FROM rooms WHERE id=?').get(r.room_id)?.name ?? null) : null,
          CreatedAt: r.created_at, CheerCount: r.cheer_count, Description: r.description })),
        ValidTill: new Date(Date.now() + 2 * 60 * 1000).toISOString() });
    }
    if (p === '/api/images/v5/bulk' && m === 'GET') {
      const callerId = authedId(req, u);
      const ids = u.searchParams.getAll('ids').flatMap(s => s.split(','))
        .map(s => parseInt(s.trim(), 10)).filter(Number.isInteger);
      const out = [];
      for (const pid of ids) { const r = getPhotoById(pid);
        if (r && canSeePhoto(r, callerId)) out.push(savedImageDTO(r)); }
      return json(res, 200, out);
    }
    if (p === '/api/images/v6' && m === 'GET') {
      const name = u.searchParams.get('name') || '';
      if (!name) return json(res, 400, { error: 'name is required' });
      const r = getPhotoByName(name);
      if (!r || !canSeePhoto(r, authedId(req, u))) return json(res, 404, { error: 'not found' });
      return json(res, 200, imageMetadataDTO(r));
    }
    if ((mm2 = /^\/api\/images\/v6\/(\d+)$/.exec(p)) && m === 'GET') {
      const r = getPhotoById(+mm2[1]);
      if (!r || !canSeePhoto(r, authedId(req, u))) return json(res, 404, { error: 'not found' });
      return json(res, 200, imageMetadataDTO(r));
    }
    if (p === '/api/images/v1/cheer' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      if (typeof b.SavedImageId === 'number' && getPhotoById(b.SavedImageId)) {
        if (b.Cheer === true) db.prepare('INSERT OR IGNORE INTO photo_cheers VALUES(?,?)').run(id, b.SavedImageId);
        else db.prepare('DELETE FROM photo_cheers WHERE account_id=? AND photo_id=?').run(id, b.SavedImageId);
        db.prepare(`UPDATE photos SET cheer_count=(SELECT COUNT(*) FROM photo_cheers WHERE photo_id=?)
          WHERE id=?`).run(b.SavedImageId, b.SavedImageId);
      }
      return json(res, 200, { success: true });
    }
    if (p === '/api/images/v5/cheered/bulk' && (m === 'GET' || m === 'POST')) {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const rawIds = [...u.searchParams.getAll('id')];
      if (m === 'POST') { const raw = await readBody(req);
        for (const [k, v] of new URLSearchParams(raw)) if (k.toLowerCase() === 'id') rawIds.push(v);
        if (!rawIds.length) try { const j = JSON.parse(raw);
          for (const v of [].concat(j.id ?? j.ids ?? [])) rawIds.push(String(v)); } catch { /* form only */ } }
      const ids = rawIds.flatMap(s => String(s).split(','))
        .map(s => parseInt(s.trim(), 10)).filter(Number.isInteger);
      const cheered = new Set(db.prepare('SELECT photo_id FROM photo_cheers WHERE account_id=?')
        .all(id).map(r => r.photo_id));
      return json(res, 200, ids.map(pid => ({ SavedImageId: pid, IsCheered: cheered.has(pid) })));
    }
    if (p === '/api/images/v1/modifyaccessibility' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const toNum = v => { const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
        return Number.isInteger(n) ? n : undefined; };
      const acc = toNum(b.Accessibility) ?? toNum(b.accessibility) ??
        (b.isPublic === true || b.IsPublic === true ? 1
          : b.isPublic === false || b.IsPublic === false ? 0 : visToAcc(b.visibility));
      const pid = toNum(b.SavedImageId) ?? toNum(b.savedImageId) ?? toNum(b.Id) ?? toNum(b.id);
      const image = pid !== undefined ? getPhotoById(pid)
        : (b.ImageName || b.imageName) ? getPhotoByName(b.ImageName || b.imageName) : null;
      if (acc === undefined || acc < 0 || acc > 2 || (!pid && !b.ImageName && !b.imageName))
        return json(res, 400, { error: 'SavedImageId and Accessibility are required' });
      if (!image) return json(res, 404, { error: 'not found' });
      if (image.player_id !== id) return json(res, 403, { error: 'Not your photo' });
      db.prepare('UPDATE photos SET accessibility=? WHERE id=?').run(acc, image.id);
      return json(res, 200, savedImageDTO(getPhotoById(image.id)));
    }
    if (p === '/api/players/v1/playerPhotoTaggingSetting' && (m === 'GET' || m === 'PUT')) {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const read = () => { const r = db.prepare(
          "SELECT value FROM player_settings WHERE account_id=? AND key='playerPhotoTaggingSetting'").get(id);
        const n = parseInt(r?.value ?? '', 10); return Number.isNaN(n) ? 0 : n; };
      if (m === 'GET') return json(res, 200, read());
      const b = await body(req);
      const raw = b.Setting ?? b.setting;
      const setting = typeof raw === 'number' ? Math.trunc(raw)
        : typeof raw === 'string' && raw.trim() !== '' ? parseInt(raw, 10) : NaN;
      if (!Number.isInteger(setting)) return json(res, 200, read()); // no-op, like CF
      db.prepare(`INSERT INTO player_settings VALUES(?, 'playerPhotoTaggingSetting', ?)
        ON CONFLICT(account_id, key) DO UPDATE SET value=excluded.value`).run(id, String(setting));
      return json(res, 200, setting);
    }
    if ((mm2 = /^\/api\/social\/v1\/photos\/player\/(\d+)$/.exec(p)) && m === 'GET') {
      const playerId = +mm2[1]; const callerId = authedId(req, u);
      const { skip } = pageOf(u);
      const take = Math.min(100, Math.max(1, +u.searchParams.get('take') || 50));
      const rows = db.prepare('SELECT * FROM photos WHERE player_id=? ORDER BY id DESC LIMIT ? OFFSET ?')
        .all(playerId, take, skip).filter(r => canSeePhoto(r, callerId));
      return json(res, 200, { photos: rows.map(socialPhotoDTO), total: rows.length });
    }
    if ((mm2 = /^\/api\/social\/v1\/photos\/(\d+)$/.exec(p)) && m === 'PATCH') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const acc = visToAcc(b.visibility);
      if (acc < 0) return json(res, 400, { error: 'visibility must be public, friends, or private' });
      const image = getPhotoById(+mm2[1]);
      if (!image) return json(res, 404, { error: 'not found' });
      if (image.player_id !== id) return json(res, 403, { error: 'Not your photo' });
      db.prepare('UPDATE photos SET accessibility=? WHERE id=?').run(acc, image.id);
      return json(res, 200, socialPhotoDTO(getPhotoById(image.id)));
    }
    if (p === '/api/social/v1/photos/publish' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const acc = visToAcc(b.visibility);
      if (!b.imageName || acc < 0)
        return json(res, 400, { error: 'imageName and visibility are required' });
      const image = getPhotoByName(String(b.imageName));
      if (!image) return json(res, 404, { error: 'not found' });
      if (image.player_id !== id) return json(res, 403, { error: 'Not your photo' });
      db.prepare('UPDATE photos SET accessibility=?, room_id=?, description=? WHERE id=?')
        .run(acc, b.roomId === undefined ? image.room_id : (b.roomId ?? null),
          b.description === undefined ? image.description
            : (b.description === null ? null : String(b.description).slice(0, 2000)), image.id);
      return json(res, 200, socialPhotoDTO(getPhotoById(image.id)));
    }
    if (p === '/api/social/v1/photos/feed' && m === 'GET') {
      const callerId = authedId(req, u);
      const { skip } = pageOf(u);
      const take = Math.min(100, Math.max(1, +u.searchParams.get('take') || 50));
      const rows = db.prepare(`SELECT * FROM photos WHERE accessibility=1
        ${callerId !== null ? 'OR player_id=?' : ''} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...(callerId !== null ? [callerId, take, skip] : [take, skip]));
      return json(res, 200, { photos: rows.map(r => ({ ...socialPhotoDTO(r),
        photographerId: r.player_id, username: getAccount(r.player_id)?.username ?? null })) });
    }
    // Byte serving stays CF/R2: redirect, never proxy/store bytes.
    if (p.startsWith('/img/') && m === 'GET') {
      const key = p.slice('/img/'.length);
      if (!key || key.includes('..')) return json(res, 400, { error: 'bad image key' });
      res.writeHead(302, { location: `${IMG_BASE_URL}/${key}`,
        'access-control-allow-origin': '*' });
      return res.end();
    }

    // ---- watch / videos catalog read ----
    if (p === '/api/videos' && m === 'GET')
      return json(res, 200, { videos: [...videoCatalog().values()] });
    if (p === '/api/videos/lookup' && m === 'GET') {
      const requestedUrl = u.searchParams.get('url') || '';
      const vid = extractYouTubeId(requestedUrl);
      const entry = vid ? videoCatalog().get(vid) : undefined;
      return json(res, 200, { requestedUrl, video: entry || null });
    }
    if ((mm2 = /^\/api\/videos\/([^/]+)\/stream$/.exec(p)) && m === 'GET') {
      const entry = videoCatalog().get(decodeURIComponent(mm2[1]));
      if (!entry) return json(res, 404, { id: decodeURIComponent(mm2[1]), title: '', url: '' });
      res.writeHead(302, { location: entry.url, 'access-control-allow-origin': '*' });
      return res.end();
    }
    if ((mm2 = /^\/api\/videos\/([^/]+)$/.exec(p)) && m === 'GET') {
      const entry = videoCatalog().get(decodeURIComponent(mm2[1]));
      if (!entry) return json(res, 404, { id: decodeURIComponent(mm2[1]), title: '', url: '' });
      return json(res, 200, entry);
    }

    // ---- presence lifecycle (match worker /player/*) ----
    if (p === '/player/login' && m === 'POST') {
      const id = authedId(req, u); await body(req);
      if (id !== null) touchPresence(id);
      res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end();
    }
    if (p === '/player/exclusivelogin' && m === 'POST') { await body(req);
      return json(res, 200, { errorCode: 0 }); }
    if (p === '/player/logout' && m === 'POST') {
      const id = authedId(req, u); await body(req);
      if (id !== null) { presence.delete(id);
        db.prepare('DELETE FROM presence WHERE account_id=?').run(id);
        db.prepare('DELETE FROM instance_members WHERE account_id=?').run(id); }
      res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end();
    }
    if (p === '/player/notifydisconnect' && m === 'POST') { await body(req);
      res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end(); }
    if (p === '/player/qos' && m === 'GET') return json(res, 200, [
      { id: 'us-west1', address: '34.169.254.144:50000' },
      { id: 'europe-west1', address: '35.205.141.119:50000' },
      { id: 'asia-northeast1', address: '35.200.67.228:50000' },
      { id: 'us-east1', address: '34.73.244.122:50000' },
      { id: 'us-central1', address: '34.69.179.51:50000' },
      { id: 'northamerica-northeast1', address: '34.152.4.100:50000' }]);
    if ((p === '/player/photonregionpings' || p === '/player/gameserverregionpings') && m === 'PUT') {
      await body(req); res.writeHead(200, { 'access-control-allow-origin': '*' }); return res.end(); }
    if (p === '/tachyon' && m === 'GET') {
      const pid = Number.parseInt(u.searchParams.get('id') || '', 10);
      const inst = Number.isInteger(pid) && pid > 0 ? currentInstanceOf(pid) : null;
      return json(res, 200, inst ? inst.id : 0);
    }
    if (p === '/tachyon/shard' && m === 'GET') {
      const pid = Number.parseInt(u.searchParams.get('id') || '', 10);
      if (!Number.isInteger(pid) || pid <= 0)
        return json(res, 200, { shard: 'acc-invalid', roomInstanceId: 0 });
      const inst = currentInstanceOf(pid);
      return json(res, 200, inst ? { shard: `i${inst.id}`, roomInstanceId: inst.id }
        : { shard: `acc-${pid}`, roomInstanceId: 0 });
    }
    if (p === '/invite' && m === 'POST') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const to = +(b.playerId ?? b.PlayerId);
      if (!Number.isInteger(to) || to <= 0) return json(res, 400, { error: 'bad playerId' });
      const instId = +(b.roomInstanceId ?? b.RoomInstanceId) || currentInstanceOf(id)?.id || 0;
      const inst = instId ? getInstance(instId) : null;
      const info = db.prepare(`INSERT INTO room_invite(from_player_id,to_player_id,room_id,
        room_instance_id,created_at) VALUES(?,?,?,?,?)`)
        .run(id, to, inst?.room_id || 0, instId, Date.now());
      // No notify hub on VM: queue a client-command for the invitee instead.
      db.prepare('INSERT INTO commands(account_id,body,created_at) VALUES(?,?,?)').run(to,
        JSON.stringify({ type: 'roomInvite', roomInviteId: Number(info.lastInsertRowid),
          fromPlayerId: id, roomId: inst?.room_id || 0, roomInstanceId: instId }), Date.now());
      (waiters.get(to) || []).forEach(r => r());
      return json(res, 200, { RoomInviteId: Number(info.lastInsertRowid), FromPlayerId: id,
        ToPlayerId: to, RoomId: inst?.room_id || 0 });
    }

    // ---- matchmaking room-instance join stub ----
    if (p.startsWith('/matchmake/') && m === 'POST') {
      const id = authedId(req, u);
      if (id === null) return json(res, 401, { error: 'auth required' });
      const b = await body(req);
      const joinMode = +(b.JoinMode ?? b.joinMode) || 0; // 2 = private
      let mm3;
      if (p === '/matchmake/dorm' || p === '/matchmake/none') {
        if (p === '/matchmake/none') { const cur = currentInstanceOf(id);
          if (cur) { joinInstance(cur, id); return matchmakeReply(res, p, b, u, 0, cur); } }
        let dorm = db.prepare(`SELECT * FROM room_instances WHERE owner_id=? AND room_instance_type=2
          ORDER BY id DESC LIMIT 1`).get(id);
        if (!dorm) { const uname = getAccount(id)?.username;
          dorm = createInstance({ roomId: 0, ownerId: id, isPrivate: 1, type: 2, maxCapacity: 4,
            name: uname ? `@${uname}'s Dorm` : '@Dorm' }); }
        joinInstance(dorm, id);
        return matchmakeReply(res, p, b, u, 0, dorm);
      }
      if ((mm3 = /^\/matchmake\/(?:v2\/)?room\/([^/]+)(?:\/(\d+))?$/.exec(p))) {
        const roomKey = decodeURIComponent(mm3[1]);
        const room = /^\d+$/.test(roomKey)
          ? db.prepare('SELECT * FROM rooms WHERE id=?').get(+roomKey)
          : db.prepare('SELECT * FROM rooms WHERE name=? COLLATE NOCASE').get(roomKey);
        if (!room) return matchmakeReply(res, p, b, u, 20, null); // NoSuchRoom
        if (room.accessibility === 0 && room.creator_id !== id)
          return matchmakeReply(res, p, b, u, 25, null); // RoomIsPrivate
        const subRoomId = +(mm3[2] || 1);
        let instance = null;
        if (joinMode !== 2) {
          // CF getJoinableInstance: public, not full/disabled/in-progress,
          // and never the caller's current instance (same id hangs client).
          const curId = currentInstanceOf(id)?.id;
          const candidates = db.prepare(`SELECT * FROM room_instances WHERE room_id=? AND sub_room_id=?
            AND is_private=0 AND join_disabled=0 AND is_in_progress=0 ORDER BY id`).all(room.id, subRoomId);
          instance = candidates.find(c => c.id !== curId &&
            instanceMembers(c.id).length < c.max_capacity) || null;
        }
        if (!instance) instance = createInstance({ roomId: room.id, subRoomId, ownerId: id,
          name: room.name.startsWith('^') || room.name.startsWith('@') ? room.name : `^${room.name}`,
          isPrivate: joinMode === 2 ? 1 : 0, type: joinMode === 2 ? 1 : 0,
          ...roomScene(room, subRoomId) });
        joinInstance(instance, id);
        return matchmakeReply(res, p, b, u, 0, instance);
      }
      if ((mm3 = /^\/matchmake\/instance\/(\d+)$/.exec(p))) {
        const instance = getInstance(+mm3[1]);
        if (!instance) return matchmakeReply(res, p, b, u, 20, null);
        const members = instanceMembers(instance.id);
        if (instance.is_private && instance.owner_id !== id && !members.includes(id))
          return matchmakeReply(res, p, b, u, 26, null); // RoomInstanceIsPrivate
        if (instance.join_disabled) return matchmakeReply(res, p, b, u, 22, null);
        if (members.length >= instance.max_capacity && !members.includes(id))
          return matchmakeReply(res, p, b, u, 3, null); // InsufficientSpace
        joinInstance(instance, id);
        return matchmakeReply(res, p, b, u, 0, instance);
      }
      if ((mm3 = /^\/matchmake\/(?:v2\/)?player\/(\d+)$/.exec(p))) {
        const target = currentInstanceOf(+mm3[1]);
        if (!target) return matchmakeReply(res, p, b, u, 2, null); // PlayerNotOnline
        if (target.is_private && target.owner_id !== id)
          return matchmakeReply(res, p, b, u, 26, null);
        joinInstance(target, id);
        return matchmakeReply(res, p, b, u, 0, target);
      }
      if ((mm3 = /^\/matchmake\/invite\/(\d+)$/.exec(p))) {
        const inv = db.prepare('SELECT * FROM room_invite WHERE id=?').get(+mm3[1]);
        if (!inv || inv.to_player_id !== id) return matchmakeReply(res, p, b, u, 20, null);
        const instance = getInstance(inv.room_instance_id);
        if (!instance) return matchmakeReply(res, p, b, u, 20, null);
        if (instanceMembers(instance.id).length >= instance.max_capacity &&
            !instanceMembers(instance.id).includes(id))
          return matchmakeReply(res, p, b, u, 3, null);
        joinInstance(instance, id);
        return matchmakeReply(res, p, b, u, 0, instance);
      }
      // No club/event data replicated to VM yet: CF-shaped refusal, not 404.
      if (/^\/matchmake\/(club|event)\/\d+$/.test(p))
        return matchmakeReply(res, p, b, u, 20, null);
      return json(res, 404, { error: 'not found' });
    }
    if ((mm2 = /^\/room\/(\d+)\/instances$/.exec(p)) && m === 'GET') {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const room = db.prepare('SELECT * FROM rooms WHERE id=?').get(+mm2[1]);
      if (!room) return json(res, 404, { error: 'no such room' });
      if (room.creator_id !== id) return json(res, 403, { error: 'not your room' });
      return json(res, 200, db.prepare('SELECT * FROM room_instances WHERE room_id=? ORDER BY id')
        .all(room.id).map(r => ({ roomInstanceId: r.id, roomId: r.room_id,
          subRoomId: r.sub_room_id,
          isFull: instanceMembers(r.id).length >= r.max_capacity,
          createdAt: r.created_at, playerIds: instanceMembers(r.id) })));
    }
    if ((mm2 = /^\/roominstance\/(\d+)\/(reportjoinresult|inprogress|markprivate)$/.exec(p)) &&
        (m === 'POST' || m === 'PUT')) {
      const id = authedId(req, u); if (id === null) return json(res, 401, { error: 'auth required' });
      const instance = getInstance(+mm2[1]);
      if (!instance) return json(res, 404, { error: 'no such instance' });
      const members = instanceMembers(instance.id);
      if (instance.owner_id !== id && !members.includes(id))
        return json(res, 403, { error: 'not in this instance' });
      const b = await body(req);
      if (mm2[2] === 'inprogress')
        db.prepare('UPDATE room_instances SET is_in_progress=? WHERE id=?')
          .run(b.isInProgress === false || b.inProgress === false ? 0 : 1, instance.id);
      if (mm2[2] === 'markprivate')
        db.prepare('UPDATE room_instances SET is_private=1 WHERE id=?').run(instance.id);
      return json(res, 200, { success: true, roomInstance: instanceDTO(getInstance(instance.id)) });
    }
    if (p === '/player/connection-info' && m === 'GET') {
      const claims = authedClaims(req, u);
      if (claims === null) return json(res, 401, { error: 'auth required' });
      const inst = currentInstanceOf(claims.id) ||
        (+u.searchParams.get('roomInstanceId') ? getInstance(+u.searchParams.get('roomInstanceId')) : null);
      const tachyon = tachyonServerFor(inst?.id || 0);
      // Same envelope/fields as CF match: empty strings (not nulls) when
      // no relay is fresh, experiments verbatim (client networking flags).
      return json(res, 200, { success: true, error: null, value: {
        photonAuthToken: mintPhotonToken(claims.id),
        photonRealtimeAppId: PHOTON_REALTIME_APP_ID, photonVoiceAppId: PHOTON_VOICE_APP_ID,
        photonChatAppId: PHOTON_CHAT_APP_ID, photonRegion: PHOTON_REGION,
        photonRoomId: inst ? inst.photon_room_id : '',
        voiceConnectionInfo: tachyon.hostPort, voiceServerId: tachyon.serverId,
        experiments: { networkTransformSyncInterval: 10.0, shouldUseUnreliableOnChange: false,
          shouldAvoidDiscontinuityRPCs: true, shouldAvoidRedundantDiscontinuity: false,
          r2RuntimeStaticBaking: true, r2AutoEmbodiment: true,
          r2RuntimeStaticBakingMinShapeThreshold: 1, r2UseCheapReplicas: true,
          shouldUseGameServerNetworking: false } } });
    }
    if (p === '/relay/tachyon' && (m === 'POST' || m === 'DELETE')) {
      const raw = await readBody(req);
      const auth = verifyRelayRequest(req, raw);
      if (!auth.ok) return json(res, 401, { success: false, error: auth.error });
      if (m === 'DELETE') {
        const r = db.prepare('DELETE FROM tachyon_relay WHERE slot=1 AND signed_at<=?')
          .run(auth.signedAt);
        return json(res, 200, { success: true, removed: r.changes > 0 });
      }
      let payload; try { payload = JSON.parse(raw); }
      catch { return json(res, 400, { success: false, error: 'body must be JSON' }); }
      const hostPort = parseRelayHostPort(payload.hostPort);
      if (!hostPort) return json(res, 400, { success: false,
        error: 'hostPort must be a public IPv4 a.b.c.d:port' });
      const verified = typeof payload.verified === 'string' ? payload.verified.slice(0, 64) : '';
      if (!verified) return json(res, 400, { success: false, error: 'verified is required' });
      const cur = readRelay();
      if (cur && auth.signedAt < cur.signed_at)
        return json(res, 409, { success: false, error: 'out-of-order heartbeat' });
      const changed = !cur || cur.host_port !== hostPort, now = Date.now();
      db.prepare(`INSERT INTO tachyon_relay VALUES(1,?,?,?,?,?,?)
        ON CONFLICT(slot) DO UPDATE SET host_port=excluded.host_port,
        public_host=excluded.public_host, verified=excluded.verified,
        registered_at=excluded.registered_at, heartbeat_at=excluded.heartbeat_at,
        signed_at=excluded.signed_at`).run(hostPort,
        typeof payload.publicHost === 'string' ? payload.publicHost.slice(0, 255) : '',
        verified, changed ? now : cur.registered_at, now, auth.signedAt);
      return json(res, 200, { success: true, hostPort, changed, ttlSeconds: RELAY_TTL_MS / 1000 });
    }
    if (p === '/relay/tachyon' && m === 'GET') {
      const now = Date.now(), live = liveRelay(now), stored = live || readRelay();
      return json(res, 200, { live: !!live, hostPort: live?.host_port || '',
        publicHost: live?.public_host || '', verified: live?.verified || '',
        heartbeatAgeSeconds: stored ? Math.round((now - stored.heartbeat_at) / 1000) : null,
        registeredAgeSeconds: stored ? Math.round((now - stored.registered_at) / 1000) : null,
        ttlSeconds: RELAY_TTL_MS / 1000,
        fallbackPool: (staticPoolServed() ? configuredPool() : []).map(t => t.hostPort),
        staticFallback: staticPoolServed() ? 'on' : 'off',
        staticPoolIgnored: staticPoolServed() ? 0 : configuredPool().length });
    }

    // ---- store: catalog reads local, money fail-closed to CF ----
    if ((mm2 = /^\/api\/storefronts\/v3\/(?:giftdropstore\/)?([^/]+)$/.exec(p)) && m === 'GET') {
      const items = storeItems();
      const { skip, take } = pageOf(u);
      const sliced = u.searchParams.has('take') || u.searchParams.has('skip')
        ? items.slice(skip, skip + take) : items;
      return json(res, 200, { StorefrontId: mm2[1], StoreItems: sliced, items: sliced });
    }
    if (p === '/api/storefronts/v1/purchasableitems' && m === 'POST') {
      const b = await body(req);
      const purchasableIds = Array.isArray(b.PurchasableItemIds) ? b.PurchasableItemIds : [];
      const giftDropIds = Array.isArray(b.GiftDropIds) ? b.GiftDropIds : [];
      if (purchasableIds.length && giftDropIds.length)
        return json(res, 400, { error: 'Only one item id list may be populated per request' });
      const byGift = giftDropIds.length > 0;
      const items = storeItems();
      return json(res, 200, (byGift ? giftDropIds : purchasableIds).map(want =>
        items.find(it => (byGift ? it.GiftDrop?.GiftDropId : it.PurchasableItemId) === want ||
          String(it.id) === String(want)) ||
        { PurchasableItemId: byGift ? 0 : want, GiftDrop: { GiftDropId: byGift ? want : 0 } }));
    }
    if (/^\/api\/storefronts\/v4\/balance\/[^/]+$/.test(p) && m === 'GET') {
      if (authedId(req, u) === null) return json(res, 401, { error: 'auth required' });
      return econProxy(req, res, p, '');
    }
    if (((p === '/api/storefronts/v2/buyItem' || p === '/api/items/bulkpurchase' ||
          p === '/api/storefronts/v3/buyInvention' || p === '/api/CampusCard/v1/PurchaseWithTokens') && m === 'POST') ||
        (p === '/api/storefronts/v2/buyInvention' && m === 'GET')) {
      if (authedId(req, u) === null) return json(res, 401, { error: 'auth required' });
      return econProxy(req, res, p, m === 'GET' ? '' : await readBody(req));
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
