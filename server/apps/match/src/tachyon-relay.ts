/**
 * The live Tachyon relay address, registered by the cloud relay itself.
 *
 * The 2026 room/voice server (Tachyon, UDP) runs on a Hugging Face Space behind a free
 * Pinggy UDP tunnel. A free tunnel's public `host:port` changes every time it reconnects
 * (at the latest every 60 minutes), so a static `TACHYON_HOST_PORT` can't name it. Instead
 * the Space POSTs the address here once it has proven Tachyon answers, and heartbeats it
 * every minute. `GET /player/connection-info` hands the live address out while its
 * heartbeat is fresh, and falls back to the static pool otherwise — never a stale one.
 *
 * Auth: the Space signs each request with an Ed25519 key (its private half is a Space
 * secret; the PUBLIC half is the `TACHYON_RELAY_PUBKEY` var, which is safe to commit), or —
 * when the operator configures one — sends the shared `TACHYON_RELAY_TOKEN` secret as a
 * bearer token. Either proves the caller is our relay; nothing else can move players.
 *
 * Storage is one row in the shared D1 database. The table is created lazily (deploys do
 * not run migrations), mirrored by migrations/0003_tachyon_relay.sql for fresh setups.
 */
import type { Env } from './context'

/** How long a heartbeat keeps the live address valid when `TACHYON_RELAY_TTL_SECONDS` is unset. */
export const DEFAULT_RELAY_TTL_SECONDS = 180
/** How far a signed request's timestamp may sit from the worker's clock. */
export const RELAY_SIGNATURE_SKEW_SECONDS = 300

export const TACHYON_RELAY_DDL = `CREATE TABLE IF NOT EXISTS tachyon_relay (
	slot INTEGER PRIMARY KEY CHECK (slot = 1),
	host_port TEXT NOT NULL,
	public_host TEXT NOT NULL DEFAULT '',
	verified TEXT NOT NULL,
	registered_at INTEGER NOT NULL,
	heartbeat_at INTEGER NOT NULL,
	signed_at INTEGER NOT NULL DEFAULT 0
)`

let tableReady: Promise<unknown> | null = null
async function ensureTable(db: D1Database): Promise<void> {
	if (tableReady === null) {
		tableReady = db
			.prepare(TACHYON_RELAY_DDL)
			.run()
			.catch((err: unknown) => {
				tableReady = null
				throw err
			})
	}
	await tableReady
}

/** Test hook: forget that the table was created (each test file may get a fresh DB). */
export function resetRelayTableCache(): void {
	tableReady = null
}

export interface LiveRelay {
	hostPort: string
	publicHost: string
	verified: string
	registeredAt: number
	heartbeatAt: number
}

export function relayTtlMs(env: Env): number {
	const raw = Number.parseInt(env.TACHYON_RELAY_TTL_SECONDS ?? '', 10)
	const seconds = Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_RELAY_TTL_SECONDS
	return seconds * 1000
}

/** The stored relay row, fresh or not (null when none was ever registered or it was withdrawn). */
export async function readRelay(db: D1Database): Promise<LiveRelay | null> {
	await ensureTable(db)
	const row = await db
		.prepare(
			'SELECT host_port, public_host, verified, registered_at, heartbeat_at FROM tachyon_relay WHERE slot = 1'
		)
		.first<{
			host_port: string
			public_host: string
			verified: string
			registered_at: number
			heartbeat_at: number
		}>()
	if (!row) return null
	return {
		hostPort: row.host_port,
		publicHost: row.public_host,
		verified: row.verified,
		registeredAt: row.registered_at,
		heartbeatAt: row.heartbeat_at,
	}
}

/**
 * The live relay address when its heartbeat is within the TTL, else null. Never throws:
 * a read failure must degrade to the static pool, not break connection-info.
 */
export async function getLiveRelay(env: Env, now = Date.now()): Promise<LiveRelay | null> {
	try {
		const relay = await readRelay(env.DB)
		if (!relay) return null
		if (now - relay.heartbeatAt > relayTtlMs(env)) return null
		if (relay.heartbeatAt > now + RELAY_SIGNATURE_SKEW_SECONDS * 1000) return null
		return relay
	} catch (err) {
		console.error('tachyon relay read failed', err instanceof Error ? err.message : String(err))
		return null
	}
}

