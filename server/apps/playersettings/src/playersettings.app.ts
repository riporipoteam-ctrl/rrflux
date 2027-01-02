import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { HTTPException } from 'hono/http-exception'
import { useWorkersLogger } from 'workers-tagged-logger'

import { withCleanSpec, withNotFound, withOnError } from '@repo/hono-helpers'
import { validateAndGetAccountId, cachedSecret } from '@repo/jwt'

import { NotificationType } from '../../notify/src/notification-types'
import { DEFAULT_SETTINGS } from './default-settings'
import {
	AUTHED,
	formOrJson,
	HealthResponse,
	json,
	PlayerSettingEntry,
	SettingFormDelete,
	SettingFormWrite,
	SettingJsonDelete,
	SettingJsonWrite,
	UNAUTHORIZED_RESPONSE,
} from './openapi'

import type { Context } from 'hono'
import type { App } from './context'

/**
 * Player Settings Worker. Serves the small key/value settings bag the game client reads
 * on load and writes back as the player toggles options. Backed by a per-player KV map
 * (`player:{id}`); a player with nothing stored is seeded with the reference defaults on
 * their first read.
 *
 * Every `/playersettings` route is auth-gated on the Bearer JWT issued by the `auth` worker.
 */

/**
 * Resolve the account id from a Bearer token (the route is auth-gated).
 * Returns `null` when the header is missing, the token is invalid, or the `sub`
 * claim isn't an integer.
 */
async function authedId(c: Context<App>): Promise<number | null> {
	return validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
}

/** Bound optional hub RPCs: an undeployed/overloaded notify worker must not hang reads. */
export async function withHubTimeout<T>(operation: () => Promise<T>, timeoutMs = 1000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			Promise.resolve().then(operation),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('Settings hub timeout')), timeoutMs)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

/**
 * v1.1.72: the settings bag lives in KV and is mirrored into the single global
 * hub DO for cross-colo strong reads. Reads take the hub copy first (bounded,
 * KV fallback): KV-first served the pre-toggle map to the refresh refetch on
 * another colo and flipped switches back (see readSettings).
 */
/**
 * v1.1.84: isolate write-through cache for read-your-write. KV is eventually
 * consistent across colos (~60s), so a toggle followed by an immediate re-read
 * (the PlayerSettingsRefresh push triggers one) could redraw the old value and
 * look like the switch snapped back. A write stamps this isolate's copy; reads
 * on the same isolate within the TTL serve it. Other isolates still converge
 * via KV + the hub mirror — this never replaces either store, it only covers
 * the writer's own colo. Bounded: oldest entry evicted past the cap.
 */
const SETTINGS_CACHE_TTL_MS = 60_000
const SETTINGS_CACHE_MAX = 512
const settingsWriteThrough = new Map<number, { at: number; settings: Record<string, string> }>()

function cacheSettings(id: number, settings: Record<string, string>): void {
	settingsWriteThrough.delete(id)
	settingsWriteThrough.set(id, { at: Date.now(), settings: { ...settings } })
	while (settingsWriteThrough.size > SETTINGS_CACHE_MAX) {
		const oldest = settingsWriteThrough.keys().next().value
		if (oldest === undefined) break
		settingsWriteThrough.delete(oldest)
	}
}

function cachedSettings(id: number): Record<string, string> | null {
	const hit = settingsWriteThrough.get(id)
	if (!hit) return null
	if (Date.now() - hit.at > SETTINGS_CACHE_TTL_MS) {
		settingsWriteThrough.delete(id)
		return null
	}
	return { ...hit.settings }
}

async function readSettings(c: Context<App>, id: number): Promise<Record<string, string> | null> {
	// Never serve the write-through cache under vitest: tests reset KV between cases.
	if (String(c.env.ENVIRONMENT ?? '').toLowerCase() !== 'vitest') {
		const mine = cachedSettings(id)
		if (mine !== null) return mine
	}
	// The hub DO copy FIRST, KV only as fallback. This used to read KV first and
	// consult the hub only when KV had never seen the player — but KV is
	// eventually consistent across colos (~60s), so the refetch that
	// PlayerSettings.Refresh triggers could land on another colo, read the
	// pre-toggle map out of KV, and flip the switch back until KV converged or
	// the page was re-entered. The hub mirror is written before the refresh
	// push goes out (see writeSettings/syncHubAndRefresh), so a hub-first read
	// is read-your-write for exactly the refetch the push causes. Bounded: a
	// slow hub degrades to the KV copy rather than hanging the read.
	try {
		const fromHub = await withHubTimeout(
			() => c.env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').getPlayerSettings(id),
			400
		)
		if (fromHub !== null) {
			cacheSettings(id, fromHub)
			return fromHub
		}
	} catch {
		// Hub unavailable; KV below is eventually consistent, not a strong read.
	}
	try {
		const fromKv = await c.env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			`player:${id}`,
			'json'
		)
		if (fromKv !== null) return fromKv
	} catch {
		// KV unavailable too; caller seeds defaults / treats as no stored map.
	}
	return null
}

