// VM ⇄ CF replication relay (see CF-REPLICATION.md).
//
// Pulls each side's outbox in id order, POSTs batches to the peer's
// /replication/apply, and acks exactly the events the peer settled
// (applied/duplicate/stale/rejected). deferred/conflict stay pending and
// retry next pass; after REPL_RELAY_MAX_ATTEMPTS passes an event is
// dead-lettered in the state file: no longer sent, never acked/dropped,
// logged every pass until a human merges it and acks it manually.
//
// Env (secrets via the host's secret store, never in the repo):
//   REPL_TOKEN              shared relay secret (required, same both sides)
//   REPL_CF_BASE            api worker base URL, https (required)
//   REPL_VM_BASE            VM server base URL (default http://127.0.0.1:8787)
//   REPL_RELAY_INTERVAL_MS  loop interval (default 15000)
//   REPL_RELAY_BATCH        events per apply call (default 200, max 500)
//   REPL_RELAY_MAX_ATTEMPTS dead-letter threshold (default 20)
//   REPL_RELAY_STATE        state file path (default ./replication-relay-state.json)
//
// Usage: node replication-relay.mjs [--once] [--bootstrap]
//   --bootstrap  POST CF /replication/backfill once before syncing (the VM
//                snapshot is REPL_BACKFILL=1 at VM startup). Run once when
//                first enabling replication, then run the loop.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const ACK_STATUSES = new Set(['applied', 'duplicate', 'stale', 'rejected']);

export function validateBase(name, raw) {
  const url = new URL(raw);
  const local = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    throw new Error(`${name} must be https (http only for localhost): ${raw}`);
  return raw.replace(/\/+$/, '');
}

export function createRelay({
  vmBase, cfBase, token,
  fetchImpl = fetch,
  batchSize = 200,
  maxAttempts = 20,
  statePath = null,
  log = (...args) => console.log(new Date().toISOString(), ...args),
} = {}) {
  if (!token) throw new Error('REPL_TOKEN is required');
  const bases = { vm: validateBase('REPL_VM_BASE', vmBase), cf: validateBase('REPL_CF_BASE', cfBase) };
  const batch = Math.min(Math.max(Math.trunc(batchSize) || 200, 1), 500);

  // Dead-letter/attempt bookkeeping, keyed by idempotencyKey. The outboxes
  // themselves stay the source of truth; losing this file only resets
  // attempt counts, it can never lose or duplicate an event.
  let state = { attempts: {} };
  if (statePath && fs.existsSync(statePath)) {
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { state = { attempts: {} }; }
    state.attempts ??= {};
  }
  const saveState = () => {
    if (statePath) fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  };

  async function call(base, path, init = {}) {
    const res = await fetchImpl(base + path, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status} ${body?.error ?? ''}`.trim());
    return body;
  }

  async function syncDirection(from, to) {
    const label = `${from}->${to}`;
    let after = 0, sent = 0, acked = 0, retryable = 0, dead = 0;
    for (;;) {
      const page = await call(bases[from], `/replication/outbox?after=${after}&limit=${batch}`);
      const events = page.events ?? [];
      if (events.length === 0) break;
      after = page.nextCursor ?? events[events.length - 1].id;
      const sendable = [];
      for (const ev of events) {
        const rec = state.attempts[ev.idempotencyKey];
        if (rec && rec.attempts >= maxAttempts) {
          dead++;
          log(`relay ${label} DEAD-LETTER ${ev.idempotencyKey} status=${rec.lastStatus} attempts=${rec.attempts} (manual merge, then ack id=${ev.id} on ${from})`);
        } else sendable.push(ev);
      }
      if (sendable.length > 0) {
        const { results } = await call(bases[to], '/replication/apply', {
          method: 'POST',
          body: JSON.stringify({
            events: sendable.map(({ id, ...ev }) => ev),
          }),
        });
        sent += sendable.length;
        const ackIds = [];
        results.forEach((result, i) => {
          const ev = sendable[i];
          if (ACK_STATUSES.has(result.status)) {
            ackIds.push(ev.id);
            delete state.attempts[ev.idempotencyKey];
          } else {
            retryable++;
            const rec = state.attempts[ev.idempotencyKey] ?? { attempts: 0, firstSeen: Date.now() };
            rec.attempts++;
            rec.lastStatus = result.status;
            rec.lastReason = result.reason ?? null;
            rec.lastSeen = Date.now();
            state.attempts[ev.idempotencyKey] = rec;
            log(`relay ${label} ${result.status} ${ev.idempotencyKey} attempt=${rec.attempts}/${maxAttempts}${result.reason ? ` reason=${result.reason}` : ''}`);
          }
        });
        if (ackIds.length > 0) {
          const { acked: n } = await call(bases[from], '/replication/outbox/ack', {
            method: 'POST', body: JSON.stringify({ ids: ackIds }),
          });
          acked += n ?? ackIds.length;
        }
        saveState();
      }
      if (events.length < batch) break;
    }
    if (sent || dead) log(`relay ${label} sent=${sent} acked=${acked} retryable=${retryable} deadLettered=${dead}`);
    return { sent, acked, retryable, dead };
  }

  async function syncOnce() {
    const vmToCf = await syncDirection('vm', 'cf');
    const cfToVm = await syncDirection('cf', 'vm');
    return { vmToCf, cfToVm };
  }

  async function bootstrap() {
    // Status first: installs CF enqueue triggers, proves token + bases.
    const cf = await call(bases.cf, '/replication/status');
    const vm = await call(bases.vm, '/replication/status');
    log(`relay bootstrap cf origin=${cf.origin} pending=${cf.outboxPending} triggers=${cf.enqueueTriggers ?? '?'} backfillDone=${cf.backfillDone ?? '?'}`);
    log(`relay bootstrap vm origin=${vm.origin} pending=${vm.outboxPending}`);
    const backfill = await call(bases.cf, '/replication/backfill', {
      method: 'POST', body: JSON.stringify({}),
    });
    log(`relay bootstrap cf backfill alreadyDone=${backfill.alreadyDone} total=${backfill.total} ${JSON.stringify(backfill.enqueued)}`);
    return { cf, vm, backfill };
  }

  return { syncOnce, syncDirection, bootstrap, state: () => state };
}

async function main() {
  const relay = createRelay({
    vmBase: process.env.REPL_VM_BASE || 'http://127.0.0.1:8787',
    cfBase: process.env.REPL_CF_BASE || '',
    token: process.env.REPL_TOKEN,
    batchSize: Number(process.env.REPL_RELAY_BATCH || 200),
    maxAttempts: Number(process.env.REPL_RELAY_MAX_ATTEMPTS || 20),
    statePath: process.env.REPL_RELAY_STATE || './replication-relay-state.json',
  });
  if (process.argv.includes('--bootstrap')) await relay.bootstrap();
  if (process.argv.includes('--once')) {
    await relay.syncOnce();
    return;
  }
  const interval = Math.max(Number(process.env.REPL_RELAY_INTERVAL_MS || 15000), 1000);
  let backoff = interval;
  for (;;) {
    try {
      await relay.syncOnce();
      backoff = interval;
    } catch (err) {
      console.error(new Date().toISOString(), 'relay pass failed:', err.message, `retry in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60000);
      continue;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error('relay:', err.message); process.exit(1); });
}
