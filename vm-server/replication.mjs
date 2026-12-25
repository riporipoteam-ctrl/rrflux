// Transactional outbox replication between the VM server and Cloudflare.
//
// Model: every durable local write enqueues an event into `outbox` in the
// SAME SQLite transaction as the write itself, so an event can never be
// lost or emitted for a write that rolled back. A relay (see
// CF-REPLICATION.md) pulls pending events, POSTs them to the peer's
// /replication/apply, and acks. Inbound events are applied idempotently
// and NEVER re-enqueued (no echo loops).
//
// Conflict rules (per entity):
//   account / settings / room / chat_thread / announcement
//     last-writer-wins by (version, origin): higher lamport version wins,
//     origin string breaks ties lexicographically. Deletes are tombstones
//     in entity_versions so a stale create cannot resurrect a row.
//   room_favorite / wishlist_item
//     explicit set-state ({present:true|false}), never a bare "toggle",
//     so replaying an event cannot flip state twice. Same LWW ordering.
//   chat_message
//     append-only; deduped by idempotency key / replication id. Version
//     is ignored for ordering (origin createdAt is preserved).
//
// NEVER replicated (allowlist below is the enforcement, not a denylist):
//   econ/balance/wallet/currency/purchases/store catalogue, password
//   hashes, sessions/tokens, presence/heartbeats, client-commands.
//   Applying an account creates a profile shadow with a sentinel
//   pass_hash that can never log in; credential sync is a separate,
//   deliberate decision (see CF-REPLICATION.md).
//
// Identity: local AUTOINCREMENT ids collide across origins, so every
// replicated row carries replication_id = "<origin>:<localId>" and all
// cross-references in payloads use replication ids. REPL_ORIGIN must be
// set once per deployment and never changed.
//
// Seeded identity adoption: sync.mjs seeds this DB from a CF D1 export
// preserving CF numeric ids verbatim, but backfillIds() then scopes those
// rows as "<localOrigin>:<id>" (e.g. vm:5) while CF backfill emits
// "cf:5" for the same account/room/thread/message. Without adoption the
// account event conflicts on username forever (deferring every room/chat
// event that references it) and rooms/threads/messages duplicate. So an
// inbound event may ADOPT a seeded row: same numeric id plus corroborating
// fields (see canAdopt* below) rewrites replication_id to the remote id in
// place — local id, pass_hash, visits and all local references survive,
// pending outbox/entity-version/settings references are remapped, and no
// duplicate row is created. A same-id row WITHOUT corroboration (a native
// row that merely collided with a post-seed peer id) is never adopted:
// accounts stay `conflict`, other entities insert as distinct rows.
import crypto from 'node:crypto';

export const REPLICATED_ENTITIES = {
  account: ['upsert'],
  settings: ['set'],
  room: ['upsert'],
  room_favorite: ['set'],
  subscription: ['set'],
  chat_thread: ['upsert'],
  chat_message: ['append'],
  wishlist_item: ['set'],
  announcement: ['upsert', 'delete'],
};
const APPEND_ONLY = new Set(['chat_message']);
// Terminally rejected even though unknown: these must never replicate
// (econ authority stays CF; sessions/presence are ephemeral). Any OTHER
// unknown entity is a newer peer and defers instead (see applyEvent).
const NEVER_REPLICATED = new Set(['econ','balance','wallet','currency','purchase','session','presence']);

export const NO_LOGIN_HASH = '!replicated-no-login';

