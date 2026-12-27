import type { MiddlewareHandler } from 'hono'
import type { App } from './context'

export const ROOM_CARD_FIELDS = [
	'RoomId',
	// The website's Public Rooms grid labels every card with its creator;
	// without the id it cannot tell one player's room from another's (or
	// from a seeded template), which read as "other players' rooms are
	// missing" even though they were in the feed.
	'CreatorAccountId',
	'Name',
	'Description',
	'ImageName',
	'MaxPlayers',
	'IsRRO',
	'Tags',
	'Stats',
] as const

export function compactRoom(room: Record<string, unknown>) {
	return Object.fromEntries(
		ROOM_CARD_FIELDS.filter((key) => key in room).map((key) => [key, room[key]])
	)
}

/**
 * Shared-cache policy for the public room feeds.
 *
 * Fresh for 60s, then stale-while-revalidate to 180s. The wire header also
 * grants the client max-age=30 so repeat feed opens inside 30s skip the
 * Worker entirely (Workers free-quota: a 304/revalidation still counts);
 * worst-case client-visible staleness grows by that 30s only. The first
 * request after the fresh window becomes the single "leader" that re-runs
 * the handler synchronously, concurrent requests in the same isolate are
 * served the stale body instead of stampeding D1, and requests with no
 * stale body coalesce onto the leader's result. Worst-case feed staleness
 * is therefore 180s server-side (+30s client max-age),
 * so privacy changes / new rooms / occupancy are never hidden longer than
 * they already were. Detail/join reads (`/rooms`, `/rooms/bulk`) are not
 * cached at all and stay live.
 *
 * Background refresh through Hono's `next()` is deliberately NOT used:
 * handlers call `c.header()` before querying, and that mutates `c.res`,
 * which corrupts a stale response already being streamed (verified
 * against hono 4.13.5). Leader-refresh + stale-for-concurrent is the safe
 * equivalent.
 */
export interface PublicFeedOptions {
	/** Milliseconds a stored body is served as HIT. Default 15_000. */
	freshMs?: number
	/** Milliseconds after which a stored body is never served. Default 30_000. */
	staleMs?: number
	/**
	 * Let requests carrying an Authorization header READ the shared cache.
	 * Default false: identity-bearing requests bypass entirely (the policy
	 * shipped in the perf batch). Every allowlisted handler below is
	 * identity-independent (none reads account/roles/version — audited in
	 * rooms.app.ts), so flipping this is safe for these routes, but it is
	 * a product/security decision, not a default. Cookie requests always
	 * bypass: cookies are ambient credentials.
	 */
	allowAuthedSharedRead?: boolean
	/**
	 * Let an Authorization-bearing leader POPULATE the shared cache.
	 * Default false. Only meaningful with allowAuthedSharedRead; without
	 * it, an all-authenticated client population never warms the cache.
	 * Same identity-independence argument as above.
	 */
	allowAuthedPopulate?: boolean
}

const DEFAULT_FRESH_MS = 60_000
const DEFAULT_STALE_MS = 180_000
const MAX_MEMO_ENTRIES = 128
const MAX_MEMO_BYTES = 8 * 1024 * 1024
/** skip beyond this is a cache-pollution vector, not a real page. Bypass. */
const MAX_CACHED_SKIP = 1_000
const MAX_QUERY_LENGTH = 128
const MAX_TAG_LENGTH = 64

/**
 * Carousel slugs whose handler is literally `getHotRooms(tag)` — they share
 * the canonical `/rooms/hot` cache entry instead of each re-ranking the
 * same rooms. Verified live 2026-12-16: foryou/staffpicks/inkshowcase/hot
 * return byte-identical 106,697B bodies. Keep in sync with the slug switch
 * in rooms.app.ts (`/rooms/carousel/:slug`).
 */
