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

// Peer quota/rate-limit failures (e.g. the CF daily request cap) do
// not clear in seconds: retrying every interval just burns more of
// the exhausted budget. Those passes back off a flat 5 minutes.
export const QUOTA_BACKOFF_MS = 5 * 60_000;
export const isQuotaError = message =>
  /\b429\b|quota|rate[\s_-]?limit|limit\s+(exceeded|reached)|exceeded[^\n]*limit/i
    .test(String(message || ''));
// Delay before the next pass: quota/limit -> 5min flat; other
// failures -> exponential from the interval, capped at 60s.
export function relayBackoffMs(errors, interval, prevBackoff = interval) {
  if ((errors || []).some(isQuotaError)) return QUOTA_BACKOFF_MS;
  return Math.min(Math.max(prevBackoff, interval), 60_000);
}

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

  // Outbound proof: if the VM has never delivered an event, enqueue
  // one harmless probe (settings __repl_probe on a cf-origin account)
  // so outboundProven becomes true on evidence, not assumption.
  // Retry EVERY pass until the probe is enqueued or outbound is
  // proven: the first pass commonly races VM startup (fetch fails),
  // runs before any cf-origin account is adopted (probe 409s — seeded
  // rows are vm:<id> until a CF account event adopts them), or sees a
  // non-empty outbox. The old once-per-process latch burned the only
  // attempt on that first pass and a long-lived relay then never
  // probed again (live 2026-12-25: 42m uptime, heartbeat ok every
  // pass, delivered=0). No spam risk: status/probe are VM-local, the
  // pending>0 guard keeps at most one probe in flight, and once one
  // is enqueued this process never enqueues another (delivery flips
  // outboundProven by definition; if it somehow does not, that is a
  // bug to surface in health, not a loop to feed).
  let probeEnqueued = false;
  let probeSkipLogged = '';
  async function maybeProbe() {
    if (probeEnqueued) return;
    try {
      const vm = await call(bases.vm, '/replication/status');
      if (vm.outboundProven) { probeEnqueued = true; return; }
      if (vm.outboxPending > 0) return; // retry when drained
      const r = await call(bases.vm, '/replication/probe', { method: 'POST', body: '{}' });
      probeEnqueued = true;
      log(`relay outbound probe enqueued ${r.enqueued ?? ''}`);
    } catch (err) {
      if (err.message !== probeSkipLogged) {
        probeSkipLogged = err.message;
        log(`relay outbound probe skipped (will retry next pass): ${err.message}`);
      }
    }
  }

  async function syncOnce() {
    await maybeProbe();
    // Each direction is attempted independently: one peer being down
    // or quota-exhausted must not block the other direction, and must
    // never block the heartbeat — the VM needs the failure detail to
    // report upstream_error instead of looking merely stale.
    const errors = [];
    const attempt = async (from, to) => {
      try { return await syncDirection(from, to); }
      catch (err) {
        const message = `${from}->${to}: ${err.message}`.slice(0, 300);
        errors.push(message);
        log(`relay ${message}`);
        return { sent: 0, acked: 0, retryable: 0, dead: 0, error: message };
      }
    };
    const vmToCf = await attempt('vm', 'cf');
    const cfToVm = await attempt('cf', 'vm');
    const ok = errors.length === 0;
    // Always heartbeat the VM with the pass detail (VM-only; CF
    // status has no health gate and this saves CF quota). A failed
    // heartbeat must not fail the pass — events already settled.
    let heartbeatOk = true;
    try {
      await call(bases.vm, '/replication/heartbeat', {
        method: 'POST', body: JSON.stringify({ ok, errors }),
      });
    } catch (err) { heartbeatOk = false; log(`relay heartbeat failed: ${err.message}`); }
    return { vmToCf, cfToVm, ok, errors, heartbeatOk };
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
    const result = await relay.syncOnce();
    if (!result.ok) {
      console.error('relay pass failed:', result.errors.join('; '));
      process.exitCode = 1;
    }
    return;
  }
  const interval = Math.max(Number(process.env.REPL_RELAY_INTERVAL_MS || 15000), 1000);
  let backoff = interval;
  for (;;) {
    let errors = [];
    try {
      const result = await relay.syncOnce();
      errors = result.errors;
    } catch (err) { errors = [err.message]; }
    if (errors.length === 0) {
      backoff = interval;
      await new Promise((r) => setTimeout(r, interval));
      continue;
    }
    // Quota/limit errors back off a flat 5 minutes (hammering an
    // exhausted peer only burns more budget); anything else backs
    // off exponentially from the interval, capped at 60s.
    const delay = relayBackoffMs(errors, interval, backoff);
    console.error(new Date().toISOString(), 'relay pass failed:',
      errors.join('; '), `retry in ${delay}ms`);
    await new Promise((r) => setTimeout(r, delay));
    backoff = isQuotaError(errors.join('; ')) ? interval
      : Math.min(backoff * 2, 60000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error('relay:', err.message); process.exit(1); });
}