/**
 * Store (or heartbeat) the live address. Returns false when `signedAt` is older than the
 * last accepted request — a replayed or out-of-order heartbeat must not roll the address
 * back to a tunnel that already closed.
 */
export async function setLiveRelay(
	db: D1Database,
	relay: { hostPort: string; publicHost: string; verified: string; signedAt: number },
	now = Date.now()
): Promise<{ accepted: boolean; changed: boolean }> {
	await ensureTable(db)
	const current = await db
		.prepare('SELECT host_port, signed_at, registered_at FROM tachyon_relay WHERE slot = 1')
		.first<{ host_port: string; signed_at: number; registered_at: number }>()
	if (current && relay.signedAt < current.signed_at) return { accepted: false, changed: false }
	const changed = !current || current.host_port !== relay.hostPort
	const registeredAt = changed ? now : current.registered_at
	await db
		.prepare(
			`INSERT INTO tachyon_relay (slot, host_port, public_host, verified, registered_at, heartbeat_at, signed_at)
			 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
			 ON CONFLICT(slot) DO UPDATE SET host_port = excluded.host_port, public_host = excluded.public_host,
			   verified = excluded.verified, registered_at = excluded.registered_at,
			   heartbeat_at = excluded.heartbeat_at, signed_at = excluded.signed_at`
		)
		.bind(relay.hostPort, relay.publicHost, relay.verified, registeredAt, now, relay.signedAt)
		.run()
	return { accepted: true, changed }
}

/** Withdraw the live address (the tunnel closed). Same replay guard as {@link setLiveRelay}. */
export async function clearLiveRelay(db: D1Database, signedAt: number): Promise<boolean> {
	await ensureTable(db)
	const res = await db
		.prepare('DELETE FROM tachyon_relay WHERE slot = 1 AND signed_at <= ?1')
		.bind(signedAt)
		.run()
	return (res.meta.changes ?? 0) > 0
}

/**
 * `a.b.c.d:port` — the only shape the 2026 client accepts: it splits on ':' and runs
 * `IPAddress.Parse` on the host, so a DNS name would fail on the client, not here.
 */
export function parseRelayHostPort(value: unknown): string | null {
	if (typeof value !== 'string') return null
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(value.trim())
	if (!m) return null
	const octets = m.slice(1, 5).map(Number)
	if (octets.some((o) => o > 255)) return null
	const port = Number(m[5])
	if (port < 1 || port > 65535) return null
	// Unroutable or private addresses would only ever be a misconfiguration here.
	const [a, b] = octets as [number, number, number, number]
	if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224)
		return null
	return `${octets.join('.')}:${port}`
}

function base64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64.trim())
	const out = new Uint8Array(bin.length)
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
	return out
}

function timingSafeEqualStr(a: string, b: string): boolean {
	const enc = new TextEncoder()
	const x = enc.encode(a)
	const y = enc.encode(b)
	let diff = x.length ^ y.length
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
	return diff === 0
}

/** The canonical bytes a relay request signs: method, path, timestamp, body. */
export function relaySigningPayload(method: string, path: string, timestamp: string, body: string): string {
	return `${method.toUpperCase()}\n${path}\n${timestamp}\n${body}`
}

/**
 * Authenticate a relay request. Returns the request's timestamp (seconds) on success —
 * the replay guard orders by it — or an error string.
 */
