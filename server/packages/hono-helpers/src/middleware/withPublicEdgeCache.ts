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
 *   - The STORED copy outlives the wire max-age (v88): the Cache API evicts
 *     an entry at its stored s-maxage/max-age, so storing the handler's
 *     5-120s lifetime meant the entry was already gone before the
 *     background refresh could ever trigger — at this game's traffic the
 *     first opener after every expiry (in practice: most opens) paid the
 *     full D1 rebuild on the request path, which is the blank/slow page.
 *     The stored copy therefore carries an extended s-maxage covering the
 *     refresh point plus the declared stale-while-revalidate window, the
 *     handler's original Cache-Control rides along in a bookkeeping header
 *     and is restored verbatim on a hit, and staleness stays bounded by
 *     refreshAfterMs + one background rebuild — never by eviction.
 *   - Concurrent cold misses for one key coalesce in-isolate: one leader
 *     rebuilds, followers serve the leader's stored entry instead of
 *     stampeding D1 with identical queries.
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
/** The handler's original Cache-Control (restored on a hit, then stripped). */
const ORIGINAL_CC_HEADER = 'x-fluxrec-cc'

/** In-flight background refreshes, deduped per cache key per isolate. */
const refreshInFlight = new Map<string, Promise<void>>()

/** In-flight cold-miss leaders, so concurrent opens share one rebuild. */
const missInFlight = new Map<string, Promise<void>>()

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

/**
 * A 304 for a conditional GET whose `If-None-Match` matches the stored
 * entry's ETag, or null to serve the body. Without this, the edge hit path
 * re-sent the full body (the sf3 catalog is 4.4MB) to a caller revalidating
 * a copy it already held, and the handler's own conditional handling never
 * ran because the hit short-circuits it. Weak comparison per RFC 9110.
 * Entries stored without an ETag simply never match.
 */
