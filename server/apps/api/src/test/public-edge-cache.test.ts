import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import {
	isPublicCacheable,
	refreshAfterMs,
	serveCachedBulkJson,
	storeTtlSeconds,
	withPublicEdgeCache,
} from '@repo/hono-helpers'

/**
 * The shared public edge cache (withPublicEdgeCache): one entry per URL for
 * every caller, only for responses that declare `public`, refreshed in the
 * background at the declared lifetime instead of rebuilt per open.
 */
describe('public edge cache policy', () => {
	it('stores only public, never private or no-store', () => {
		expect(isPublicCacheable('public, max-age=120, stale-while-revalidate=600')).toBe(true)
		expect(isPublicCacheable('private, no-store, max-age=0')).toBe(false)
		expect(isPublicCacheable('private, max-age=300')).toBe(false)
		expect(isPublicCacheable('')).toBe(false)
	})

	it('stores past the refresh point so eviction cannot beat SWR (v88)', () => {
		// Accounts profile: refresh at 15s, declared SWR 30s. Storing the
		// wire lifetime (s-maxage=15) evicted the entry before any hit
		// could trigger the background refresh.
		expect(storeTtlSeconds('public, max-age=5, s-maxage=15, stale-while-revalidate=30')).toBe(45)
		// Rooms feed: refresh at 60s, SWR 600s.
		expect(storeTtlSeconds('public, max-age=120, stale-while-revalidate=600')).toBe(720)
		// No declared SWR: default stale window applies.
		expect(storeTtlSeconds('public, max-age=30')).toBe(630)
		// Hour-scale config is capped at an hour stored.
		expect(storeTtlSeconds('public, max-age=3600, stale-while-revalidate=86400')).toBe(3600)
	})

	it('refreshes at the declared lifetime, capped for minute/hour feeds', () => {
		expect(refreshAfterMs('public, max-age=5, s-maxage=15')).toBe(15_000)
		expect(refreshAfterMs('public, max-age=30')).toBe(30_000)
		// Rooms/search feeds: at most one background rebuild a minute per colo,
		// not one per open (the old flat 2s authed refresh).
		expect(refreshAfterMs('public, max-age=120, stale-while-revalidate=600')).toBe(60_000)
		expect(refreshAfterMs('public, max-age=3600, stale-while-revalidate=86400')).toBe(900_000)
	})
})

