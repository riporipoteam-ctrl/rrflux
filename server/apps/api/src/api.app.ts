import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import { withCleanSpec, withDefaultCors, withNotFound, withOnError } from '@repo/hono-helpers'

import { accountRoutes } from './routes/account'
import { adminRoutes } from './routes/admin'
import { cloudPlayRoutes } from './routes/cloud-play'
import { avatarRoutes } from './routes/avatar'
import { clientGapRoutes } from './routes/client-gaps'
import { configRoutes } from './routes/config'
import { eventRoutes } from './routes/events'
import { gameplayRoutes } from './routes/gameplay'
import { imageRoutes } from './routes/images'
import { inventoryRoutes } from './routes/inventory'
import { moderationRoutes } from './routes/moderation'
import { progressionRoutes } from './routes/progression'
import { roomRoutes } from './routes/rooms'
import { socialRoutes } from './routes/social'
import { proxyTo } from './service-proxy'

import { buildEndpoints } from '../../ns/src/endpoints'

import type { App } from './context'

/**
 * The Game API surface. Endpoints that would be backed by a database or on-disk
 * JSON files are stubbed here — no bindings yet.
 * Auth-gated routes still validate the Bearer JWT issued by the `auth` worker.
 *
 * Placeholder responses for file-backed endpoints are marked `TODO: hydrate`.
 *
 * Routes are grouped into per-domain controllers under `./routes` and mounted
 * at `/` below. Shared request helpers live in `./http`.
 */

// strict: false so trailing-slash routes (e.g. `/gifts/consume/`) match either form.
const app = new Hono<App>({ strict: false })

app.use(
	'*',
	// middleware
	(c, next) =>
		useWorkersLogger(c.env.NAME, {
			environment: c.env.ENVIRONMENT,
			release: c.env.SENTRY_RELEASE,
		})(c, next)
)

// The website (`www`) is a browser origin calling these endpoints directly, the way
// rec.net's own site called the game's API — so the responses need CORS headers or
// the browser discards them. `origin: '*'` is deliberate and safe HERE because these
// endpoints authenticate with a bearer token in the `Authorization` header, never a
// cookie: a hostile page can't read another origin's stored token, so there is no
// ambient credential for `*` to expose. Do not add cookie auth without narrowing it.
app.use('*', withDefaultCors())

// v1.1.84: per-route request counters (Workers Free daily quota debug).
// Counts live in isolate memory; one JSON row per minute goes to D1.
// Never blocks a response; silently no-ops when the table/binding is absent.
type UsageState = { day: string; counts: Map<string, number>; lastFlush: number }
const usageState: UsageState = { day: '', counts: new Map(), lastFlush: 0 }
function usageKey(method: string, pathname: string): string {
	const parts = (pathname.replace(/\/+$/, '') || '/').split('/').slice(0, 5)
	return method + ' ' + parts.map((s) => (/^[0-9]+$/.test(s) || /^[0-9a-fA-F-]{8,}$/.test(s) || s.length > 40 ? ':x' : s)).join('/')
}
app.use('*', async (c, next) => {
	try {
		const now = Date.now()
		const day = new Date(now).toISOString().slice(0, 10)
		if (usageState.day !== day) {
			usageState.day = day
			usageState.counts.clear()
			usageState.lastFlush = now
		}
		const key = usageKey(c.req.method, c.req.path)
		usageState.counts.set(key, (usageState.counts.get(key) ?? 0) + 1)
		if (now - usageState.lastFlush >= 60000) {
			usageState.lastFlush = now
			const bucket = Object.fromEntries(usageState.counts)
			usageState.counts.clear()
			const db = (c.env as { DB?: D1Database }).DB
			if (db) {
				const flush = db.prepare('INSERT INTO usage_flushes (ts, data) VALUES (?, ?)').bind(now, JSON.stringify(bucket)).run().catch(() => undefined)
				try { c.executionCtx.waitUntil(flush) } catch { /* tests */ }
			}
		}
	} catch { /* never break a request over accounting */ }
	await next()
})