export async function verifyRelayRequest(
	env: Env,
	req: { method: string; path: string; headers: Headers; body: string },
	nowMs = Date.now()
): Promise<{ ok: true; signedAt: number } | { ok: false; error: string }> {
	const nowSec = Math.floor(nowMs / 1000)
	const token = (env.TACHYON_RELAY_TOKEN ?? '').trim()
	const auth = req.headers.get('authorization') ?? ''
	if (token !== '' && auth.startsWith('Bearer ')) {
		if (!timingSafeEqualStr(auth.slice(7).trim(), token)) return { ok: false, error: 'bad token' }
		const ts = Number.parseInt(req.headers.get('x-relay-timestamp') ?? '', 10)
		return { ok: true, signedAt: Number.isInteger(ts) ? ts : nowSec }
	}

	const pub = (env.TACHYON_RELAY_PUBKEY ?? '').trim()
	const sigB64 = req.headers.get('x-relay-signature') ?? ''
	const tsRaw = req.headers.get('x-relay-timestamp') ?? ''
	if (pub === '') return { ok: false, error: 'relay auth not configured' }
	if (sigB64 === '' || tsRaw === '') return { ok: false, error: 'missing signature' }
	const ts = Number.parseInt(tsRaw, 10)
	if (!Number.isInteger(ts) || String(ts) !== tsRaw.trim()) return { ok: false, error: 'bad timestamp' }
	if (Math.abs(nowSec - ts) > RELAY_SIGNATURE_SKEW_SECONDS) return { ok: false, error: 'stale timestamp' }
	try {
		const key = await crypto.subtle.importKey('raw', base64ToBytes(pub), { name: 'Ed25519' }, false, [
			'verify',
		])
		const valid = await crypto.subtle.verify(
			{ name: 'Ed25519' },
			key,
			base64ToBytes(sigB64),
			new TextEncoder().encode(relaySigningPayload(req.method, req.path, tsRaw.trim(), req.body))
		)
		return valid ? { ok: true, signedAt: ts } : { ok: false, error: 'bad signature' }
	} catch (err) {
		return { ok: false, error: `signature check failed: ${err instanceof Error ? err.message : String(err)}` }
	}
}

/** Default Space the cron keeps awake, when `RELAY_KEEPALIVE_URL` is unset. */
export const DEFAULT_RELAY_SPACE_URL = 'https://riponoob-fluxrec-relay.hf.space'
export const DEFAULT_RELAY_SPACE_ID = 'riponoob/fluxrec-relay'

/** Runtime stages after which only a restart brings a Space back. */
const RESTARTABLE_STAGES = new Set(['SLEEPING', 'RUNTIME_ERROR', 'STOPPED'])

/**
 * Cron: keep the relay Space awake, and — when an `HF_TOKEN` worker secret is configured —
 * restart it through the Hub API if it fell asleep or crashed. Without the token this is
 * the keepalive GET alone (a GET to a sleeping Space also starts waking it).
 */
export async function relaySpaceWatch(env: Env): Promise<void> {
	const url = (env.RELAY_KEEPALIVE_URL ?? '').trim() || DEFAULT_RELAY_SPACE_URL
	try {
		const res = await fetch(url, { method: 'GET', redirect: 'manual' })
		console.log(`relay keepalive GET ${url}: HTTP ${res.status}`)
	} catch (err) {
		console.error('relay keepalive ping failed', err instanceof Error ? err.message : String(err))
	}

	const relay = await getLiveRelay(env)
	console.log(relay ? `tachyon relay live: ${relay.hostPort} (${relay.verified})` : 'tachyon relay: no fresh address')

	const hfToken = (env.HF_TOKEN ?? '').trim()
	if (hfToken === '') return
	const spaceId = (env.HF_SPACE_ID ?? '').trim() || DEFAULT_RELAY_SPACE_ID
	try {
		const rt = await fetch(`https://huggingface.co/api/spaces/${spaceId}/runtime`, {
			headers: { Authorization: `Bearer ${hfToken}` },
		})
		if (!rt.ok) {
			console.error(`relay space runtime: HTTP ${rt.status}`)
			return
		}
		const { stage } = (await rt.json()) as { stage?: string }
		if (stage && RESTARTABLE_STAGES.has(stage)) {
			const restart = await fetch(`https://huggingface.co/api/spaces/${spaceId}/restart`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${hfToken}` },
			})
			console.log(`relay space was ${stage}; restart: HTTP ${restart.status}`)
		}
	} catch (err) {
		console.error('relay space watch failed', err instanceof Error ? err.message : String(err))
	}
}
