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
import crypto from 'node:crypto';

export const REPLICATED_ENTITIES = {
  account: ['upsert'],
  settings: ['set'],
  room: ['upsert'],
  room_favorite: ['set'],
  chat_thread: ['upsert'],
  chat_message: ['append'],
  wishlist_item: ['set'],
  announcement: ['upsert', 'delete'],
};
const APPEND_ONLY = new Set(['chat_message']);
export const NO_LOGIN_HASH = '!replicated-no-login';

export function createReplication(db, { origin = process.env.REPL_ORIGIN || 'vm' } = {}) {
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
  CREATE TABLE IF NOT EXISTS replicated_settings(
    account_replication_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    version INTEGER NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY(account_replication_id, key));`);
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
  const rowByRepl = (table, rid) =>
    rid ? db.prepare(`SELECT * FROM ${table} WHERE replication_id=?`).get(rid) : undefined;
  const replOf = (table, localId) =>
    db.prepare(`SELECT replication_id FROM ${table} WHERE id=?`).get(localId)?.replication_id || null;
  // Assign replication ids to pre-existing / seeded rows (origin-scoped).
  function backfillIds() {
    tx(() => { for (const t of ['accounts', 'rooms', 'chat_threads', 'chat_messages'])
      db.prepare(`UPDATE ${t} SET replication_id=? || ':' || id WHERE replication_id IS NULL`).run(origin); });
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
    accessibility: r.accessibility, imageName: r.image_name || '', createdAt: r.created_at });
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
    if (!REPLICATED_ENTITIES[ev.entity]) return bad('entity_not_replicated');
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
      const done = status => { record(status); return { idempotencyKey: key, status }; };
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
          const existing = rowByRepl('accounts', ev.entityId);
          if (existing) { // profile LWW; username + credentials immutable here
            db.prepare('UPDATE accounts SET display_name=?, email=? WHERE id=?')
              .run(str(p.displayName, 32) || existing.display_name,
                   str(p.email, 254) || existing.email, existing.id);
          } else {
            const username = str(p.username, 20);
            if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return bad('bad_username');
            if (db.prepare('SELECT 1 FROM accounts WHERE username=?').get(username))
              return retry('conflict', 'username_taken_by_other_account');
            db.prepare(`INSERT INTO accounts(username,display_name,email,pass_hash,created_at,replication_id)
              VALUES(?,?,?,?,?,?)`).run(username, str(p.displayName, 32) || username,
              str(p.email, 254), NO_LOGIN_HASH, +p.createdAt || Date.now(), ev.entityId);
          }
          break; }
        case 'settings': {
          if (!rowByRepl('accounts', p.accountReplicationId)) return retry('deferred', 'account_missing');
          db.prepare(`INSERT INTO replicated_settings VALUES(?,?,?,?,?)
            ON CONFLICT(account_replication_id,key) DO UPDATE SET value=excluded.value,
            version=excluded.version, origin=excluded.origin`)
            .run(p.accountReplicationId, str(p.key, 128), JSON.stringify(p.value ?? null),
                 ev.version, ev.origin);
          break; }
        case 'room': {
          let creatorId = 0;
          if (p.creatorReplicationId) {
            const c = rowByRepl('accounts', p.creatorReplicationId);
            if (!c) return retry('deferred', 'creator_missing');
            creatorId = c.id; }
          const existing = rowByRepl('rooms', ev.entityId);
          if (existing) db.prepare(`UPDATE rooms SET name=?, description=?, accessibility=?, image_name=? WHERE id=?`)
            .run(str(p.name, 64) || existing.name, str(p.description, 2000),
                 [0, 1, 2].includes(+p.accessibility) ? +p.accessibility : existing.accessibility,
                 str(p.imageName, 256), existing.id); // visits preserved
          else db.prepare(`INSERT INTO rooms(name,description,creator_id,accessibility,image_name,created_at,replication_id)
            VALUES(?,?,?,?,?,?,?)`).run(str(p.name, 64) || 'Room', str(p.description, 2000), creatorId,
            [0, 1, 2].includes(+p.accessibility) ? +p.accessibility : 1,
            str(p.imageName, 256), +p.createdAt || Date.now(), ev.entityId);
          break; }
        case 'room_favorite': {
          const a = rowByRepl('accounts', p.accountReplicationId);
          const r = rowByRepl('rooms', p.roomReplicationId);
          if (!a || !r) return retry('deferred', 'account_or_room_missing');
          if (p.present === true) db.prepare('INSERT OR IGNORE INTO room_favorites VALUES(?,?)').run(a.id, r.id);
          else if (p.present === false) db.prepare('DELETE FROM room_favorites WHERE account_id=? AND room_id=?').run(a.id, r.id);
          else return bad('present_must_be_boolean');
          break; }
        case 'chat_thread': {
          const memberIds = [];
          for (const rid of Array.isArray(p.memberReplicationIds) ? p.memberReplicationIds.slice(0, 100) : []) {
            const a = rowByRepl('accounts', rid);
            if (!a) return retry('deferred', 'member_missing');
            memberIds.push(a.id); }
          const creator = p.createdByReplicationId ? rowByRepl('accounts', p.createdByReplicationId) : null;
          if (p.createdByReplicationId && !creator) return retry('deferred', 'creator_missing');
          let thread = rowByRepl('chat_threads', ev.entityId);
          if (thread) db.prepare('UPDATE chat_threads SET name=? WHERE id=?').run(str(p.name, 64), thread.id);
          else { const info = db.prepare('INSERT INTO chat_threads(name,created_by,created_at,replication_id) VALUES(?,?,?,?)')
              .run(str(p.name, 64), creator?.id || memberIds[0] || 0, +p.createdAt || Date.now(), ev.entityId);
            thread = { id: Number(info.lastInsertRowid) }; }
          db.prepare('DELETE FROM chat_members WHERE thread_id=?').run(thread.id); // set-state membership
          for (const id of new Set(memberIds))
            db.prepare('INSERT OR IGNORE INTO chat_members VALUES(?,?)').run(thread.id, id);
          break; }
        case 'chat_message': {
          if (rowByRepl('chat_messages', ev.entityId)) return done('duplicate');
          const t = rowByRepl('chat_threads', p.threadReplicationId);
          const a = rowByRepl('accounts', p.accountReplicationId);
          if (!t || !a) return retry('deferred', 'thread_or_account_missing');
          if (typeof p.body !== 'string' || !p.body) return bad('bad_body');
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
  const status = () => ({ origin, lamport: lamport(),
    outboxPending: db.prepare('SELECT COUNT(*) n FROM outbox WHERE delivered_at IS NULL').get().n,
    outboxDelivered: db.prepare('SELECT COUNT(*) n FROM outbox WHERE delivered_at IS NOT NULL').get().n,
    appliedEvents: db.prepare('SELECT COUNT(*) n FROM applied_events').get().n });

  return { origin, tx, enqueue, applyEvent, applyEvents, pendingOutbox, ackOutbox,
    pruneDelivered, status, backfillIds, backfillSnapshot, replId, replOf,
    payloads: { accountPayload, roomPayload, threadPayload, messagePayload, announcementPayload },
    newIdempotencyKey: () => crypto.randomUUID() };
}
