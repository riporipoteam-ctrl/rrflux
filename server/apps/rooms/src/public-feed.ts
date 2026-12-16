import type { MiddlewareHandler } from 'hono'
import type { App } from './context'

export const ROOM_CARD_FIELDS = [
	'RoomId',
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

/** Exact allowlist: never put owned/favorite/history/detail or write responses in here. */
export const publicFeed: MiddlewareHandler<App> = async (c, next) => {
	const path = c.req.path
	if (
		c.req.method !== 'GET' ||
		!['/rooms/hot', '/rooms/base', '/rooms/search', '/rooms/autocomplete_search'].includes(path)
	) {
		return next()
	}
	const autocomplete = path === '/rooms/autocomplete_search'
	const defaultTake = autocomplete ? 10 : path === '/rooms/search' ? 30 : 100
	const integer = (name: string, fallback: number, max: number) => {
		const value = Number.parseInt(c.req.query(name) ?? '', 10)
		return Number.isNaN(value) || value < (name === 'skip' ? 0 : 1)
			? fallback
			: Math.min(value, max)
	}
	const url = new URL(c.req.url)
	url.search = ''
	url.searchParams.set('feedVersion', '1')
	url.searchParams.set('take', String(integer('take', defaultTake, autocomplete ? 50 : 100)))
	if (!autocomplete)
		url.searchParams.set('skip', String(integer('skip', 0, Number.MAX_SAFE_INTEGER)))
	if (path === '/rooms/hot') url.searchParams.set('tag', c.req.query('tag') ?? '')
	if (path === '/rooms/search' || autocomplete)
		url.searchParams.set('query', c.req.query('query') ?? '')
	const compact = !autocomplete && c.req.query('view') === 'web'
	if (compact) url.searchParams.set('view', 'web')
	const key = new Request(url.toString())
	// These routes currently ignore identity. Still bypass authenticated/cookie requests
	// defensively so a future personalized handler cannot leak into the shared cache.
	const shared = !c.req.header('authorization') && !c.req.header('cookie')
	const cache = shared ? (caches as unknown as { default?: Cache }).default : undefined
	const conditional = (res: Response) => {
		const etag = res.headers.get('etag')
		const matched = c.req
			.header('if-none-match')
			?.split(',')
			.some((part) => part.trim() === '*' || part.trim().replace(/^W\//, '') === etag)
		return matched && etag ? new Response(null, { status: 304, headers: res.headers }) : res
	}
	try {
		const hit = await cache?.match(key)
		if (hit) {
			const headers = new Headers(hit.headers)
			headers.set('x-feed-cache', 'HIT')
			c.res = conditional(new Response(hit.body, { headers }))
			return
		}
	} catch {
		/* Cache failure must not break discovery. */
	}
	await next()
	if (c.res.status !== 200 || c.res.headers.has('set-cookie')) return
	let body = await c.res.clone().text()
	if (compact) {
		const data = JSON.parse(body)
		body = JSON.stringify(
			Array.isArray(data)
				? data.map(compactRoom)
				: { Results: data.Results.map(compactRoom), TotalResults: data.TotalResults }
		)
	}
	const headers = new Headers(c.res.headers)
	headers.delete('content-length')
	// No SWR: writes become visible within 30 seconds, including privacy changes.
	headers.set('cache-control', shared ? 'public, max-age=0, s-maxage=30' : 'private, no-cache')
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
	headers.set(
		'etag',
		`"${Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')}"`
	)
	headers.set('x-feed-cache', shared ? 'MISS' : 'BYPASS')
	const response = new Response(body, { headers })
	if (cache) {
		try {
			c.executionCtx.waitUntil(cache.put(key, response.clone()).catch(() => {}))
		} catch {
			/* Direct app.request tests have no execution context. */
		}
	}
	c.res = conditional(response)
}