export function createReplication(db, { origin = process.env.REPL_ORIGIN || 'vm',
  // Presence only, never the value: health must not claim replication is
  // proven while the apply/outbox endpoints are disabled (503).
  tokenConfigured = !!process.env.REPL_TOKEN,
  // A relay pass is ~60s; 15min without relay contact (a successful
  // two-way pass heartbeat, or an applied event) means the relay is
  // stopped/stuck or the peer is unreachable — not proven live. Idle
  // with no new events is NOT stale: the heartbeat proves the pipe.
  healthyStaleMs = Math.max(1000, +process.env.REPL_HEALTH_STALE_MS || 15 * 60_000),
} = {}) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(origin)) throw new Error(`bad REPL_ORIGIN: ${origin}`);

  // ---- schema (idempotent; safe on existing DBs) ----
  db.exec(`
  CREATE TABLE IF NOT EXISTS outbox(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity TEXT NOT NULL, entity_id TEXT NOT NULL, op TEXT NOT NULL,
    payload TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, id);
  CREATE TABLE IF NOT EXISTS applied_events(
    idempotency_key TEXT PRIMARY KEY, entity TEXT NOT NULL,
    entity_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
    result TEXT NOT NULL, applied_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS entity_versions(
    entity TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL,
    origin TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL, PRIMARY KEY(entity, entity_id));
  CREATE TABLE IF NOT EXISTS replication_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS player_subscription(
    subscriber_id INTEGER NOT NULL, subscribed_to_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(subscriber_id, subscribed_to_id));
  CREATE INDEX IF NOT EXISTS idx_player_subscription_to
    ON player_subscription(subscribed_to_id);
  CREATE TABLE IF NOT EXISTS replicated_settings(
    account_replication_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    version INTEGER NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY(account_replication_id, key));`);
  // Scene columns (server.mjs also adds them; replication must not
  // depend on boot order — a scene-less insert is an unjoinable room).
  for (const [col, ddl] of [['scene_location', "TEXT DEFAULT ''"],
      ['data_blob', "TEXT DEFAULT ''"], ['max_capacity', 'INTEGER DEFAULT 4']]) {
    const cols = db.prepare('PRAGMA table_info(rooms)').all().map(r => r.name);
    if (cols.length && !cols.includes(col))
      db.exec(`ALTER TABLE rooms ADD COLUMN ${col} ${ddl}`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS room_blob(room_id INTEGER PRIMARY KEY, data TEXT NOT NULL)`);
  for (const table of ['accounts', 'rooms', 'chat_threads', 'chat_messages']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
    if (!cols.includes('replication_id'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN replication_id TEXT`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_repl
             ON ${table}(replication_id) WHERE replication_id IS NOT NULL`);
  }

  // ---- transactions (synchronous only; DatabaseSync is single-connection) ----
  let depth = 0;
  function tx(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE'); depth++;
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    finally { depth--; }
  }

  // ---- lamport clock (persisted; observed remote versions advance it) ----
  const getState = k => db.prepare('SELECT value FROM replication_state WHERE key=?').get(k)?.value;
  const setState = (k, v) => db.prepare(
    'INSERT INTO replication_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const lamport = () => +(getState('lamport') || 0);
  function nextVersion() { const v = lamport() + 1; setState('lamport', v); return v; }
  function observeVersion(v) { if (Number.isInteger(v) && v > lamport()) setState('lamport', v); }

  const replId = localId => `${origin}:${localId}`;
  // Peer numeric id to reuse on insert when free, else null (caller
  // falls back to AUTOINCREMENT; replication_id stays authoritative
  // for cross-references either way). Preserving the id keeps
  // /rooms/47, account ids in JWTs/invites, and thread ids identical
  // across hosts — a takeover must not renumber the world.
  const freePeerId = (table, rid, evOrigin) => {
    const n = remoteNumericId(rid, evOrigin);
    if (n === null || n <= 1) return null;
    return db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(n) ? null : n;
  };
  const rowByRepl = (table, rid) =>
    rid ? db.prepare(`SELECT * FROM ${table} WHERE replication_id=?`).get(rid) : undefined;
  const replOf = (table, localId) =>
    db.prepare(`SELECT replication_id FROM ${table} WHERE id=?`).get(localId)?.replication_id || null;
  // Assign replication ids to pre-existing / seeded rows (origin-scoped).
  function backfillIds() {
    tx(() => { for (const t of ['accounts', 'rooms', 'chat_threads', 'chat_messages'])
      db.prepare(`UPDATE ${t} SET replication_id=? || ':' || id WHERE replication_id IS NULL`).run(origin); });
  }

  // ---- seeded identity adoption (see header) ----
  // "<origin>:<numericId>" -> numericId, else null. Only ids scoped to the
  // event's own origin can adopt: the numeric part is the peer's local id,
  // which sync.mjs preserved verbatim when seeding.
  const remoteNumericId = (rid, evOrigin) => {
    if (typeof rid !== 'string') return null;
    const m = /^([A-Za-z0-9_-]{1,32}):(\d{1,15})$/.exec(rid);
    return m && m[1] === evOrigin ? Number(m[2]) : null;
  };
  // Any-origin "<x>:<numericId>" -> numericId (payload cross-references).
  const numericIdOf = rid => {
    const m = typeof rid === 'string' && /^[A-Za-z0-9_-]{1,32}:(\d{1,15})$/.exec(rid);
    return m ? Number(m[1]) : null;
  };
  // Adoptable rows are seeded/pre-replication rows: no id yet, or scoped to
  // OUR origin at their own local id. Never steal a row already claimed by
  // a peer origin.
  const isLocalRid = row => !row.replication_id || row.replication_id === `${origin}:${row.id}`;
  const seededRow = (table, numericId) => {
    if (!Number.isInteger(numericId)) return null;
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(numericId);
    return row && isLocalRid(row) ? row : null;
  };
  // CF payload createdAt is epoch-ms truncated to whole seconds
  // (strftime('%s', ...) * 1000); seeded created_at keeps full ms.
  const sameSecond = (a, b) => +a > 0 && +b > 0 &&
    Math.floor(+a / 1000) === Math.floor(+b / 1000);
  const lowerEq = (a, b) => typeof a === 'string' && typeof b === 'string' &&
    a.toLowerCase() === b.toLowerCase();

  // Rewrite every bookkeeping reference oldRid -> newRid so future local
  // writes, pending (undelivered) outbox events and LWW state all speak
  // the adopted identity. Delivered outbox rows are history: untouched.
  // Idempotency keys are opaque and stay as issued.
  function remapIdentity(oldRid, newRid) {
    if (!oldRid || oldRid === newRid) return;
    const swapSegs = id => id.split('|').map(s => s === oldRid ? newRid : s).join('|');
    const segMatch = col => `(${col}=? OR substr(${col},1,length(?)+1)=?||'|' ` +
      `OR substr(${col},-length(?)-1)='|'||?)`;
    const segArgs = [oldRid, oldRid, oldRid, oldRid, oldRid];
    for (const r of db.prepare(
      `SELECT * FROM entity_versions WHERE ${segMatch('entity_id')}`).all(...segArgs)) {
      const nid = swapSegs(r.entity_id);
      const target = db.prepare(
        'SELECT version, origin FROM entity_versions WHERE entity=? AND entity_id=?')
        .get(r.entity, nid);
      db.prepare('DELETE FROM entity_versions WHERE entity=? AND entity_id=?')
        .run(r.entity, r.entity_id);
      if (!target || cmpVersion(r.version, r.origin, target.version, target.origin) > 0)
        setEntityVersion(r.entity, nid, r.version, r.origin, r.deleted);
    }
    for (const r of db.prepare(
      'SELECT * FROM replicated_settings WHERE account_replication_id=?').all(oldRid)) {
      const target = db.prepare(`SELECT version, origin FROM replicated_settings
        WHERE account_replication_id=? AND key=?`).get(newRid, r.key);
      db.prepare('DELETE FROM replicated_settings WHERE account_replication_id=? AND key=?')
        .run(oldRid, r.key);
      if (!target || cmpVersion(r.version, r.origin, target.version, target.origin) > 0)
        db.prepare(`INSERT INTO replicated_settings VALUES(?,?,?,?,?)
          ON CONFLICT(account_replication_id,key) DO UPDATE SET value=excluded.value,
          version=excluded.version, origin=excluded.origin`)
          .run(newRid, r.key, r.value, r.version, r.origin);
    }
    for (const r of db.prepare(
      `SELECT id, entity_id FROM outbox WHERE delivered_at IS NULL AND ${segMatch('entity_id')}`)
      .all(...segArgs))
      db.prepare('UPDATE outbox SET entity_id=? WHERE id=?').run(swapSegs(r.entity_id), r.id);
    // Payload cross-references are exact JSON string values.
    db.prepare(`UPDATE outbox SET payload=replace(payload,?,?)
      WHERE delivered_at IS NULL AND instr(payload,?)>0`)
      .run(JSON.stringify(oldRid), JSON.stringify(newRid), JSON.stringify(oldRid));
  }
  function adoptRow(table, row, newRid) {
    db.prepare(`UPDATE ${table} SET replication_id=? WHERE id=?`).run(newRid, row.id);
    remapIdentity(row.replication_id, newRid);
    return { ...row, replication_id: newRid };
  }

  function setEntityVersion(entity, entityId, version, evOrigin, deleted = 0) {
    db.prepare(`INSERT INTO entity_versions VALUES(?,?,?,?,?,?)
      ON CONFLICT(entity,entity_id) DO UPDATE SET version=excluded.version,
      origin=excluded.origin, deleted=excluded.deleted, updated_at=excluded.updated_at`)
      .run(entity, entityId, version, evOrigin, deleted, Date.now());
  }
  // >0 if (v1,o1) wins over (v2,o2)
  const cmpVersion = (v1, o1, v2, o2) => v1 !== v2 ? v1 - v2 : (o1 < o2 ? -1 : o1 > o2 ? 1 : 0);

  // ---- enqueue (call inside tx() with the write it describes) ----
  function enqueue(entity, entityId, op, payload) {
    if (!REPLICATED_ENTITIES[entity]?.includes(op))
      throw new Error(`refusing to enqueue non-replicated ${entity}/${op}`);
    const version = nextVersion();
    const idempotencyKey = `${origin}:${entity}:${entityId}:${version}`;
    const event = { entity, entityId: String(entityId), op, payload, version,
      origin, idempotencyKey, createdAt: Date.now() };
    db.prepare(`INSERT INTO outbox(entity,entity_id,op,payload,version,origin,idempotency_key,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(entity, event.entityId, op, JSON.stringify(payload),
      version, origin, idempotencyKey, event.createdAt);
    setEntityVersion(entity, event.entityId, version, origin, op === 'delete' ? 1 : 0);
    return event;
  }

  // ---- payload builders for local rows ----
  const accountPayload = a => ({ username: a.username, displayName: a.display_name,
    email: a.email, createdAt: a.created_at }); // never pass_hash
  const roomPayload = r => ({ name: r.name, description: r.description,
    creatorReplicationId: r.creator_id ? replOf('accounts', r.creator_id) : null,
    accessibility: r.accessibility, imageName: r.image_name || '', createdAt: r.created_at,
    // Scene fields so a peer can allocate joinable instances (matchmaking).
    sceneLocation: r.scene_location || '', dataBlob: r.data_blob || '',
    maxCapacity: r.max_capacity > 0 ? r.max_capacity : 4 });
    // visits deliberately excluded: a counter must not LWW-clobber the peer
  const threadPayload = t => ({ name: t.name,
    createdByReplicationId: replOf('accounts', t.created_by),
    memberReplicationIds: db.prepare('SELECT account_id FROM chat_members WHERE thread_id=?')
      .all(t.id).map(r => replOf('accounts', r.account_id)).filter(Boolean),
    createdAt: t.created_at });
  const messagePayload = m => ({ threadReplicationId: replOf('chat_threads', m.thread_id),
    accountReplicationId: replOf('accounts', m.account_id), body: m.body, createdAt: m.created_at });
  const announcementPayload = a => ({ announcementId: a.announcement_id, title: a.title, body: a.body,
    imageName: a.image_name || '', linkUri: a.link_uri || '', linkLabel: a.link_label || '',
    createdByReplicationId: a.created_by ? replOf('accounts', a.created_by) : null,
    targetReplicationIds: (() => { try { return (JSON.parse(a.target_account_ids || '[]') || [])
      .map(id => replOf('accounts', id)).filter(Boolean); } catch { return []; } })(),
    createdAt: a.created_at });

  // One-time snapshot of pre-replication rows (REPL_BACKFILL=1). Guarded by
  // a state flag so restarts do not re-emit; events are ordinary upserts /
  // appends, so a peer that already has the data dedupes/LWWs them away.
  function backfillSnapshot() {
    if (getState('backfill_done')) return 0;
    let n = 0;
    // Only locally-originated rows: re-emitting a peer's rows under our
    // origin would echo them back with a fresh version and could clobber
    // newer peer writes. Set-state rows (favorites/wishlist/announcements)
    // have no origin column, so skip any whose last writer was remote.
    const mine = rid => typeof rid === 'string' && rid.startsWith(origin + ':');
    const lastWriterRemote = (entity, entityId) => {
      const r = db.prepare('SELECT origin FROM entity_versions WHERE entity=? AND entity_id=?')
        .get(entity, entityId);
      return r && r.origin !== origin; };
    tx(() => {
      for (const a of db.prepare('SELECT * FROM accounts').all().filter(a => mine(a.replication_id)))
        { enqueue('account', a.replication_id, 'upsert', accountPayload(a)); n++; }
      for (const r of db.prepare('SELECT * FROM rooms').all().filter(x => mine(x.replication_id)))
        { enqueue('room', r.replication_id, 'upsert', roomPayload(r)); n++; }
      for (const t of db.prepare('SELECT * FROM chat_threads').all().filter(x => mine(x.replication_id)))
        { enqueue('chat_thread', t.replication_id, 'upsert', threadPayload(t)); n++; }
      for (const m of db.prepare('SELECT * FROM chat_messages ORDER BY id').all().filter(x => mine(x.replication_id)))
        { enqueue('chat_message', m.replication_id, 'append', messagePayload(m)); n++; }
      for (const f of db.prepare('SELECT * FROM room_favorites').all()) {
        const a = replOf('accounts', f.account_id), r = replOf('rooms', f.room_id);
        if (a && r && !lastWriterRemote('room_favorite', `${a}|${r}`)) { enqueue('room_favorite', `${a}|${r}`, 'set',
          { accountReplicationId: a, roomReplicationId: r, present: true }); n++; } }
      for (const s of db.prepare('SELECT * FROM player_subscription').all()) {
        const a = replOf('accounts', s.subscriber_id), b = replOf('accounts', s.subscribed_to_id);
        if (a && b && !lastWriterRemote('subscription', `${a}|${b}`)) { enqueue('subscription', `${a}|${b}`, 'set',
          { subscriberReplicationId: a, subscribedToReplicationId: b, present: true }); n++; } }
      for (const w of db.prepare('SELECT * FROM item_wishlist').all()) {
        const a = replOf('accounts', w.account_id);
        if (a && !lastWriterRemote('wishlist_item', `${a}|${w.item_key}`)) { enqueue('wishlist_item', `${a}|${w.item_key}`, 'set',
          { accountReplicationId: a, itemKey: w.item_key, present: true,
            item: JSON.parse(w.payload) }); n++; } }
      for (const a of db.prepare('SELECT * FROM announcement').all())
        if (!lastWriterRemote('announcement', String(a.announcement_id)))
          { enqueue('announcement', String(a.announcement_id), 'upsert', announcementPayload(a)); n++; }
      setState('backfill_done', '1');
    });
    return n;
  }

  // ---- apply inbound events ----
  // Returns per-event status; each event is its own transaction so one bad
  // event never blocks the batch. Terminal: applied/duplicate/stale/
  // rejected (relay acks). Retryable: deferred (referenced row not here
  // yet) / conflict (needs a human) — NOT recorded, so redelivery retries.
  function applyEvent(ev) {
    const key = ev?.idempotencyKey;
    const bad = reason => ({ idempotencyKey: key || null, status: 'rejected', reason });
    if (!ev || typeof ev !== 'object') return bad('not_an_object');
    // Unknown entity = peer is NEWER than us (version skew during a
    // rolling deploy): defer, never reject — rejected is acked by the
    // relay and the event is lost. Deferred dead-letters visibly after
    // the relay attempt cap if it truly is bogus.
    if (!REPLICATED_ENTITIES[ev.entity])
      return NEVER_REPLICATED.has(ev.entity) ? bad('entity_never_replicated')
        : { idempotencyKey: key || null, status: 'deferred', reason: 'entity_not_replicated_yet' };
    if (!REPLICATED_ENTITIES[ev.entity].includes(ev.op)) return bad('op_not_allowed');
    if (typeof ev.entityId !== 'string' || !ev.entityId || ev.entityId.length > 300) return bad('bad_entity_id');
    if (typeof key !== 'string' || !key || key.length > 400) return bad('bad_idempotency_key');
    if (!Number.isInteger(ev.version) || ev.version < 0) return bad('bad_version');
    if (typeof ev.origin !== 'string' || !ev.origin || ev.origin.length > 64) return bad('bad_origin');
    if (!ev.payload || typeof ev.payload !== 'object' || Array.isArray(ev.payload)) return bad('bad_payload');
    if (ev.origin === origin) return { idempotencyKey: key, status: 'duplicate', reason: 'self_origin' };

    return tx(() => {
      observeVersion(ev.version);
      if (db.prepare('SELECT 1 FROM applied_events WHERE idempotency_key=?').get(key))
        return { idempotencyKey: key, status: 'duplicate' };
      const record = result => db.prepare('INSERT INTO applied_events VALUES(?,?,?,?,?,?,?)')
        .run(key, ev.entity, ev.entityId, ev.version, ev.origin, result, Date.now());
      let adopted = null; // set when this event adopted a seeded row
      const done = status => { record(status);
        return { idempotencyKey: key, status, ...(adopted ? { adopted } : {}) }; };
      const retry = (status, reason) => ({ idempotencyKey: key, status, reason });

      if (!APPEND_ONLY.has(ev.entity)) {
        const cur = db.prepare('SELECT version, origin FROM entity_versions WHERE entity=? AND entity_id=?')
          .get(ev.entity, ev.entityId);
        if (cur && cmpVersion(ev.version, ev.origin, cur.version, cur.origin) <= 0)
          return done('stale');
      }
      const p = ev.payload;
      const str = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';
      let result;
      switch (ev.entity) {
        case 'account': {
          let existing = rowByRepl('accounts', ev.entityId);
          if (!existing) {
            const username = str(p.username, 20);
            if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return bad('bad_username');
            const clash = db.prepare('SELECT * FROM accounts WHERE username=?').get(username);
            if (clash) {
              // Seeded-row adoption: same username held by a local-scoped
              // row, corroborated by the preserved numeric id and/or
              // email+createdAt. Anything weaker is a genuine two-person
              // username clash and stays a retryable conflict.
              const email = str(p.email, 254);
              const emailMatch = !!email && lowerEq(clash.email, email);
              const createdMatch = sameSecond(clash.created_at, p.createdAt);
              const idMatch = remoteNumericId(ev.entityId, ev.origin) === clash.id;
              const adoptable = isLocalRid(clash) && lowerEq(clash.username, username) &&
                ((idMatch && (emailMatch || createdMatch || (!clash.email && !email))) ||
                 (emailMatch && createdMatch));
              if (!adoptable)
                return retry('conflict', 'username_taken_by_other_account');
              existing = adoptRow('accounts', clash, ev.entityId);
              adopted = ev.entityId;
            } else {
              const peerId = freePeerId('accounts', ev.entityId, ev.origin);
              if (peerId !== null)
                db.prepare(`INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at,replication_id)
                  VALUES(?,?,?,?,?,?,?)`).run(peerId, username, str(p.displayName, 32) || username,
                  str(p.email, 254), NO_LOGIN_HASH, +p.createdAt || Date.now(), ev.entityId);
              else
                db.prepare(`INSERT INTO accounts(username,display_name,email,pass_hash,created_at,replication_id)
                  VALUES(?,?,?,?,?,?)`).run(username, str(p.displayName, 32) || username,
                  str(p.email, 254), NO_LOGIN_HASH, +p.createdAt || Date.now(), ev.entityId);
              break;
            }
          }
          // Profile LWW (incl. just-adopted seeded row); username, local
          // id and pass_hash are immutable here — adoption never resets
          // credentials or duplicates the account.
          db.prepare('UPDATE accounts SET display_name=?, email=? WHERE id=?')
            .run(str(p.displayName, 32) || existing.display_name,
                 str(p.email, 254) || existing.email, existing.id);
          break; }
        case 'settings': {
          const acct = rowByRepl('accounts', p.accountReplicationId);
          if (!acct) return retry('deferred', 'account_missing');
          db.prepare(`INSERT INTO replicated_settings VALUES(?,?,?,?,?)
            ON CONFLICT(account_replication_id,key) DO UPDATE SET value=excluded.value,
            version=excluded.version, origin=excluded.origin`)
            .run(p.accountReplicationId, str(p.key, 128), JSON.stringify(p.value ?? null),
                 ev.version, ev.origin);
          // Land in the serving table too (was replicated_settings-only,
          // so CF settings never reached a CMO-route client). value
          // null = tombstone delete. Probe key stays out of serving.
          try {
            if (p.value === null || p.value === undefined)
              db.prepare('DELETE FROM player_settings WHERE account_id=? AND key=?')
                .run(acct.id, str(p.key, 128));
            else if (str(p.key, 128) !== '__repl_probe')
              db.prepare(`INSERT INTO player_settings VALUES(?,?,?)
                ON CONFLICT(account_id,key) DO UPDATE SET value=excluded.value`)
                .run(acct.id, str(p.key, 128),
                     typeof p.value === 'string' ? p.value : JSON.stringify(p.value));
          } catch { /* pre-player_settings DB */ }
          break; }
        case 'room': {
          // Resolve the creator before mutating anything: a deferred
          // event must leave no state behind (adoption included).
          let creatorId = 0;
          if (p.creatorReplicationId) {
            const c = rowByRepl('accounts', p.creatorReplicationId);
            if (!c) return retry('deferred', 'creator_missing');
            creatorId = c.id; }
          let existing = rowByRepl('rooms', ev.entityId);
          if (!existing) {
            // Seeded-row adoption: preserved numeric id + same creator
            // (immutable) + name or createdAt corroboration. A native
            // room that merely collided on id fails this and inserts as
            // a distinct row below.
            const cand = seededRow('rooms', remoteNumericId(ev.entityId, ev.origin));
            const creatorNumeric = p.creatorReplicationId
              ? numericIdOf(p.creatorReplicationId) : null;
            const creatorMatch = cand && (p.creatorReplicationId
              ? creatorNumeric !== null && cand.creator_id === creatorNumeric
              : cand.creator_id <= 1);
            if (cand && creatorMatch &&
                (cand.name === str(p.name, 64) || sameSecond(cand.created_at, p.createdAt)) &&
                // System-creator rooms need both signals: creator is weak.
                (p.creatorReplicationId || (cand.name === str(p.name, 64) &&
                  sameSecond(cand.created_at, p.createdAt)))) {
              existing = adoptRow('rooms', cand, ev.entityId);
              adopted = ev.entityId;
            }
          }
          if (existing) { db.prepare(`UPDATE rooms SET name=?, description=?, accessibility=?, image_name=? WHERE id=?`)
            .run(str(p.name, 64) || existing.name, str(p.description, 2000),
                 [0, 1, 2].includes(+p.accessibility) ? +p.accessibility : existing.accessibility,
                 str(p.imageName, 256), existing.id); // visits + local id preserved
            // Scene fields: never let an empty payload erase a known scene.
            try { db.prepare(`UPDATE rooms SET scene_location=COALESCE(NULLIF(?,''),scene_location),
              data_blob=COALESCE(NULLIF(?,''),data_blob),
              max_capacity=CASE WHEN ?>0 THEN ? ELSE max_capacity END WHERE id=?`)
              .run(str(p.sceneLocation, 256), str(p.dataBlob, 1_000_000),
                +p.maxCapacity || 0, +p.maxCapacity || 0, existing.id); } catch { /* pre-scene DB */ } }
          else {
            const peerId = freePeerId('rooms', ev.entityId, ev.origin);
            const cols = peerId !== null ? 'id,' : '';
            const vals = peerId !== null ? '?,?,?,?,?,?,?,?,?,?,?' : '?,?,?,?,?,?,?,?,?,?';
            const info = db.prepare(`INSERT INTO rooms(${cols}name,description,creator_id,accessibility,image_name,created_at,replication_id,scene_location,data_blob,max_capacity)
              VALUES(${vals})`).run(...(peerId !== null ? [peerId] : []),
              str(p.name, 64) || 'Room', str(p.description, 2000), creatorId,
              [0, 1, 2].includes(+p.accessibility) ? +p.accessibility : 1,
              str(p.imageName, 256), +p.createdAt || Date.now(), ev.entityId,
              str(p.sceneLocation, 256), str(p.dataBlob, 1024),
              +p.maxCapacity > 0 ? +p.maxCapacity : 4);
            existing = { id: Number(info.lastInsertRowid) };
          }
          // Subroom set-state -> room_blob (matchmake scene source).
          // Only overwrite when the payload carries subrooms, so an
          // older peer's scene-less event cannot erase a known scene.
          if (Array.isArray(p.subRooms) && p.subRooms.length && existing) {
            try {
              const subs = p.subRooms.slice(0, 32).map(x => ({
                SubRoomId: +x?.subRoomId || 0, Name: str(x?.name, 64),
                UnitySceneId: str(x?.unitySceneId, 256),
                DataBlob: str(x?.dataBlob, 1024),
                CurrentSave: str(x?.dataBlob, 1024) ? { DataBlob: str(x.dataBlob, 1024) } : null,
                MaxPlayers: +x?.maxPlayers > 0 ? +x.maxPlayers : 4,
                Accessibility: [0, 1, 2].includes(+x?.accessibility) ? +x.accessibility : 1,
              })).filter(x => x.SubRoomId > 0);
              if (subs.length)
                db.prepare(`INSERT INTO room_blob(room_id,data) VALUES(?,?)
                  ON CONFLICT(room_id) DO UPDATE SET data=excluded.data`)
                  .run(existing.id, JSON.stringify({ SubRooms: subs }));
            } catch { /* pre-room_blob DB: columns above still carry scene */ }
          }
          break; }
        case 'room_favorite': {
          const a = rowByRepl('accounts', p.accountReplicationId);
          const r = rowByRepl('rooms', p.roomReplicationId);
          if (!a || !r) return retry('deferred', 'account_or_room_missing');
          if (p.present === true) db.prepare('INSERT OR IGNORE INTO room_favorites VALUES(?,?)').run(a.id, r.id);
          else if (p.present === false) db.prepare('DELETE FROM room_favorites WHERE account_id=? AND room_id=?').run(a.id, r.id);
          else return bad('present_must_be_boolean');
          break; }
        case 'subscription': {
          const a = rowByRepl('accounts', p.subscriberReplicationId);
          const b = rowByRepl('accounts', p.subscribedToReplicationId);
          if (!a || !b) return retry('deferred', 'account_missing');
          if (a.id === b.id) return bad('self_subscription');
          if (p.present === true)
            db.prepare('INSERT OR IGNORE INTO player_subscription(subscriber_id,subscribed_to_id) VALUES(?,?)').run(a.id, b.id);
          else if (p.present === false)
            db.prepare('DELETE FROM player_subscription WHERE subscriber_id=? AND subscribed_to_id=?').run(a.id, b.id);
          else return bad('present_must_be_boolean');
          break; }
        case 'chat_thread': {
          let thread = rowByRepl('chat_threads', ev.entityId);
          // Seeded-row candidate (preserved numeric id, local-scoped).
          // Its current members are local ids = the peer's numeric ids,
          // so member references resolve against them even before those
          // accounts' own adoption events land.
          const cand = !thread && seededRow('chat_threads',
            remoteNumericId(ev.entityId, ev.origin));
          const candMembers = cand ? db.prepare(
            'SELECT account_id FROM chat_members WHERE thread_id=?').all(cand.id)
            .map(r => r.account_id) : [];
          const memberRids = Array.isArray(p.memberReplicationIds)
            ? p.memberReplicationIds.slice(0, 100) : [];
          const memberIds = [];
          for (const rid of memberRids) {
            const a = rowByRepl('accounts', rid);
            if (a) { memberIds.push(a.id); continue; }
            const n = numericIdOf(rid);
            if (cand && n !== null && candMembers.includes(n)) { memberIds.push(n); continue; }
            return retry('deferred', 'member_missing'); }
          let creator = p.createdByReplicationId ? rowByRepl('accounts', p.createdByReplicationId) : null;
          if (p.createdByReplicationId && !creator) {
            const n = numericIdOf(p.createdByReplicationId);
            if (cand && n !== null && cand.created_by === n) creator = { id: n };
            else return retry('deferred', 'creator_missing'); }
          if (cand) {
            // Corroborate before merging: at least two of member-set /
            // createdAt / non-empty name must agree with the seeded row.
            // A native thread that merely collided on id scores <2 and
            // inserts as a distinct row below.
            const memberNumerics = memberRids.map(numericIdOf);
            const membersEqual = memberNumerics.length > 0 &&
              memberNumerics.every(n => n !== null) &&
              new Set(memberNumerics).size === new Set(candMembers).size &&
              memberNumerics.every(n => candMembers.includes(n));
            const score = (membersEqual ? 1 : 0) +
              (sameSecond(cand.created_at, p.createdAt) ? 1 : 0) +
              (str(p.name, 64) && cand.name === str(p.name, 64) ? 1 : 0);
            if (score >= 2) { thread = adoptRow('chat_threads', cand, ev.entityId);
              adopted = ev.entityId; }
          }
          if (thread) db.prepare('UPDATE chat_threads SET name=? WHERE id=?').run(str(p.name, 64), thread.id);
          else { const peerId = freePeerId('chat_threads', ev.entityId, ev.origin);
            const info = peerId !== null
              ? db.prepare('INSERT INTO chat_threads(id,name,created_by,created_at,replication_id) VALUES(?,?,?,?,?)')
                  .run(peerId, str(p.name, 64), creator?.id || memberIds[0] || 0, +p.createdAt || Date.now(), ev.entityId)
              : db.prepare('INSERT INTO chat_threads(name,created_by,created_at,replication_id) VALUES(?,?,?,?)')
                  .run(str(p.name, 64), creator?.id || memberIds[0] || 0, +p.createdAt || Date.now(), ev.entityId);
            thread = { id: Number(info.lastInsertRowid) }; }
          db.prepare('DELETE FROM chat_members WHERE thread_id=?').run(thread.id); // set-state membership
          for (const id of new Set(memberIds))
            db.prepare('INSERT OR IGNORE INTO chat_members VALUES(?,?)').run(thread.id, id);
          break; }
        case 'chat_message': {
          if (rowByRepl('chat_messages', ev.entityId)) return done('duplicate');
          if (typeof p.body !== 'string' || !p.body) return bad('bad_body');
          // Seeded-row adoption: preserved numeric id + same thread,
          // author and body (messages are immutable). The seeded row
          // already sits in the right thread under the right author, so
          // this lands even before thread/account adoption events.
          const cand = seededRow('chat_messages',
            remoteNumericId(ev.entityId, ev.origin));
          if (cand && cand.thread_id === numericIdOf(p.threadReplicationId) &&
              cand.account_id === numericIdOf(p.accountReplicationId) &&
              (cand.body === p.body || cand.body === p.body.slice(0, 4000))) {
            adoptRow('chat_messages', cand, ev.entityId);
            adopted = ev.entityId;
            break;
          }
          const t = rowByRepl('chat_threads', p.threadReplicationId);
          const a = rowByRepl('accounts', p.accountReplicationId);
          if (!t || !a) return retry('deferred', 'thread_or_account_missing');
          const peerMsgId = freePeerId('chat_messages', ev.entityId, ev.origin);
          if (peerMsgId !== null)
            db.prepare('INSERT INTO chat_messages(id,thread_id,account_id,body,created_at,replication_id) VALUES(?,?,?,?,?,?)')
              .run(peerMsgId, t.id, a.id, p.body.slice(0, 4000), +p.createdAt || Date.now(), ev.entityId);
          else
            db.prepare('INSERT INTO chat_messages(thread_id,account_id,body,created_at,replication_id) VALUES(?,?,?,?,?)')
              .run(t.id, a.id, p.body.slice(0, 4000), +p.createdAt || Date.now(), ev.entityId);
          break; }
        case 'wishlist_item': {
          const a = rowByRepl('accounts', p.accountReplicationId);
          if (!a) return retry('deferred', 'account_missing');
          if (typeof p.itemKey !== 'string' || !p.itemKey) return bad('bad_item_key');
          if (p.present === true) db.prepare('INSERT OR REPLACE INTO item_wishlist VALUES(?,?,?,?)')
            .run(a.id, p.itemKey, JSON.stringify(p.item || {}), new Date().toISOString());
          else if (p.present === false)
            db.prepare('DELETE FROM item_wishlist WHERE account_id=? AND item_key=?').run(a.id, p.itemKey);
          else return bad('present_must_be_boolean');
          break; }
        case 'announcement': {
          const annId = +p.announcementId || +ev.entityId;
          if (!Number.isInteger(annId) || annId <= 0) return bad('bad_announcement_id');
          if (ev.op === 'delete') {
            db.prepare('DELETE FROM announcement WHERE announcement_id=?').run(annId);
          } else {
            const targets = (Array.isArray(p.targetReplicationIds) ? p.targetReplicationIds : [])
              .map(rid => rowByRepl('accounts', rid)?.id).filter(Boolean);
            const creator = p.createdByReplicationId ? rowByRepl('accounts', p.createdByReplicationId) : null;
            db.prepare(`INSERT INTO announcement(announcement_id,title,body,image_name,link_uri,link_label,created_by,target_account_ids)
              VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(announcement_id) DO UPDATE SET title=excluded.title,
              body=excluded.body, image_name=excluded.image_name, link_uri=excluded.link_uri,
              link_label=excluded.link_label, target_account_ids=excluded.target_account_ids`)
              .run(annId, str(p.title, 120), str(p.body, 4000), str(p.imageName, 256),
                   str(p.linkUri, 1024), str(p.linkLabel, 128), creator?.id || 0,
                   targets.length ? JSON.stringify(targets) : null);
          }
          break; }
        default: return bad('entity_not_replicated');
      }
      setEntityVersion(ev.entity, ev.entityId, ev.version, ev.origin, ev.op === 'delete' ? 1 : 0);
      result = done('applied');
      return result;
    });
  }
  const applyEvents = events => (Array.isArray(events) ? events : []).map(applyEvent);

  // ---- relay-facing outbox access ----
  const rowToEvent = r => ({ id: r.id, entity: r.entity, entityId: r.entity_id, op: r.op,
    payload: JSON.parse(r.payload), version: r.version, origin: r.origin,
    idempotencyKey: r.idempotency_key, createdAt: r.created_at });
  function pendingOutbox(afterId = 0, limit = 200) {
    const rows = db.prepare(`SELECT * FROM outbox WHERE delivered_at IS NULL AND id>?
      ORDER BY id LIMIT ?`).all(+afterId || 0, Math.min(Math.max(+limit || 200, 1), 500));
    return { events: rows.map(rowToEvent),
      nextCursor: rows.length ? rows[rows.length - 1].id : (+afterId || 0) };
  }
  function ackOutbox(ids) {
    let acked = 0;
    tx(() => { const stmt = db.prepare(
      'UPDATE outbox SET delivered_at=? WHERE id=? AND delivered_at IS NULL');
      for (const id of Array.isArray(ids) ? ids.slice(0, 1000) : [])
        acked += stmt.run(Date.now(), +id || 0).changes; });
    return acked;
  }
  // Only delivered rows are pruned; undelivered events are never dropped.
  const pruneDelivered = beforeMs => db.prepare(
    'DELETE FROM outbox WHERE delivered_at IS NOT NULL AND delivered_at<?').run(beforeMs).changes;
  // Relay contact heartbeat: the relay POSTs /replication/heartbeat
  // after EVERY pass, successful or not, with detail {ok, errors}.
  // Poll contact alone must never prove health — a relay hammering a
  // quota-exhausted peer is contacting us constantly while nothing
  // syncs — so poll/success/error are persisted separately:
  // last_relay_poll_at always, last_relay_success_at only when the
  // two-way pass actually succeeded, last_relay_error while failing.
  // No detail (legacy relay) = a successful pass, as before.
  // Persisted so a restart doesn't reset the proof.
  function noteRelayContact(at = Date.now(), detail = null) {
    const when = Math.trunc(at);
    const ok = !detail || detail.ok !== false;
    const errors = (Array.isArray(detail?.errors) ? detail.errors : [])
      .map(e => String(e).slice(0, 300)).slice(0, 10);
    setState('last_relay_poll_at', when);
    setState('last_relay_contact_at', when); // backward-compat field
    if (ok) {
      setState('last_relay_success_at', when);
      setState('last_relay_error', '');
    } else {
      setState('last_relay_error',
        (errors.join('; ') || 'relay pass failed').slice(0, 1000));
    }
    return status();
  }

  // Health is proven, never assumed: a seeded snapshot (rows present,
  // nothing ever applied) is NOT healthy. `healthy` requires the relay
  // endpoints enabled (token configured), at least one inbound event
  // actually applied, an empty outbox, and SUCCESS contact (a
  // successful two-way relay pass, or an applied event) within
  // healthyStaleMs — poll contact alone never counts. A relay that
  // polls fresh but keeps failing upstream (peer quota/limit/down)
  // reports state 'upstream_error' / reason 'relay_upstream_error',
  // distinct from a dead relay ('stale' / 'no_recent_relay_contact').
  // Lag fields stay exposed so a momentarily-pending outbox or a
  // quiet-but-drained peer is distinguishable from a stuck relay;
  // `state`/`reasons` name exactly what is unproven.
  function status({ now = Date.now() } = {}) {
    const pending = db.prepare(`SELECT COUNT(*) n, MIN(created_at) oldest
      FROM outbox WHERE delivered_at IS NULL`).get();
    const delivered = db.prepare(`SELECT COUNT(*) n, MAX(delivered_at) last
      FROM outbox WHERE delivered_at IS NOT NULL`).get();
    const applied = db.prepare(`SELECT COUNT(*) n,
      SUM(result='applied') ok, MAX(applied_at) last_event,
      MAX(CASE WHEN result='applied' THEN applied_at END) last_applied
      FROM applied_events`).get();
    const lastEventAt = applied.last_event ?? null;
    const lastEventAgeMs = lastEventAt === null ? null : Math.max(0, now - lastEventAt);
    // Legacy DBs only have last_relay_contact_at, written by the old
    // success-only heartbeat: it counts as both poll and success —
    // but only until the first new-style heartbeat writes a poll time
    // (after that, contact_at tracks polls and must not imply success).
    const legacyContactAt = +(getState('last_relay_contact_at') || 0) || null;
    const storedPollAt = +(getState('last_relay_poll_at') || 0) || null;
    const lastRelayPollAt = storedPollAt || legacyContactAt;
    const lastRelaySuccessAt = +(getState('last_relay_success_at') || 0) ||
      (storedPollAt ? null : legacyContactAt);
    const lastRelayError = getState('last_relay_error') || null;
    const lastRelayContactAt = lastRelayPollAt;
    const lastContactAt = Math.max(lastEventAt ?? 0, lastRelayPollAt ?? 0) || null;
    const lastContactAgeMs = lastContactAt === null ? null : Math.max(0, now - lastContactAt);
    // Success contact: a successful relay pass or an applied inbound
    // event, whichever is newer. This — not poll contact — gates health.
    const lastSuccessContactAt =
      Math.max(lastEventAt ?? 0, lastRelaySuccessAt ?? 0) || null;
    const lastSuccessContactAgeMs = lastSuccessContactAt === null
      ? null : Math.max(0, now - lastSuccessContactAt);
    const pollFresh = lastRelayPollAt !== null &&
      Math.max(0, now - lastRelayPollAt) <= healthyStaleMs;
    const successStale = lastSuccessContactAgeMs === null ||
      lastSuccessContactAgeMs > healthyStaleMs;
    const upstreamError = pollFresh && successStale && !!lastRelayError;
    const reasons = [];
    if (!tokenConfigured) reasons.push('replication_disabled_no_token');
    if (!applied.ok) reasons.push('no_applied_events');
    // Zero-loss takeover gate: inbound-only proof (the live state on
    // 2026-12-25: appliedEvents 81, outboxDelivered 0, yet healthy)
    // means CMO-origin writes have no proven path back to CF. A relay
    // auto-probe (harmless settings event) closes this; until one
    // outbound event is delivered+acked, never claim healthy.
    if (!delivered.n) reasons.push('outbound_unproven');
    if (pending.n > 0) reasons.push('outbox_pending');
    if (upstreamError) reasons.push('relay_upstream_error');
    else if (successStale) reasons.push('no_recent_relay_contact');
    const healthy = reasons.length === 0;
    return { origin, lamport: lamport(),
      enabled: !!tokenConfigured, tokenConfigured: !!tokenConfigured,
      healthy, state: healthy ? 'healthy'
        : !tokenConfigured ? 'disabled'
        : upstreamError ? 'upstream_error'
        : !applied.ok || !delivered.n ? 'unproven'
        : pending.n > 0 ? 'lagging' : 'stale',
      reasons,
      outboxPending: pending.n,
      outboxDelivered: delivered.n,
      appliedEvents: applied.n,
      appliedOk: applied.ok || 0,
      inboundProven: !!applied.ok,
      outboundProven: delivered.n > 0,
      lastAppliedAt: applied.last_applied ?? null,
      lastEventAt, lastEventAgeMs,
      lastRelayContactAt, lastContactAt, lastContactAgeMs,
      lastRelayPollAt, lastRelaySuccessAt, lastRelayError,
      lastSuccessContactAt, lastSuccessContactAgeMs,
      lastDeliveredAt: delivered.last ?? null,
      oldestPendingAt: pending.oldest ?? null,
      outboxLagMs: pending.n > 0 ? Math.max(0, now - pending.oldest) : 0,
      healthyStaleMs };
  }

  // Harmless outbound proof: one settings event on a cf-origin account
  // (resolves on CF against the real account row; key is synthetic and
  // never read by the client). Returns null when no cf-origin account
  // exists yet (probe would defer forever on the peer).
  function enqueueProbe() {
    const row = db.prepare(
      `SELECT replication_id FROM accounts WHERE replication_id LIKE 'cf:%' AND id > 1
       ORDER BY id LIMIT 1`).get();
    if (!row) return null;
    return tx(() => enqueue('settings', `${row.replication_id}|__repl_probe`, 'set',
      { accountReplicationId: row.replication_id, key: '__repl_probe',
        value: new Date().toISOString() }));
  }

  return { origin, tx, enqueue, enqueueProbe, applyEvent, applyEvents, pendingOutbox, ackOutbox,
    pruneDelivered, status, noteRelayContact, backfillIds, backfillSnapshot, replId, replOf,
    payloads: { accountPayload, roomPayload, threadPayload, messagePayload, announcementPayload },
    newIdempotencyKey: () => crypto.randomUUID() };
}
