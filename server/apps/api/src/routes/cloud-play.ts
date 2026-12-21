import { Hono } from 'hono'
import type { Context } from 'hono'

import { getAccountsByIds } from '@repo/domain'

import type { App } from '../context'
import { authedId } from '../http'

/**
 * "Play Flux Rec on cloud" — owner-only remote play session.
 *
 * IMPORTANT: the session host is a SELF-HOSTED Windows runner on Ripoyt's own
 * PC (labels: self-hosted, windows, flux-cloud-play), never a GitHub-hosted
 * runner. GitHub's Actions terms explicitly ban using GitHub-hosted runners
 * "as a remote desktop or to provision remote desktop services" — doing so
 * risks the whole riporipoteam-ctrl account, rrflux repo and its releases.
 * On his own hardware the same workflow is his machine, his GPU, his rules.
 *
 * Flow: admin page POSTs /start (owner session) -> this worker creates a
 * one-row session in D1 and workflow_dispatches cloud-play.yml with a
 * one-time callback secret -> the runner launches Flux Rec, starts
 * VNC+noVNC behind a cloudflared quick tunnel, and POSTs the tunnel URL to
 * /callback -> admin page polls /status (owner-only) and embeds the view.
 * The tunnel URL is only ever returned to the authenticated owner.
 */

const OWNER_USERNAMES = new Set(['ripo6000', 'fluxrec'])
const WORKFLOW_FILE = 'cloud-play.yml'
const REPO = 'riporipoteam-ctrl/rrflux'
const SESSION_TTL_MS = 2 * 60 * 60 * 1000

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Owner-only gate: game JWT or website Bearer session, username must be an
 *  owner. Deliberately does NOT accept X-Admin-Key (the Discord bot key must
 *  never be able to start a session or read the tunnel URL). */
async function requireOwner(c: Context<App>): Promise<Response | null> {
	const id = await authedId(c).catch(() => null)
	if (id !== null) {
		const [account] = await getAccountsByIds(c.env.DB, [id]).catch(() => [])
		if (account && OWNER_USERNAMES.has(account.username.toLowerCase())) return null
	}
	const authHeader = c.req.header('Authorization') ?? ''
	if (authHeader.toLowerCase().startsWith('bearer ')) {
		const token = authHeader.slice('bearer '.length).trim()
		if (token) {
			const hash = await sha256Hex(token)
			const row = await c.env.DB.prepare(
				'SELECT account_id FROM flux_social_links WHERE session_hash = ?1'
			)
				.bind(hash)
				.first<{ account_id: number }>()
				.catch(() => null)
			if (row) {
				const [account] = await getAccountsByIds(c.env.DB, [row.account_id]).catch(() => [])
				if (account && OWNER_USERNAMES.has(account.username.toLowerCase())) return null
			}
		}
	}
	return c.json({ success: false, error: 'unauthorized' }, 401)
}

async function ensureTable(db: D1Database) {
	await db
		.prepare(
			`CREATE TABLE IF NOT EXISTS cloud_play_session (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL DEFAULT 'starting',
				tunnel_url TEXT,
				vnc_password TEXT,
				callback_hash TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				ended_at INTEGER
			)`
		)
		.run()
}

type SessionRow = {
	id: string
	status: string
	tunnel_url: string | null
	vnc_password: string | null
	callback_hash: string
	created_at: number
	expires_at: number
	ended_at: number | null
}

async function latestSession(db: D1Database): Promise<SessionRow | null> {
	await ensureTable(db)
	return db
		.prepare('SELECT * FROM cloud_play_session ORDER BY created_at DESC LIMIT 1')
		.first<SessionRow>()
		.catch(() => null)
}

function publicStatus(row: SessionRow | null) {
	if (!row) return { status: 'idle' as const }
	const expired = Date.now() > row.expires_at && row.status !== 'ended'
	return {
		status: expired ? ('expired' as const) : row.status,
		sessionId: row.id,
		// Tunnel URL + VNC password only leave this worker on owner-authed calls.
		tunnelUrl: row.status === 'ready' && !expired ? row.tunnel_url : null,
		vncPassword: row.status === 'ready' && !expired ? row.vnc_password : null,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
	}
}

