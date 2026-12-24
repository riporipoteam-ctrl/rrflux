import type { Context, Next } from 'hono'

/**
 * Shared edge cache for responses that declare themselves public.
 *
 * Why this exists (2026-12-24 slow-UI / D1-burn audit): Cloudflare Workers
 * bypass the shared cache unless the worker uses the Cache API, so a
 * `Cache-Control: public` header alone stored nothing — the accounts and
 * clubs workers set public headers on profile/search/browse reads and every
 * open still rebuilt the answer from D1. The api and rooms workers did use
 * the Cache API, but keyed entries by a hash of the caller's Authorization
 * header and background-refreshed any authed entry older than 2s. The feeds
 * behind those entries are identical for every caller (their handlers say
 * so, and `public` is the HTTP declaration that a shared cache may store
 * and reuse the response even for authorized requests), so the auth-scoped
 * key meant no two players ever shared an entry, every token refresh went
 * cold, and the 2s refresh rebuilt the feed from D1 on effectively every
 * page open — latency was hidden, D1 rows were not saved.
 *
 * This middleware is the one implementation for all four workers:
 *   - Only GETs, only 200s whose Cache-Control says `public` and neither
 *     `no-store` nor `private` are stored. Anything caller-dependent must
 *     not declare `public` (see the customAvatarItems fromCreator route,
 *     which varies by viewer and is explicitly no-store for this reason).
 *   - The key is the URL alone, so one player's open warms the entry for
 *     everyone in the colo until it refreshes.
 *   - A hit is served immediately (never rebuilt on the request path) and
 *     refreshed once in the background when it is older than
 *     {@link refreshAfterMs} — derived from the response's own max-age
 *     instead of a flat 2s, deduped per key per isolate.
 *   - A request carrying `Cache-Control: no-cache` bypasses the hit, so a
 *     caller that explicitly needs the live answer still gets it (and its
 *     fresh response replaces the entry).
 *   - Never caches under vitest: tests mutate D1 between identical GET URLs
 *     and expect fresh responses.
 *
 * `fetchSelf` re-dispatches the refresh through the owning app (with the
 * refresh marker header set, so the refresh itself does not serve the stale
 * entry it is replacing). It is a callback because the app object does not
 * exist yet while its middleware chain is being built.
 */

const REFRESH_HEADER = 'x-fluxrec-cache-refresh'
/** Store-time stamp on the cached copy (stripped before serving a hit). */
const CACHED_AT_HEADER = 'x-fluxrec-cached-at'

/** In-flight background refreshes, deduped per cache key per isolate. */
const refreshInFlight = new Map<string, Promise<void>>()

/** True when a Cache-Control value permits shared-cache storage. */
export function isPublicCacheable(cacheControl: string): boolean {
	const cc = cacheControl.toLowerCase()
	return cc.includes('public') && !cc.includes('no-store') && !cc.includes('private')
}

/**
 * How old a cached entry may get before a hit also schedules a background
 * refresh. Derived from the response's own freshness lifetime
 * (`s-maxage` wins over `max-age`, as it is the shared-cache directive):
 * short-lived entries refresh at their declared lifetime, minute-scale
 * feeds (rooms/search, max-age=120) refresh at most once a minute per colo
 * instead of on every open, and hour-scale static config refreshes at most
 * every 15 minutes. Serving is never blocked on the refresh either way —
 * this only bounds how stale the NEXT open can be, and how often D1 pays
 * for a rebuild nobody is waiting on.
 */
export function refreshAfterMs(cacheControl: string): number {
	const cc = cacheControl.toLowerCase()
	const seconds = (name: string): number | null => {
		const match = new RegExp(`(?:^|,)\\s*${name}=(\\d+)`).exec(cc)
		return match === null ? null : Number.parseInt(match[1]!, 10)
	}
	const maxAge = seconds('s-maxage') ?? seconds('max-age') ?? 30
	if (maxAge <= 60) return Math.max(maxAge, 5) * 1000
	if (maxAge <= 600) return 60_000
	return 900_000
}

export interface PublicEdgeCacheOptions {
	/** Re-dispatch a request through the owning app (its `fetch`). */
	fetchSelf: (
		request: Request,
		env: unknown,
		ctx: Pick<ExecutionContext, 'waitUntil'>
	) => Response | Promise<Response>
}

export function withPublicEdgeCache(options: PublicEdgeCacheOptions) {
	return async (c: Context, next: Next): Promise<Response | void> => {
		if (c.req.method !== 'GET') return next()
		// Cookies are ambient credentials: a response to a cookie-bearing
		// request may be personalized even when labelled public. Bypass.
		if (c.req.header('cookie')) return next()
		const env = c.env as { ENVIRONMENT?: string } | undefined
		if (String(env?.ENVIRONMENT ?? '').toLowerCase() === 'vitest') return next()
		const cache =
			typeof caches === 'undefined' ? null : (caches as unknown as { default?: Cache }).default
		if (!cache) return next()

		// Shared key: the URL alone. A `public` response is by declaration the
		// same for every caller, so keying on Authorization only fragments it.
		const key = new Request(c.req.url + '.pub', { method: 'GET' })
		const isRefresh = c.req.header(REFRESH_HEADER) === '1'
		const wantsLive = (c.req.header('cache-control') ?? '').toLowerCase().includes('no-cache')

		let hit: Response | undefined
		if (!isRefresh && !wantsLive) {
			try {
				hit = await cache.match(key)
			} catch {
				// Cache unavailable: fall through to the handler.
			}
		}
		if (hit) {
			const storedAt = Date.parse(
				hit.headers.get(CACHED_AT_HEADER) ?? hit.headers.get('date') ?? ''
			)
			const ageMs = Number.isFinite(storedAt) ? Date.now() - storedAt : Number.POSITIVE_INFINITY
			if (ageMs > refreshAfterMs(hit.headers.get('cache-control') ?? '')) {
				const dedupeKey = c.req.url
				if (!refreshInFlight.has(dedupeKey)) {
					try {
						const headers = new Headers(c.req.raw.headers)
						headers.set(REFRESH_HEADER, '1')
						const refresh = new Request(c.req.url, { method: 'GET', headers })
						const task = Promise.resolve(options.fetchSelf(refresh, c.env, c.executionCtx))
							.then(() => undefined)
							.catch(() => undefined)
							.finally(() => refreshInFlight.delete(dedupeKey))
						refreshInFlight.set(dedupeKey, task)
						c.executionCtx.waitUntil(task)
					} catch {
						refreshInFlight.delete(dedupeKey)
						// No executionCtx (tests): serve the cached entry as-is.
					}
				}
			}
			// Strip the store-time stamp: it is bookkeeping, not wire contract.
			const served = new Response(hit.body, hit)
			served.headers.delete(CACHED_AT_HEADER)
			return served
		}

		await next()
		if (c.res.status !== 200) return
		if (!isPublicCacheable(c.res.headers.get('cache-control') ?? '')) return
		if (c.res.headers.has('set-cookie')) return
		try {
			const stored = c.res.clone()
			stored.headers.set(CACHED_AT_HEADER, new Date().toISOString())
			c.executionCtx.waitUntil(cache.put(key, stored))
		} catch {
			// No executionCtx (tests) or cache write failure: response already served.
		}
	}
}