const CAROUSEL_HOT_TAGS: Record<string, string> = {
	foryou: '',
	hot: '',
	staffpicks: '',
	inkshowcase: '',
	earnroomcurrency_algo: '',
	rro: 'rro',
	new: 'new',
}
/** Carousel slugs with their own ranking; cached under their own path. */
const CAROUSEL_OWN_SLUGS = new Set([
	'rising',
	'recentlyupdated',
	'battle_algoendpoint',
	'casual_algoendpoint',
	'explore_algoendpoint',
	'hangout_algoendpoint',
	'horror_algoendpoint',
	'quests_algoendpoint',
	'roleplay_algoendpoint',
])

interface FeedRoute {
	/** Canonical cache-key pathname (dedupe target). */
	keyPath: string
	defaultTake: number
	maxTake: number
	autocomplete: boolean
	/** Extra normalized key params (tag/query), already length-checked. */
	params: Record<string, string>
	/** True when the request must bypass for size/pollution reasons. */
	bypass: boolean
}

/**
 * Exact allowlist of identity-independent public GET feeds. Never add
 * owned/favorite/visited/history/detail/featured (auth+build gated) or
 * any write route here. Returns null for anything not allowlisted.
 */
function feedRoute(
	path: string,
	query: (name: string) => string | undefined
): FeedRoute | null {
	const base = { defaultTake: 100, maxTake: 100, autocomplete: false, params: {}, bypass: false }
	if (path === '/rooms/hot') {
		const tag = query('tag') ?? ''
		return { ...base, keyPath: path, params: { tag }, bypass: tag.length > MAX_TAG_LENGTH }
	}
	if (path === '/rooms/base' || path === '/rooms/recommendations') {
		// recommendations' splitTestId/splitTestValue are accepted and
		// ignored by the handler, so they must not fragment the key. If
		// A/B bucketing ever becomes real, key on them here first.
		return { ...base, keyPath: path }
	}
	if (path === '/rooms/search') {
		const q = query('query') ?? ''
		return {
			...base,
			keyPath: path,
			defaultTake: 30,
			params: { query: q },
			bypass: q.length > MAX_QUERY_LENGTH,
		}
	}
	if (path === '/rooms/autocomplete_search') {
		const q = query('query') ?? ''
		return {
			...base,
			keyPath: path,
			defaultTake: 10,
			maxTake: 20,
			autocomplete: true,
			params: { query: q },
			bypass: q.length > MAX_QUERY_LENGTH,
		}
	}
	const carousel = /^\/rooms\/carousel\/([a-z0-9_]+)$/.exec(path)
	if (carousel) {
		const slug = carousel[1]
		if (slug in CAROUSEL_HOT_TAGS) {
			return { ...base, keyPath: '/rooms/hot', params: { tag: CAROUSEL_HOT_TAGS[slug] } }
		}
		if (CAROUSEL_OWN_SLUGS.has(slug)) return { ...base, keyPath: path }
		return null // unknown slug: handler 404s; never cache it
	}
	if (/^\/rooms\/[0-9]+\/similar$/.test(path)) return { ...base, keyPath: path }
	if (/^\/rooms\/ownedby\/[0-9]+$/.test(path)) return { ...base, keyPath: path }
	return null
}

interface MemoEntry {
	body: string
	headers: Record<string, string>
	storedAt: number
}

