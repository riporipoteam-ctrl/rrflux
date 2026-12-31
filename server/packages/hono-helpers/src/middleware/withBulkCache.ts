import type { Context } from 'hono'

/**
 * Shared edge cache for bulk-lookup reads (v88 slow-UI audit).
 *
 * The client resolves id lists with POSTs whose bodies carry the ids
 * (`POST /account/bulk`, `POST /rooms/bulk` — a few hundred friends / a
 * whole room list per page open). POSTs never enter the HTTP cache, and
 * the handlers declared no-store / nothing, so EVERY People, home, Play
 * and room-list open rebuilt the same public DTOs from D1 chunk queries —
 * a top D1-read burner and a serial wait on every page, even though the
 * answers are identical for every caller (public DTOs; the rooms handler
 * documents that by-id lookup is not an access check).
 *
 * This helper is the POST-shaped equivalent of withPublicEdgeCache:
 *   - The caller canonicalizes the lookup (sorted unique ids + any filter
 *     flag) into `keyMaterial`; the cache key is its SHA-256, so id order
 *     and duplicates do not fragment entries and long lists stay short.
 *   - A hit inside the fresh window is served as-is. A hit past it is
 *     served immediately AND refreshed once in the background (deduped
 *     per key per isolate); the stored copy outlives the fresh window by
 *     the stale window so eviction never forces a synchronous rebuild.
 *   - Only for caller-independent answers. Anything that varies by viewer
 *     (ownership, wishlist, balances) must never come through here.
 *   - Never caches under vitest, for cookie requests, or when the caller
 *     sends `Cache-Control: no-cache` (that read still replaces the entry).
 */

const CACHED_AT_HEADER = 'x-fluxrec-cached-at'
const STALE_WINDOW_SECONDS = 600

const refreshInFlight = new Map<string, Promise<void>>()

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export interface BulkCacheOptions {
	/** Seconds a hit is served without a background refresh. */
	freshSeconds: number
	/**
	 * Optional per-serve transform applied to the parsed body on BOTH hit
	 * and miss, after the cache lookup. For fields that must re-roll per
	 * request even though the bulk of the body is shared-cached (rooms
	 * loading-screen slot 0): the cached copy may carry a stale value, the
	 * transform overwrites it fresh on every serve. Costs a JSON
	 * parse+stringify of the cached body per hit — only pass it where the
	 * per-request freshness is worth that.
	 */
	transform?: (parsed: unknown) => Promise<unknown> | unknown
}

export async function serveCachedBulkJson(
	c: Context,
	keyMaterial: string,
	options: BulkCacheOptions,
	produce: () => Promise<unknown>
): Promise<Response> {
	const wireCc = `public, max-age=${options.freshSeconds}, stale-while-revalidate=${STALE_WINDOW_SECONDS}`
	const env = c.env as { ENVIRONMENT?: string } | undefined
	const cache =
		typeof caches === 'undefined' ? null : (caches as unknown as { default?: Cache }).default
	const bypass =
		!cache ||
		String(env?.ENVIRONMENT ?? '').toLowerCase() === 'vitest' ||
		Boolean(c.req.header('cookie'))
	if (bypass) {
		const produced = await produce()
		const body = options.transform ? await options.transform(produced) : produced
		return c.json(body as never, 200, { 'Cache-Control': wireCc })
	}

	const key = new Request(`https://bulk-cache.invalid/${await sha256Hex(keyMaterial)}`, {
		method: 'GET',
	})
	const wantsLive = (c.req.header('cache-control') ?? '').toLowerCase().includes('no-cache')

	const store = async (body: string): Promise<void> => {
		try {
			await cache.put(
				key,
				new Response(body, {
					headers: {
						'content-type': 'application/json',
						// Stored lifetime covers fresh + stale; the wire
						// header above is what clients see.
						'cache-control': `public, max-age=0, s-maxage=${options.freshSeconds + STALE_WINDOW_SECONDS}`,
						[CACHED_AT_HEADER]: new Date().toISOString(),
					},
				})
			)
		} catch {
			// Cache write failure must not fail the read.
		}
	}

	if (!wantsLive) {
		let hit: Response | undefined
		try {
			hit = await cache.match(key)
		} catch {
			// Fall through to produce.
		}
		if (hit) {
			const storedAt = Date.parse(hit.headers.get(CACHED_AT_HEADER) ?? '')
			const ageMs = Number.isFinite(storedAt) ? Date.now() - storedAt : Number.POSITIVE_INFINITY
			if (ageMs > options.freshSeconds * 1000 && !refreshInFlight.has(key.url)) {
				const task = (async () => {
					const fresh = await produce()
					await store(JSON.stringify(fresh))
				})()
					.then(() => undefined)
					.catch(() => undefined)
					.finally(() => refreshInFlight.delete(key.url))
				refreshInFlight.set(key.url, task)
				try {
					c.executionCtx.waitUntil(task)
				} catch {
					// No executionCtx: the refresh still runs detached.
				}
			}
			if (options.transform) {
				try {
					const parsed: unknown = await hit.clone().json()
					const body = JSON.stringify(await options.transform(parsed))
					return new Response(body, {
						headers: { 'content-type': 'application/json', 'Cache-Control': wireCc },
					})
				} catch {
					// Unparseable cached body: fall through to the raw hit.
				}
			}
			const served = new Response(hit.body, hit)
			served.headers.delete(CACHED_AT_HEADER)
			served.headers.set('cache-control', wireCc)
			return served
		}
	}

	const produced = await produce()
	const body = JSON.stringify(produced)
	try {
		c.executionCtx.waitUntil(store(body))
	} catch {
		void store(body)
	}
	const servedBody = options.transform
		? JSON.stringify(await options.transform(produced))
		: body
	return new Response(servedBody, {
		headers: { 'content-type': 'application/json', 'Cache-Control': wireCc },
	})
}
