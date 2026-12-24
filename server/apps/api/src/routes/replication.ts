import { Hono } from 'hono'
import type { Context } from 'hono'

import type { App } from '../context'
import {
	ackOutbox,
	applyReplicationEvents,
	backfillReplicationSnapshot,
	pendingOutbox,
	replicationStatus,
	resolveOrigin,
} from '../replication-db'

/**
 * VM ⇄ CF replication relay endpoints (vm-server/CF-REPLICATION.md), mirror
 * of the VM-side contract:
 *
 *   POST /replication/apply        {events:[…]} (max 500) → {results:[…]}
 *   GET  /replication/outbox?after=<id>&limit=<n>          → {events, nextCursor}
 *   POST /replication/outbox/ack   {ids:[…]}               → {acked}
 *   GET  /replication/status                               → origin/lamport/counts
 *   POST /replication/backfill   {force?}                  → one-time snapshot counts
 *
 * Auth is the shared relay secret ONLY: `Authorization: Bearer <REPL_TOKEN>`
 * (Worker secret). User session/JWT tokens are never accepted here. Unset
 * REPL_TOKEN = 503 (replication disabled, nothing applied or read); wrong
 * or missing token = 401. Responses are no-store; these routes must stay
 * out of any public cache rule.
 */

const MAX_BATCH = 500

async function sha256(text: string): Promise<Uint8Array> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return new Uint8Array(digest)
}

/** Constant-time compare over digests (no length leak). */
async function tokenMatches(presented: string, configured: string): Promise<boolean> {
	const [a, b] = await Promise.all([sha256(presented), sha256(configured)])
	let diff = 0
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
	return diff === 0
}

/** Returns the origin when authorized, otherwise the error response. */
async function authorize(
	c: Context<App>
): Promise<{ origin: string } | { response: Response }> {
	const configured = c.env.REPL_TOKEN
	if (!configured)
		return { response: c.json({ error: 'replication_disabled' }, 503) }
	const header = c.req.header('authorization') ?? ''
	const presented = header.toLowerCase().startsWith('bearer ')
		? header.slice('bearer '.length).trim()
		: ''
	if (!presented || !(await tokenMatches(presented, configured)))
		return { response: c.json({ error: 'unauthorized' }, 401) }
	const origin = resolveOrigin(c.env.REPL_ORIGIN)
	if (origin === null)
		return { response: c.json({ error: 'replication_misconfigured' }, 503) }
	return { origin }
}

export const replicationRoutes = new Hono<App>()
	.use('/replication/*', async (c, next) => {
		await next()
		c.header('Cache-Control', 'no-store')
	})
	.post('/replication/apply', async (c) => {
		const auth = await authorize(c)
		if ('response' in auth) return auth.response
		const body = (await c.req.json().catch(() => null)) as {
			events?: unknown
		} | null
		if (!body || !Array.isArray(body.events))
			return c.json({ error: 'events_array_required' }, 400)
		if (body.events.length > MAX_BATCH)
			return c.json({ error: 'batch_too_large', max: MAX_BATCH }, 400)
		const results = await applyReplicationEvents(c.env.DB, auth.origin, body.events)
		return c.json({ results })
	})
	.get('/replication/outbox', async (c) => {
		const auth = await authorize(c)
		if ('response' in auth) return auth.response
		const after = Number(c.req.query('after') ?? 0)
		const limit = Number(c.req.query('limit') ?? 200)
		return c.json(await pendingOutbox(c.env.DB, after, limit))
	})
	.post('/replication/outbox/ack', async (c) => {
		const auth = await authorize(c)
		if ('response' in auth) return auth.response
		const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null
		if (!body || !Array.isArray(body.ids))
			return c.json({ error: 'ids_array_required' }, 400)
		return c.json({ acked: await ackOutbox(c.env.DB, body.ids) })
	})
	.get('/replication/status', async (c) => {
		const auth = await authorize(c)
		if ('response' in auth) return auth.response
		return c.json(await replicationStatus(c.env.DB, auth.origin))
	})
	.post('/replication/backfill', async (c) => {
		const auth = await authorize(c)
		if ('response' in auth) return auth.response
		const body = (await c.req.json().catch(() => ({}))) as { force?: unknown }
		return c.json(
			await backfillReplicationSnapshot(c.env.DB, auth.origin, {
				force: body?.force === true,
				settingsKv: c.env.RECFLARE_PLAYER_SETTINGS,
			})
		)
	})