export function createPublicFeed(options: PublicFeedOptions = {}): MiddlewareHandler<App> {
	const freshMs = options.freshMs ?? DEFAULT_FRESH_MS
	const staleMs = Math.max(options.staleMs ?? DEFAULT_STALE_MS, freshMs)
	const allowAuthedSharedRead = options.allowAuthedSharedRead ?? false
	const allowAuthedPopulate = options.allowAuthedPopulate ?? false

	// In-isolate memo: fallback when caches.default is unavailable (tests,
	// local dev) and a burst absorber in front of the per-colo Cache API.
	// Bounded by entries and bytes; oldest evicted first.
	const memo = new Map<string, MemoEntry>()
	let memoBytes = 0
	const memoSet = (key: string, entry: MemoEntry) => {
		const old = memo.get(key)
		if (old) memoBytes -= old.body.length
		memo.delete(key)
		memo.set(key, entry)
		memoBytes += entry.body.length
		while (memo.size > MAX_MEMO_ENTRIES || memoBytes > MAX_MEMO_BYTES) {
			const oldest = memo.keys().next().value as string
			memoBytes -= memo.get(oldest)?.body.length ?? 0
			memo.delete(oldest)
		}
	}
	// Singleflight: one leader per key per isolate re-runs the handler;
	// concurrent requests serve stale or coalesce onto its result.
	const inflight = new Map<string, Promise<MemoEntry | null>>()

	return async (c, next) => {
		if (c.req.method !== 'GET') return next()
		const route = feedRoute(c.req.path, (name) => c.req.query(name))
		if (!route) return next()

		const hasAuth = Boolean(c.req.header('authorization'))
		const hasCookie = Boolean(c.req.header('cookie'))
		const canReadShared = !hasCookie && (!hasAuth || allowAuthedSharedRead)
		const canStoreShared = !hasCookie && (!hasAuth || allowAuthedPopulate)

		const integer = (name: string, fallback: number, max: number) => {
			const value = Number.parseInt(c.req.query(name) ?? '', 10)
			return Number.isNaN(value) || value < (name === 'skip' ? 0 : 1)
				? fallback
				: Math.min(value, max)
		}
		const take = integer('take', route.defaultTake, route.maxTake)
		const skip = route.autocomplete ? 0 : integer('skip', 0, Number.MAX_SAFE_INTEGER)
		const compact = !route.autocomplete && c.req.query('view') === 'web'
		const noCache = (c.req.header('cache-control') ?? '').includes('no-cache')
		const bypass = route.bypass || skip > MAX_CACHED_SKIP || noCache

		const url = new URL(c.req.url)
		url.pathname = route.keyPath
		url.search = ''
		url.searchParams.set('feedVersion', '3')
		url.searchParams.set('take', String(take))
		if (!route.autocomplete) url.searchParams.set('skip', String(skip))
		for (const [name, value] of Object.entries(route.params)) url.searchParams.set(name, value)
		if (compact) url.searchParams.set('view', 'web')
		const key = url.toString()
		const cacheKey = new Request(key)
		const cache =
			canReadShared || canStoreShared
				? (caches as unknown as { default?: Cache }).default
				: undefined

		const conditional = (res: Response) => {
			const etag = res.headers.get('etag')
			const matched = c.req
				.header('if-none-match')
				?.split(',')
				.some((part) => part.trim() === '*' || part.trim().replace(/^W\//, '') === etag)
			return matched && etag ? new Response(null, { status: 304, headers: res.headers }) : res
		}
		const serve = (entry: MemoEntry, state: 'HIT' | 'STALE') => {
			const headers = new Headers(entry.headers)
			headers.set('x-feed-cache', state)
			headers.set('age', String(Math.max(0, Math.floor((Date.now() - entry.storedAt) / 1000))))
			c.res = conditional(new Response(entry.body, { headers }))
		}

		let stale: MemoEntry | null = null
		if (canReadShared && !bypass) {
			const hit = memo.get(key)
			if (hit) {
				const age = Date.now() - hit.storedAt
				if (age <= freshMs) return serve(hit, 'HIT')
				if (age <= staleMs) stale = hit
				else {
					memoBytes -= hit.body.length
					memo.delete(key)
				}
			}
			if (!stale && cache) {
				try {
					const cached = await cache.match(cacheKey)
					if (cached) {
						const storedAt = Number(cached.headers.get('x-feed-stored-at') ?? 0)
						const body = await cached.text()
						const headers: Record<string, string> = {}
						cached.headers.forEach((value, name) => {
							if (name !== 'x-feed-stored-at' && name !== 'x-feed-cache') headers[name] = value
						})
						const entry: MemoEntry = { body, headers, storedAt }
						const age = Date.now() - storedAt
						if (storedAt > 0 && age <= staleMs) {
							memoSet(key, entry)
							if (age <= freshMs) return serve(entry, 'HIT')
							stale = entry
						}
					}
				} catch {
					/* Cache failure must not break discovery. */
				}
			}
			const leader = inflight.get(key)
			if (leader) {
				if (stale) return serve(stale, 'STALE')
				const entry = await leader.catch(() => null)
				if (entry) return serve(entry, 'HIT')
				// Leader failed/non-200: fall through and run our own handler.
			}
		}

		// Leader (or bypass) path. Registration is re-checked here, after
		// the cache-match await above: in a cold burst every request passes
		// the earlier inflight check before any leader registers, so
		// without this loop they would all run the handler.
		let resolveLeader: (entry: MemoEntry | null) => void = () => {}
		let isLeader = false
		if (canStoreShared && !bypass) {
			for (;;) {
				const existing = inflight.get(key)
				if (!existing) {
					isLeader = true
					inflight.set(
						key,
						new Promise<MemoEntry | null>((resolve) => {
							resolveLeader = resolve
						})
					)
					break
				}
				if (stale) return serve(stale, 'STALE')
				const entry = await existing.catch(() => null)
				if (entry) return serve(entry, 'HIT')
				// Leader failed/non-200: loop to become the next leader.
			}
		}
		try {
			await next()
		} catch (error) {
			if (isLeader) {
				inflight.delete(key)
				resolveLeader(null)
			}
			throw error
		}
		if (c.res.status !== 200 || c.res.headers.has('set-cookie')) {
			if (isLeader) {
				inflight.delete(key)
				resolveLeader(null)
			}
			return
		}
		let body = await c.res.clone().text()
		if (compact) {
			try {
				const data = JSON.parse(body)
				body = JSON.stringify(
					Array.isArray(data)
						? data.map(compactRoom)
						: { Results: data.Results.map(compactRoom), TotalResults: data.TotalResults }
				)
			} catch {
				/* Unexpected shape: serve the full body rather than fail. */
			}
		}
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
		const etag = `"${Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')}"`
		const storedAt = Date.now()
		const clientCacheControl =
			canReadShared && !bypass
				? `public, max-age=30, s-maxage=${Math.round(freshMs / 1000)}, stale-while-revalidate=${Math.round((staleMs - freshMs) / 1000)}`
				: 'private, no-cache'
		const headers = new Headers(c.res.headers)
		headers.delete('content-length')
		headers.set('cache-control', clientCacheControl)
		headers.set('etag', etag)
		headers.set('x-feed-cache', canReadShared && !bypass ? 'MISS' : 'BYPASS')
		// Handlers set Cache-Control via c.header(), which Hono keeps as
		// prepared headers and re-applies over a replaced c.res — that is
		// why live MISS/BYPASS responses carried the handler's public
		// header instead of this policy. Set them through c.header() too.
		c.header('Cache-Control', clientCacheControl)
		c.header('ETag', etag)
		c.header('X-Feed-Cache', headers.get('x-feed-cache') as string)

		const entry: MemoEntry = {
			body,
			headers: Object.fromEntries(headers.entries()),
			storedAt,
		}
		if (isLeader) {
			memoSet(key, entry)
			if (cache) {
				// Stored copy lives for the full stale window; age is judged
				// from x-feed-stored-at, not from Cache API expiry.
				const storedHeaders = new Headers(headers)
				storedHeaders.set(
					'cache-control',
					`public, max-age=0, s-maxage=${Math.ceil(staleMs / 1000)}`
				)
				storedHeaders.set('x-feed-stored-at', String(storedAt))
				try {
					c.executionCtx.waitUntil(
						cache
							.put(cacheKey, new Response(body, { headers: storedHeaders }))
							.catch(() => {})
					)
				} catch {
					/* Direct app.request tests have no execution context. */
				}
			}
			inflight.delete(key)
			resolveLeader(entry)
		}
		c.res = conditional(new Response(body, { headers }))
	}
}

export const publicFeed: MiddlewareHandler<App> = createPublicFeed({
	// Watch/Play feeds are identity-independent, but the game client always
	// sends an Authorization header. Treating that as a cache bypass made every
	// player query D1 for the same public lists on every open. Let authed
	// requests share the same in-isolate + edge cache as anonymous ones.
	allowAuthedSharedRead: true,
	allowAuthedPopulate: true,
})
