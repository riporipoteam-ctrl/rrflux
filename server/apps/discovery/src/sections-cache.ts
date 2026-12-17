import type { MiddlewareHandler } from 'hono'

/**
 * Edge + isolate cache for `GET /sections/bulk`.
 *
 * Page-source layouts already come back as CF-Cache HITs (static assets),
 * and bulk already memoizes the parsed catalogue per isolate — but the
 * filtered bulk response itself was recomputed and re-serialized on every
 * request, with no shared-cache entry. The catalogue is deploy-time
 * static and identical for every player, so the filtered body is safe to
 * share for the same 300s the handler already advertises.
 *
 * Key normalization: ids are deduplicated and sorted (the handler answers
 * in catalogue order, so request order/duplicates do not change the
 * body). Requests with no ids, too many ids, or ids outside the safe
 * filename alphabet bypass — they are either trivial (`[]`) or a
 * cache-pollution vector. Identity headers bypass defensively, matching
 * the rooms public-feed policy, even though layouts are not personalized.
 */
const FRESH_MS = 300_000
const MAX_IDS = 64
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/
const MAX_MEMO_ENTRIES = 64

interface MemoEntry {
	body: string
	storedAt: number
}

export function createSectionsCache(): MiddlewareHandler {
	const memo = new Map<string, MemoEntry>()
	const inflight = new Map<string, Promise<MemoEntry | null>>()

	return async (c, next) => {
		if (c.req.method !== 'GET' || c.req.path !== '/sections/bulk') return next()
		const ids = c.req.queries('id')
		if (
			!ids ||
			ids.length === 0 ||
			ids.length > MAX_IDS ||
			ids.some((id) => !SAFE_ID.test(id)) ||
			// The bulk sections answer is the static catalogue filtered by id: identical
			// for every player and never reads the caller's identity. The signed-in
			// game client still sends Authorization on every request, so treating
			// that header as a bypass kept every Watch/Store page off the shared
			// cache and re-read the catalogue on each page open. Let authed
			// requests share the same in-isolate/edge entry as anonymous ones
			// (cookies stay a bypass: ambient credentials).
			c.req.header('cookie')
		) {
			return next()
		}
		const normalized = [...new Set(ids)].sort()
		const url = new URL(c.req.url)
		url.search = ''
		url.searchParams.set('sectionsVersion', '1')
		for (const id of normalized) url.searchParams.append('id', id)
		const key = url.toString()
		const cacheKey = new Request(key)
		const cache = (caches as unknown as { default?: Cache }).default

		const serve = (entry: MemoEntry, state: 'HIT' | 'MISS') => {
			c.res = new Response(entry.body, {
				headers: {
					'content-type': 'application/json',
					'cache-control': 'public, max-age=300, stale-while-revalidate=3600',
					'x-sections-cache': state,
					age: String(Math.max(0, Math.floor((Date.now() - entry.storedAt) / 1000))),
				},
			})
		}

		const hit = memo.get(key)
		if (hit && Date.now() - hit.storedAt <= FRESH_MS) return serve(hit, 'HIT')
		if (cache) {
			try {
				const cached = await cache.match(cacheKey)
				if (cached) {
					const storedAt = Number(cached.headers.get('x-sections-stored-at') ?? 0)
					if (storedAt > 0 && Date.now() - storedAt <= FRESH_MS) {
						const entry = { body: await cached.text(), storedAt }
						memo.set(key, entry)
						return serve(entry, 'HIT')
					}
				}
			} catch {
				/* Cache failure must not break discovery. */
			}
		}
		const existing = inflight.get(key)
		if (existing) {
			const entry = await existing.catch(() => null)
			if (entry) return serve(entry, 'HIT')
		}

		let resolveLeader: (entry: MemoEntry | null) => void = () => {}
		inflight.set(
			key,
			new Promise<MemoEntry | null>((resolve) => {
				resolveLeader = resolve
			})
		)
		try {
			await next()
		} catch (error) {
			inflight.delete(key)
			resolveLeader(null)
			throw error
		}
		if (c.res.status !== 200 || c.res.headers.has('set-cookie')) {
			inflight.delete(key)
			resolveLeader(null)
			return
		}
		const body = await c.res.clone().text()
		const entry: MemoEntry = { body, storedAt: Date.now() }
		memo.set(key, entry)
		while (memo.size > MAX_MEMO_ENTRIES) {
			memo.delete(memo.keys().next().value as string)
		}
		if (cache) {
			try {
				c.executionCtx.waitUntil(
					cache
						.put(
							cacheKey,
							new Response(body, {
								headers: {
									'content-type': 'application/json',
									'cache-control': `public, max-age=0, s-maxage=${FRESH_MS / 1000}`,
									'x-sections-stored-at': String(entry.storedAt),
								},
							})
						)
						.catch(() => {})
				)
			} catch {
				/* Direct app.request tests have no execution context. */
			}
		}
		inflight.delete(key)
		resolveLeader(entry)
		c.header('X-Sections-Cache', 'MISS')
	}
}

export const sectionsCache: MiddlewareHandler = createSectionsCache()