export const cloudPlayRoutes = new Hono<App>()
	.post('/api/admin/v1/cloud-play/start', async (c) => {
		const denied = await requireOwner(c)
		if (denied) return denied
		c.header('Cache-Control', 'no-store')
		const token = (c.env as { GITHUB_ACTIONS_TOKEN?: string }).GITHUB_ACTIONS_TOKEN
		if (!token) {
			return c.json(
				{
					success: false,
					error:
						'Cloud play is not configured yet: the GITHUB_ACTIONS_TOKEN worker secret is missing (fine-grained PAT, rrflux only, Actions read/write).',
				},
				503
			)
		}
		await ensureTable(c.env.DB)
		const existing = await latestSession(c.env.DB)
		if (
			existing &&
			(existing.status === 'starting' || existing.status === 'ready') &&
			Date.now() < existing.expires_at
		) {
			return c.json({ success: true, ...publicStatus(existing), reused: true })
		}
		const sessionId = crypto.randomUUID()
		const callbackSecret = crypto.randomUUID() + crypto.randomUUID()
		const now = Date.now()
		await c.env.DB.prepare(
			'INSERT INTO cloud_play_session (id, status, callback_hash, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)'
		)
			.bind(sessionId, 'starting', await sha256Hex(callbackSecret), now, now + SESSION_TTL_MS)
			.run()
		const res = await fetch(
			`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: 'application/vnd.github+json',
					'X-GitHub-Api-Version': '2022-11-28',
					'User-Agent': 'flux-cloud-play',
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					ref: 'main',
					inputs: { session_id: sessionId, callback_secret: callbackSecret },
				}),
			}
		).catch(() => null)
		if (!res || res.status !== 204) {
			await c.env.DB.prepare("UPDATE cloud_play_session SET status = 'failed' WHERE id = ?1")
				.bind(sessionId)
				.run()
				.catch(() => null)
			return c.json(
				{
					success: false,
					error: `GitHub refused to start the session (HTTP ${res?.status ?? 'network error'}). Check the PAT scope and that the self-hosted runner is registered.`,
				},
				502
			)
		}
		const row = await latestSession(c.env.DB)
		return c.json({ success: true, ...publicStatus(row) })
	})
	.get('/api/admin/v1/cloud-play/status', async (c) => {
		const denied = await requireOwner(c)
		if (denied) return denied
		c.header('Cache-Control', 'no-store')
		return c.json({ success: true, ...publicStatus(await latestSession(c.env.DB)) })
	})
	.post('/api/admin/v1/cloud-play/stop', async (c) => {
		const denied = await requireOwner(c)
		if (denied) return denied
		c.header('Cache-Control', 'no-store')
		await ensureTable(c.env.DB)
		// Marking ended makes /status stop handing out the tunnel URL. The
		// runner also polls this state via /callback heartbeat and exits; the
		// workflow job itself is capped by timeout-minutes as a backstop.
		await c.env.DB.prepare(
			"UPDATE cloud_play_session SET status = 'ended', ended_at = ?1 WHERE status IN ('starting','ready')"
		)
			.bind(Date.now())
			.run()
			.catch(() => null)
		return c.json({ success: true, status: 'ended' })
	})
	// Runner -> worker callback. Authenticated by the one-time per-session
	// secret (hash compared), never by owner session. Body:
	// { session_id, status: 'ready'|'ended'|'failed'|'heartbeat', tunnel_url?, vnc_password? }
	.post('/api/admin/v1/cloud-play/callback', async (c) => {
		c.header('Cache-Control', 'no-store')
		const secret = c.req.header('X-CloudPlay-Secret') ?? ''
		const body = (await c.req.json().catch(() => null)) as {
			session_id?: string
			status?: string
			tunnel_url?: string
			vnc_password?: string
		} | null
		if (!secret || !body?.session_id) return c.json({ success: false }, 401)
		await ensureTable(c.env.DB)
		const row = await c.env.DB.prepare('SELECT * FROM cloud_play_session WHERE id = ?1')
			.bind(body.session_id)
			.first<SessionRow>()
			.catch(() => null)
		if (!row || row.callback_hash !== (await sha256Hex(secret))) {
			return c.json({ success: false }, 401)
		}
		if (Date.now() > row.expires_at) return c.json({ success: true, status: 'expired' })
		if (body.status === 'heartbeat') {
			// Runner asks: should I keep going?
			return c.json({ success: true, status: row.status })
		}
		if (body.status === 'ready') {
			const url = typeof body.tunnel_url === 'string' ? body.tunnel_url : ''
			if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/.test(url)) {
				return c.json({ success: false, error: 'bad tunnel url' }, 400)
			}
			await c.env.DB.prepare(
				"UPDATE cloud_play_session SET status = 'ready', tunnel_url = ?1, vnc_password = ?2 WHERE id = ?3 AND status = 'starting'"
			)
				.bind(url.replace(/\/$/, ''), body.vnc_password ?? null, row.id)
				.run()
			return c.json({ success: true, status: 'ready' })
		}
		if (body.status === 'ended' || body.status === 'failed') {
			await c.env.DB.prepare(
				'UPDATE cloud_play_session SET status = ?1, ended_at = ?2 WHERE id = ?3'
			)
				.bind(body.status, Date.now(), row.id)
				.run()
			return c.json({ success: true, status: body.status })
		}
		return c.json({ success: false }, 400)
	})