// v1.1.57: make public Cache-Control responses actually live at the edge.
// Cloudflare Workers bypass the shared cache unless the worker uses the
// Cache API, so every Watch page open was rebuilding the same JSON from D1/FS.
// Only responses that explicitly say `public` (never `no-store`) are stored,
// keyed by URL (+ an auth hash), and served straight back on the next Watch page open.
app.use('*', async (c, next) => {
	if (c.req.method !== 'GET') return next()
	// Never cache under the vitest integration suite: tests mutate D1 between
	// identical GET URLs and expect fresh responses.
	if (String((c.env as { ENVIRONMENT?: string }).ENVIRONMENT ?? '').toLowerCase() === 'vitest') {
		return next()
	}
	const cache =
		typeof caches === 'undefined' ? null : (caches as unknown as { default?: Cache }).default
	if (!cache) return next()
	// Auth-scoped key: some 'public' catalog responses differ by caller/role;
	// hashing the Authorization header keeps entries from leaking across users.
	const auth = c.req.header('authorization') ?? ''
	let authKey = ''
	if (auth) {
		let h = 2166136261
		for (let i = 0; i < auth.length; i++) {
			h = Math.imul(h ^ auth.charCodeAt(i), 16777619) >>> 0
		}
		authKey = `.a${h.toString(36)}`
	}
	const key = new Request(c.req.url + authKey, { method: 'GET' })
	const isRefresh = c.req.header('x-fluxrec-cache-refresh') === '1'
	let hit: Response | undefined
	if (!isRefresh) {
		try {
			hit = await cache.match(key)
		} catch {
			// Cache unavailable: fall through to the handler.
		}
	}
	if (hit) {
		// v1.1.80: authenticated Watch pages paint instantly from the edge. A stale
		// entry used to be discarded and rebuilt on the request path (D1/FS queries
		// before the first byte), so every page load waited on the origin. Now the
		// cached body is returned immediately and one background refresh rebuilds
		// it for the next open (near-live state within a couple of seconds).
		if (auth) {
			const at = Date.parse(hit.headers.get('date') ?? '')
			if (!Number.isFinite(at) || Date.now() - at > 2000) {
				try {
					const headers = new Headers(c.req.raw.headers)
					headers.set('x-fluxrec-cache-refresh', '1')
					const refresh = new Request(c.req.url, { method: 'GET', headers })
					c.executionCtx.waitUntil(
						app
							.fetch(refresh, c.env, c.executionCtx)
							.then(() => undefined)
							.catch(() => undefined)
					)
				} catch {
					// No executionCtx (tests): serve the cached entry as-is.
				}
			}
		}
		return hit
	}
	await next()
	if (c.res.status !== 200) return
	const cc = c.res.headers.get('cache-control') ?? ''
	if (!cc.includes('public') || cc.includes('no-store')) return
	try {
		const res = c.res.clone()
		c.executionCtx.waitUntil(cache.put(key, res))
	} catch {
		// No executionCtx (tests) or cache write failure: response is already served.
	}
})

app.onError(withOnError())
app.notFound(withNotFound())

// Item detail, room-shop and owned-inventory paths are owned by Econ. Older clients
// that address this API host still need the same response as the discovered Econ host.
app.all('/api/avatar/v4/items', proxyTo((env) => env.ECON))
app.all('/api/items/*', proxyTo((env) => env.ECON))
app.all('/api/ugcPurchasables/*', proxyTo((env) => env.ECON))
app.all('/econ/*', proxyTo((env) => env.ECON))

// ---- Controllers ----------------------------------------------------------
app.route('/', configRoutes)
app.route('/', socialRoutes)
app.route('/', progressionRoutes)
app.route('/', avatarRoutes)
app.route('/', gameplayRoutes)
app.route('/', eventRoutes)
app.route('/', moderationRoutes)
app.route('/', inventoryRoutes)
app.route('/', roomRoutes)
app.route('/', imageRoutes)
app.route('/', accountRoutes)
app.route('/', adminRoutes)
app.route('/', cloudPlayRoutes)
app.route('/', clientGapRoutes)

// ---- ns-host service proxies ----------------------------------------------
// Older client configs send service calls to this worker; these proxies call the owning
// workers directly through service bindings rather than relying on public edge routing.
app.all('/api/storefronts/*', proxyTo((env) => env.ECON))
app.all('/rooms/*', proxyTo((env) => env.ROOMS))
app.all('/sections/*', proxyTo((env) => env.DISCOVERY))

// Advertise the deployed worker names from @repo/ns. The old fluxrec-* clones still
// exist in Cloudflare but are not the workers updated by this repository's deploy workflow;
// advertising them caused clients to keep using stale API/Econ code after a deploy.
app.get('/', (c) => c.json(buildEndpoints('ripo-ripoteam.workers.dev')))

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'Flux Rec api',
					version: '1.0.0',
					description: [
						'The catch-all Game API for Flux Rec, a private-server reimplementation of the Rec',
						'Room backend: everything the client calls that has not been split out into its own',
						'worker yet. Today that is config, the friend graph, inventions, saved photos,',
						'player events, reputation and the assorted sinks the client hits while loading.',
						'Relationships, inventions, images and player events are D1-backed; several',
						'endpoints are still stubs, noted per route.',
						'',
						'Expect this surface to shrink. Paths that also exist on a dedicated worker (avatar,',
						'equipment, consumables and objectives on `econ`) are already served there — the',
						'client calls that host and the copy here is a stub, which each route says.',
					].join('\n'),
				},
				servers: [{ url: 'https://api.ripo-ripoteam.workers.dev', description: 'Production' }],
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
