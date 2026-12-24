import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import { isPublicCacheable, refreshAfterMs, withPublicEdgeCache } from '@repo/hono-helpers'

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