describe('public edge cache middleware', () => {
	function harness() {
		let calls = 0
		const app = new Hono<{ Bindings: { ENVIRONMENT: string } }>()
		app.use(
			'*',
			withPublicEdgeCache({
				fetchSelf: (request, env, ctx) => app.fetch(request, env as never, ctx as never),
			})
		)
		app.get('/feed', (c) => {
			calls++
			c.header('Cache-Control', 'public, max-age=120, stale-while-revalidate=600')
			return c.json({ calls })
		})
		app.get('/etag-feed', (c) => {
			calls++
			c.header('Cache-Control', 'public, max-age=120, stale-while-revalidate=600')
			c.header('ETag', '"catalog-v1"')
			return c.json({ calls })
		})
		app.get('/mine', (c) => {
			calls++
			c.header('Cache-Control', 'private, no-store, max-age=0')
			return c.json({ calls })
		})
		const request = async (path: string, init?: RequestInit) => {
			const ctx = createExecutionContext()
			const res = await app.fetch(
				new Request(`https://edge-cache-test.example${path}`, init),
				{ ENVIRONMENT: 'production' },
				ctx
			)
			await waitOnExecutionContext(ctx)
			return res
		}
		return { request, calls: () => calls }
	}

	it('shares one entry across callers, Authorization included', async () => {
		const { request, calls } = harness()
		const first = await request('/feed?case=shared', {
			headers: { Authorization: 'Bearer player-one' },
		})
		expect(await first.json()).toEqual({ calls: 1 })
		// A different player (and a different token) reads the same entry:
		// the handler does not run again.
		const second = await request('/feed?case=shared', {
			headers: { Authorization: 'Bearer player-two' },
		})
		expect(await second.json()).toEqual({ calls: 1 })
		expect(calls()).toBe(1)
		// The store-time stamp is bookkeeping, never served.
		expect(second.headers.get('x-fluxrec-cached-at')).toBeNull()
	})

	it('never stores private/no-store responses or cookie requests', async () => {
		const { request, calls } = harness()
		await request('/mine?case=private')
		await request('/mine?case=private')
		expect(calls()).toBe(2)
		await request('/feed?case=cookie', { headers: { Cookie: 'session=abc' } })
		await request('/feed?case=cookie', { headers: { Cookie: 'session=abc' } })
		expect(calls()).toBe(4)
	})

	it('serves the handler Cache-Control on a hit, not the stored lifetime', async () => {
		const { request } = harness()
		await request('/feed?case=wire-cc')
		const hit = await request('/feed?case=wire-cc')
		expect(hit.headers.get('cache-control')).toBe('public, max-age=120, stale-while-revalidate=600')
		expect(hit.headers.get('x-fluxrec-cc')).toBeNull()
	})

	it('coalesces concurrent cold misses into one handler run', async () => {
		const { request, calls } = harness()
		const [a, b] = await Promise.all([
			request('/feed?case=coalesce'),
			request('/feed?case=coalesce'),
		])
		expect(await a.json()).toEqual({ calls: 1 })
		expect(await b.json()).toEqual({ calls: 1 })
		expect(calls()).toBe(1)
	})

	it('answers If-None-Match on a hit with 304 instead of the full body', async () => {
		const { request, calls } = harness()
		const first = await request('/etag-feed?case=conditional')
		expect(first.headers.get('etag')).toBe('"catalog-v1"')
		await first.json()
		// Revalidation against the stored entry: 304, no body, handler not re-run.
		const conditional = await request('/etag-feed?case=conditional', {
			headers: { 'If-None-Match': '"catalog-v1"' },
		})
		expect(conditional.status).toBe(304)
		expect(conditional.headers.get('etag')).toBe('"catalog-v1"')
		expect(await conditional.text()).toBe('')
		expect(calls()).toBe(1)
		// A non-matching tag still gets the stored body.
		const stale = await request('/etag-feed?case=conditional', {
			headers: { 'If-None-Match': '"catalog-v0"' },
		})
		expect(stale.status).toBe(200)
		expect(await stale.json()).toEqual({ calls: 1 })
	})

	it('honours an explicit no-cache request and replaces the entry', async () => {
		const { request, calls } = harness()
		await request('/feed?case=live')
		const live = await request('/feed?case=live', {
			headers: { 'Cache-Control': 'no-cache' },
		})
		expect(await live.json()).toEqual({ calls: 2 })
		const after = await request('/feed?case=live')
		expect(await after.json()).toEqual({ calls: 2 })
		expect(calls()).toBe(2)
	})
})

describe('bulk lookup cache (serveCachedBulkJson)', () => {
	function bulkHarness() {
		let calls = 0
		const app = new Hono<{ Bindings: { ENVIRONMENT: string } }>()
		app.post('/bulk', async (c) => {
			const ids = (await c.req.text()).split(',').filter(Boolean)
			return serveCachedBulkJson(
				c,
				`test-bulk:${ids.join(',')}`,
				{ freshSeconds: 30 },
				async () => {
					calls++
					return ids.map((id) => ({ id, calls }))
				}
			)
		})
		const request = async (body: string, init?: RequestInit) => {
			const ctx = createExecutionContext()
			const res = await app.fetch(
				new Request('https://bulk-cache-test.example/bulk', {
					method: 'POST',
					body,
					...init,
				}),
				{ ENVIRONMENT: 'production' },
				ctx
			)
			await waitOnExecutionContext(ctx)
			return res
		}
		return { request, calls: () => calls }
	}

	it('shares one entry for the same id list, rebuilds for a different one', async () => {
		const { request, calls } = bulkHarness()
		const first = await request('1,2,3')
		expect(await first.json()).toEqual([
			{ id: '1', calls: 1 },
			{ id: '2', calls: 1 },
			{ id: '3', calls: 1 },
		])
		expect(first.headers.get('cache-control')).toContain('public, max-age=30')
		const second = await request('1,2,3')
		expect(((await second.json()) as { id: string; calls: number }[])[0]).toEqual({ id: '1', calls: 1 })
		expect(calls()).toBe(1)
		await request('1,2')
		expect(calls()).toBe(2)
	})

	it('honours no-cache and never stores cookie requests', async () => {
		const { request, calls } = bulkHarness()
		await request('7,8')
		const live = await request('7,8', { headers: { 'Cache-Control': 'no-cache' } })
		expect(((await live.json()) as { id: string; calls: number }[])[0]).toEqual({ id: '7', calls: 2 })
		await request('9', { headers: { Cookie: 'session=abc' } })
		await request('9', { headers: { Cookie: 'session=abc' } })
		expect(calls()).toBe(4)
	})
})
