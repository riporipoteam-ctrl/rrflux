import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	withCleanSpec,
	withDefaultCors,
	withNotFound,
	withOnError,
	withPublicEdgeCache,
} from '@repo/hono-helpers'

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
import { replicationRoutes } from './routes/replication'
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

// Public Cache-Control responses live at the edge under a SHARED key, served
// instantly with a background refresh at the response's own freshness
// lifetime. The previous auth-scoped key + 2s refresh rebuilt identical
// feeds from D1 on effectively every Watch open (see withPublicEdgeCache).
app.use(
	'*',
	withPublicEdgeCache({
		fetchSelf: (request, env, ctx) => app.fetch(request, env as never, ctx as never),
	})
)

// Outermost default: anything that declared no Cache-Control is
// caller-dependent until proven otherwise, so it must not be stored by
// the client or any shared cache. Registered before the controllers so
// it runs last on the way out and only fills gaps — handlers/middleware
// that deliberately declare a public (or their own private) policy keep
// it. This preserves the safety the old social/config '*' blankets
// accidentally provided to every later-mounted controller, without
// clobbering intended public headers.
app.use('*', async (c, next) => {
	await next()
	if (!c.res.headers.has('Cache-Control')) {
		c.res.headers.set('Cache-Control', 'private, no-store, max-age=0')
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
app.route('/', replicationRoutes)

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