function notModified(c: Context, hit: Response, originalCc: string): Response | null {
	const etag = hit.headers.get('etag')
	const header = c.req.header('if-none-match')
	if (!etag || !header) return null
	const matches = header
		.split(',')
		.map((tag) => tag.trim().replace(/^W\//, ''))
		.some((tag) => tag === '*' || tag === etag)
	if (!matches) return null
	const headers = new Headers({ etag })
	if (originalCc) headers.set('cache-control', originalCc)
	return new Response(null, { status: 304, headers })
}

function directiveSeconds(cacheControl: string, name: string): number | null {
	const match = new RegExp(`(?:^|,)\\s*${name}=(\\d+)`).exec(cacheControl.toLowerCase())
	return match === null ? null : Number.parseInt(match[1]!, 10)
}

/**
 * How long the STORED copy lives in the Cache API. Must cover the
 * background-refresh point plus a stale window, or eviction beats the
 * refresh and the next opener rebuilds synchronously (see header). The
 * wire Cache-Control is unchanged; this only governs the stored copy.
 * Capped at an hour so a deploy's changed shape cannot linger all day —
 * the refresh keeps replacing the entry long before that in practice.
 */
export function storeTtlSeconds(cacheControl: string): number {
	const declared =
		directiveSeconds(cacheControl, 's-maxage') ?? directiveSeconds(cacheControl, 'max-age') ?? 30
	const staleWindow = directiveSeconds(cacheControl, 'stale-while-revalidate') ?? 600
	const refreshSec = refreshAfterMs(cacheControl) / 1000
	return Math.min(3600, Math.max(declared, refreshSec) + Math.min(staleWindow, 1800))
}

export interface PublicEdgeCacheOptions {
	/** Re-dispatch a request through the owning app (its `fetch`). */
	fetchSelf: (
		request: Request,
		env: unknown,
		ctx: Pick<ExecutionContext, 'waitUntil'>
	) => Response | Promise<Response>
	/**
	 * Route guard for workers mixing public feeds with caller-dependent
	 * reads under one app (lists): return false to bypass entirely. The
	 * public-declaration check still applies on top of this.
	 */
	shouldCache?: (c: Context) => boolean
	/**
	 * Cache-Control to stamp on a 200 GET that declared none (and passes
	 * shouldCache), making it storable. Only for routes audited as
	 * caller-independent.
	 */
	defaultCacheControl?: string
}

export function withPublicEdgeCache(options: PublicEdgeCacheOptions) {
	return async (c: Context, next: Next): Promise<Response | void> => {
		if (c.req.method !== 'GET') return next()
		if (options.shouldCache && !options.shouldCache(c)) return next()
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
			const originalCc =
				hit.headers.get(ORIGINAL_CC_HEADER) ?? hit.headers.get('cache-control') ?? ''
			if (ageMs > refreshAfterMs(originalCc)) {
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
			const conditional = notModified(c, hit, originalCc)
			if (conditional) return conditional
			// Strip bookkeeping, restore the handler's own Cache-Control:
			// the extended stored s-maxage is not wire contract.
			const served = new Response(hit.body, hit)
			served.headers.delete(CACHED_AT_HEADER)
			served.headers.delete(ORIGINAL_CC_HEADER)
			if (originalCc) served.headers.set('cache-control', originalCc)
			return served
		}

		// Cold-miss coalescing: a concurrent identical open is already
		// rebuilding this key — wait for it (bounded) and serve its entry
		// instead of running the same D1 queries in parallel.
		if (!isRefresh && !wantsLive) {
			const leader = missInFlight.get(c.req.url)
			if (leader) {
				await Promise.race([
					leader.catch(() => undefined),
					new Promise((resolve) => setTimeout(resolve, 10_000)),
				])
				try {
					const filled = await cache.match(key)
					if (filled) {
						const originalCc =
							filled.headers.get(ORIGINAL_CC_HEADER) ?? filled.headers.get('cache-control') ?? ''
						const conditional = notModified(c, filled, originalCc)
						if (conditional) return conditional
						const served = new Response(filled.body, filled)
						served.headers.delete(CACHED_AT_HEADER)
						served.headers.delete(ORIGINAL_CC_HEADER)
						if (originalCc) served.headers.set('cache-control', originalCc)
						return served
					}
				} catch {
					// Fall through and rebuild ourselves.
				}
			}
		}

		let releaseLeader: (() => void) | undefined
		if (!isRefresh && !wantsLive && !missInFlight.has(c.req.url)) {
			missInFlight.set(
				c.req.url,
				new Promise<void>((resolve) => {
					releaseLeader = resolve
				})
			)
		}
		try {
			await next()
			if (c.res.status !== 200) return
			if (!c.res.headers.has('cache-control') && options.defaultCacheControl) {
				c.res.headers.set('cache-control', options.defaultCacheControl)
			}
			const wireCc = c.res.headers.get('cache-control') ?? ''
			if (!isPublicCacheable(wireCc)) return
			if (c.res.headers.has('set-cookie')) return
			try {
				const stored = c.res.clone()
				stored.headers.set(CACHED_AT_HEADER, new Date().toISOString())
				stored.headers.set(ORIGINAL_CC_HEADER, wireCc)
				// Extended stored lifetime (see header): eviction must not
				// beat the background refresh.
				stored.headers.set(
					'cache-control',
					`public, max-age=0, s-maxage=${storeTtlSeconds(wireCc)}`
				)
				// Followers are released only once the entry is actually
				// stored, but the leader's own response is not delayed by
				// the put: it rides waitUntil.
				const put = cache.put(key, stored).catch(() => undefined)
				if (releaseLeader) {
					const release = releaseLeader
					releaseLeader = undefined
					const done = put.then(() => {
						missInFlight.delete(c.req.url)
						release()
					})
					try {
						c.executionCtx.waitUntil(done)
					} catch {
						// No executionCtx: done still runs as a microtask chain.
					}
				}
			} catch {
				// Cache write failure: response already served.
			}
		} finally {
			if (releaseLeader) {
				missInFlight.delete(c.req.url)
				releaseLeader()
			}
		}
	}
}