/** Mirror into the hub and push the refresh to the client, off the request path. */
async function syncHubAndRefresh(
	c: Context<App>,
	id: number,
	settings: Record<string, string>
): Promise<void> {
	// Retry once: a transient DO hiccup must not leave the hub stale forever.
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await withHubTimeout(
				() => c.env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').setPlayerSettings(id, settings),
				2000
			)
			break
		} catch {
			if (attempt === 1) return
			await new Promise((resolve) => setTimeout(resolve, 150))
		}
	}
	try {
		await withHubTimeout(
			() =>
				c.env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').notifyPlayer(
					id,
				NotificationType.PlayerSettingsRefresh
			),
			2000
		)
	} catch {
		// Both stores committed; socket delivery is best-effort.
	}
}

/**
 * Lane D zero-loss: live settings writes enqueue a replication event
 * per changed key into the shared D1 outbox (same schema/origin/lamport
 * as api replication-db.ts), awaited — a failed enqueue answers 503 so
 * the client retries the idempotent PUT instead of the change silently
 * never reaching CMO. Skipped only when replication was never
 * bootstrapped (no outbox table) or no DB binding (tests).
 */
let outboxKnown: boolean | null = null
async function enqueueSettingsReplication(
	c: Context<App>,
	id: number,
	entries: Array<{ key: string; value: string | null }>
): Promise<void> {
	const db = c.env.DB
	if (!db || entries.length === 0 || id <= 1) return
	if (outboxKnown === null) {
		const row = await db
			.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'outbox'`)
			.first<{ ok: number }>()
			.catch(() => null)
		outboxKnown = row !== null
	}
	if (!outboxKnown) return
	const originRow = await db
		.prepare(`SELECT value FROM replication_state WHERE key = 'origin'`)
		.first<{ value: string }>()
		.catch(() => null)
	const origin = originRow?.value || 'cf'
	for (const { key, value } of entries) {
		if (!key || key.length > 128) continue
		const entityId = `${origin}:${id}|${key}`
		const payload = JSON.stringify({
			accountReplicationId: `${origin}:${id}`,
			key,
			value,
		})
		const lamport = await db
			.prepare(
				`INSERT INTO replication_state VALUES ('lamport', '1')
				 ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
				 RETURNING CAST(value AS INTEGER) AS version`
			)
			.first<{ version: number }>()
		const version = lamport!.version
		await db.batch([
			db
				.prepare(
					`INSERT INTO outbox(entity, entity_id, op, payload, version, origin,
					 idempotency_key, created_at) VALUES ('settings', ?1, 'set', ?2, ?3, ?4, ?5, ?6)`
				)
				.bind(
					entityId,
					payload,
					version,
					origin,
					`${origin}:settings:${entityId}:${version}`,
					Date.now()
				),
			db
				.prepare(
					`INSERT INTO entity_versions VALUES ('settings', ?1, ?2, ?3, 0, ?4)
					 ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					 origin = excluded.origin, deleted = 0, updated_at = excluded.updated_at`
				)
				.bind(entityId, version, origin, Date.now()),
		])
	}
}

function scheduleBackground(c: Context<App>, task: Promise<void>): void {
	try {
		c.executionCtx.waitUntil(task)
	} catch {
		void task.catch(() => {})
	}
}

/**
 * Persist the fallback FIRST and answer as soon as KV is written. The hub mirror and
 * the refresh push run in the background (bounded, retried), so toggling a setting
 * never waits on the shared global DO and can never be rejected/rolled back by a
 * transient hub timeout — which is what made switches lag or snap back.
 */
async function writeSettings(
	c: Context<App>,
	id: number,
	settings: Record<string, string>
): Promise<void> {
	await c.env.RECFLARE_PLAYER_SETTINGS.put(`player:${id}`, JSON.stringify(settings))
	cacheSettings(id, settings)
	// Give a warm hub a tiny window so the next read on another colo sees the write;
	// past that, let the retry finish in the background instead of stalling the click.
	try {
		await withHubTimeout(
			() => c.env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').setPlayerSettings(id, settings),
			250
		)
		scheduleBackground(c, pushSettingsRefresh(c, id))
	} catch {
		scheduleBackground(c, syncHubAndRefresh(c, id, settings))
	}
}

async function pushSettingsRefresh(c: Context<App>, id: number): Promise<void> {
	try {
		await withHubTimeout(
			() =>
				c.env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').notifyPlayer(
					id,
				NotificationType.PlayerSettingsRefresh
			),
			2000
		)
	} catch {
		// Both stores committed; socket delivery is best-effort.
	}
}

/** Results.Unauthorized() equivalent — 401 with empty body. */
function unauthorized(c: Context<App>) {
	return c.body(null, 401)
}

const HAS_CHOSEN_USERNAME = 'Recroom.AccountCreation.HasChosenUsername'
const HAS_CREATED_PASSWORD = 'Recroom.AccountCreation.HasCreatedPassword'

/**
 * Self-heal the account-creation gate flags from the account row.
 *
 * The defaults seed HasChosenUsername/HasCreatedPassword=false for every
 * player with empty KV — including website-signup accounts, which already
 * have a username and a password hash (accounts /fluxsocial/signup writes
 * neither flag; it has no KV binding). The client then prompts Choose
 * username/password, and changepassword rejected the first-set shape
 * (oldPassword empty) because a hash already exists: generic client error,
 * every retry, no way through (Timopiece, 2027-01-02).
 *
 * Derive instead: a non-empty username means chosen, a stored passwordHash
 * means created. OR-merge only — never downgrade a stored 'true' — persist
 * through writeSettings (KV + hub mirror + cache, so the hub-first read
 * cannot re-serve the stale false flags) plus the CMO replication outbox,
 * and fail open (return `stored`) when DB is unbound or the read fails, so
 * this can never break settings reads.
 */
async function healAccountCreationFlags(
	c: Context<App>,
	id: number,
	stored: Record<string, string>
): Promise<Record<string, string>> {
	if (stored[HAS_CHOSEN_USERNAME] === 'true' && stored[HAS_CREATED_PASSWORD] === 'true') {
		return stored
	}
	try {
		const row = await c.env.DB?.prepare(
			"SELECT json_extract(data, '$.username') AS username, " +
				"json_extract(data, '$.passwordHash') AS passwordHash " +
				'FROM account WHERE account_id = ?1'
		)
			.bind(id)
			.first<{ username: string | null; passwordHash: string | null }>()
		if (!row) return stored
		const healed = { ...stored }
		if (row.username) healed[HAS_CHOSEN_USERNAME] = 'true'
		if (row.passwordHash) healed[HAS_CREATED_PASSWORD] = 'true'
		const changed = [HAS_CHOSEN_USERNAME, HAS_CREATED_PASSWORD].filter(
			(key) => healed[key] !== stored[key]
		)
		if (changed.length === 0) return stored
		await writeSettings(c, id, healed).catch(() => {})
		await enqueueSettingsReplication(
			c,
			id,
			changed.map((key) => ({ key, value: healed[key] }))
		).catch(() => {})
		return healed
	} catch {
		return stored
	}
}

/**
 * Pull `{ key, value }` pairs out of a PUT body: a form-urlencoded `key`/`value`,
 * or a JSON body (single object or array). Entries with an empty key are dropped.
 */
async function parseSettings(c: Context<App>): Promise<Array<{ key: string; value: string }>> {
	const contentType = c.req.header('content-type') ?? ''

	if (contentType.includes('application/json')) {
		const body = await c.req.json<unknown>().catch(() => null)
		const list = Array.isArray(body) ? body : body == null ? [] : [body]
		return list
			.map((o) => {
				const rec = o as Record<string, unknown>
				const key = rec.key ?? rec.Key
				const value = rec.value ?? rec.Value
				return {
					key: typeof key === 'string' ? key : '',
					value:
						typeof value === 'string'
							? value
							: typeof value === 'number' || typeof value === 'boolean'
								? String(value)
								: '',
				}
			})
			.filter((s) => s.key !== '')
	}

	// form-urlencoded / multipart
	const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
	const key = typeof form.key === 'string' ? form.key : ''
	const value = typeof form.value === 'string' ? form.value : ''
	return key ? [{ key, value }] : []
}

/**
 * Pull the setting name(s) to remove out of a DELETE body. The client sends a bare
 * form-urlencoded `key=PlayerShoppingBagId` — with no `value`, and (unlike its PUTs) not
 * always a `content-type` Hono's body parser recognises on a DELETE, so an unparsed body
 * is re-read as raw text. A JSON body is accepted too, as a bare string, a `{ key }`
 * object, or an array of either. Blank names are dropped.
 */
async function parseDeleteKeys(c: Context<App>): Promise<string[]> {
	const contentType = c.req.header('content-type') ?? ''

	if (contentType.includes('application/json')) {
		const body = await c.req.json<unknown>().catch(() => null)
		const list = Array.isArray(body) ? body : body == null ? [] : [body]
		return list
			.map((o) => {
				if (typeof o === 'string') return o
				const rec = o as Record<string, unknown>
				const key = rec.key ?? rec.Key
				return typeof key === 'string' ? key : ''
			})
			.filter((k) => k !== '')
	}

	// Pick ONE read of the body from the content-type: Hono's parser only recognises the
	// form types, and re-reading as text after it has cached a FormData re-serialises the
	// body as multipart, so trying both in turn parses garbage.
	let key = ''
	if (contentType.includes('form-data') || contentType.includes('x-www-form-urlencoded')) {
		const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
		if (typeof form.key === 'string') key = form.key
	} else {
		key = new URLSearchParams(await c.req.text().catch(() => '')).get('key') ?? ''
	}

	// Last resort, for a client that hangs the name off the URL instead.
	if (key === '') key = c.req.query('key') ?? ''
	return key ? [key] : []
}

const app = new Hono<App>()
	.use(
		'*',
		// middleware
		(c, next) => {
			c.header('Cache-Control', 'private, no-store')
			return useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
		}
	)

	.onError(withOnError())
	.notFound(withNotFound())

	// Root health check.
	.get(
		'/',
		describeRoute({
			tags: ['Service'],
			summary: 'Health check',
			description: 'Liveness probe for the playersettings worker. No auth.',
			responses: { 200: json(HealthResponse, 'Service is up') },
		}),
		(c) => c.json({ service: 'playersettings', status: 'ok' })
	)

	// The authenticated player's settings as `{ PlayerId, Key, Value }`. Reads
	// the per-player KV map; seeds (and persists) the defaults on first read.
	.get(
		'/playersettings',
		describeRoute({
			tags: ['Player Settings'],
			summary: 'The player’s settings',
			description: [
				'The authenticated player’s settings as `{ PlayerId, Key, Value }` entries, read from',
				'their KV map. A player with nothing stored is seeded with the reference defaults',
				'(Recroom.OOBE, TUTORIAL_COMPLETE_MASK, FIRST_TIME_IN_FLAGS), which are persisted on',
				'that first read.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(PlayerSettingEntry.array(), 'The player’s settings (defaults on first read)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			let stored = await readSettings(c, id)
			if (!stored || Object.keys(stored).length === 0) {
				stored = Object.fromEntries(DEFAULT_SETTINGS.map((s) => [s.Key, s.Value]))
				// Seeding is best-effort; defaults remain readable without the hub.
				await writeSettings(c, id, stored).catch(() => {})
			}
			// Website/admin-created credentials must not re-prompt in game.
			stored = await healAccountCreationFlags(c, id, stored)

			return c.json(
				Object.entries(stored).map(([Key, Value]) => ({ PlayerId: id, Key, Value })),
				200,
				{ 'Cache-Control': 'private, no-store' }
			)
		}
	)

	// Upsert player settings into KV, keyed by the authenticated player id.
	// A full replace would overwrite the player's entire set; we merge so individual key PUTs
	// (e.g. `key=PlayerSessionCount&value=1`) don't wipe the rest.
	.put(
		'/playersettings',
		describeRoute({
			tags: ['Player Settings'],
			summary: 'Write the player’s settings',
			description: [
				'Upserts the posted setting(s) into the caller’s KV map. The write MERGES: a single',
				'key PUT (`key=PlayerSessionCount&value=1`, which is what the client sends) leaves the',
				'player’s other settings alone. A JSON body is also accepted, as one object or an',
				'array, in either `key`/`value` or `Key`/`Value` casing; entries with an empty key are',
				'dropped. An unparseable or empty body is a no-op 200, not a 400. On success the',
				'body is the caller’s updated settings in the same `{ PlayerId, Key, Value }` shape',
				'as GET, so the client can re-render the changed toggle in place.',
			].join(' '),
			security: AUTHED,
			requestBody: formOrJson(SettingFormWrite, SettingJsonWrite, 'The setting(s) to write'),
			responses: {
				200: json(PlayerSettingEntry.array(), 'The updated settings after the write'),
				503: {
					description: 'KV saved but strong store unavailable; retry without refreshing settings',
				},
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const incoming = await parseSettings(c)
			if (incoming.length === 0) {
				const current = (await readSettings(c, id)) ?? {}
				return c.json(
					Object.entries(current).map(([Key, Value]) => ({ PlayerId: id, Key, Value })),
					200,
					{ 'Cache-Control': 'private, no-store' }
				)
			}

			const existing = await readSettings(c, id)
			const merged: Record<string, string> = { ...existing }
			for (const { key, value } of incoming) merged[key] = value

			await writeSettings(c, id, merged)
			try {
				await enqueueSettingsReplication(c, id, incoming)
			} catch {
				return c.body('settings saved; replication enqueue failed, retry', 503)
			}
			// Answer with the updated settings (same shape as GET) so a bound toggle
			// re-renders in place from the write response instead of waiting for a
			// Watch close/reopen to refetch.
			return c.json(
				Object.entries(merged).map(([Key, Value]) => ({ PlayerId: id, Key, Value })),
				200,
				{ 'Cache-Control': 'private, no-store' }
			)
		}
	)

	// Remove a setting from the caller's map. The client sends `key=PlayerShoppingBagId`
	// when it drops a value it no longer wants defaulted (a stale shopping bag id, say)
	// rather than writing an empty string over it.
	.delete(
		'/playersettings',
		describeRoute({
			tags: ['Player Settings'],
			summary: 'Delete a player setting',
			description: [
				'Removes the named setting(s) from the caller’s KV map. The client sends a bare',
				'form-urlencoded `key=PlayerShoppingBagId` (no `value`); a JSON body — a string, a',
				'`{ key }` object, or an array of either — and a `?key=` query param are also read.',
				'Deleting a key that isn’t stored, or sending nothing to delete, is a no-op 200, not a',
				'404. On success the body is the caller’s remaining settings in the GET shape.',
				'',
				'Note that emptying the map entirely puts the player back to a first read: the next',
				'`GET` re-seeds the defaults.',
			].join(' '),
			security: AUTHED,
			requestBody: formOrJson(SettingFormDelete, SettingJsonDelete, 'The setting(s) to remove'),
			responses: {
				200: json(PlayerSettingEntry.array(), 'The remaining settings after the delete'),
				503: {
					description: 'KV saved but strong store unavailable; retry without refreshing settings',
				},
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const keys = await parseDeleteKeys(c)
			if (keys.length === 0) return c.body(null, 200)

			const existing = await readSettings(c, id)
			if (!existing) return c.body(null, 200)

			const remaining = { ...existing }
			let removed = false
			for (const key of keys) {
				if (key in remaining) {
					delete remaining[key]
					removed = true
				}
			}
			if (removed) {
				await writeSettings(c, id, remaining)
				try {
					await enqueueSettingsReplication(
						c,
						id,
						keys.map((key) => ({ key, value: null }))
					)
				} catch {
					return c.body('settings saved; replication enqueue failed, retry', 503)
				}
				await pushSettingsRefresh(c, id)
			}

			return c.json(
				Object.entries(remaining).map(([Key, Value]) => ({ PlayerId: id, Key, Value })),
				200,
				{ 'Cache-Control': 'private, no-store' }
			)
		}
	)

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare playersettings',
					version: '1.0.0',
					description: [
						'The player key/value settings bag for recflare, a private-server reimplementation of',
						'the Rec Room backend. The client reads these on load and writes them back as the',
						'player toggles options; they are stored in a per-player KV map, seeded with the',
						'reference defaults on a player’s first read.',
					].join('\n'),
				},
				servers: [{ url: 'https://playersettings.recflare.net', description: 'Production' }],
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'An `access_token` from the auth worker’s `POST /connect/token`.',
						},
					},
				},
			},
		})
	)
)

export default app
