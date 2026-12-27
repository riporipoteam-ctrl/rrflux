import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import rooms from '../static/ImportRooms.json'
import { compactRoom, createPublicFeed, publicFeed } from './public-feed'

import type { App } from './context'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function harness(middleware = publicFeed, delayMs = 0) {
	let calls = 0
	const app = new Hono<App>().use('*', middleware).all('*', async (c) => {
		calls++
		if (delayMs) await sleep(delayMs)
		// Mirror the real handlers: c.header() before the query/response.
		c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
		if (c.req.path.startsWith('/rooms/carousel/unknown')) return c.notFound()
		return c.json({ Results: [rooms[0]], TotalResults: 1 })
	})
	const request = async (path: string, init?: RequestInit) => {
		const ctx = createExecutionContext()
		const res = await app.fetch(
			new Request(`https://feed-test.example${path}`, init),
			{} as App['Bindings'],
			ctx
		)
		await waitOnExecutionContext(ctx)
		return res
	}
	return { request, calls: () => calls }
}

describe('public discovery cache', () => {
	it('normalizes query keys, handles ETags, separates projections, and bypasses identity and writes', async () => {
		const { request, calls } = harness()
		const first = await request('/rooms/hot?view=web&take=9999')
		expect(first.headers.get('x-feed-cache')).toBe('MISS')
		// Handler's prepared Cache-Control must not override feed policy.
		expect(first.headers.get('cache-control')).toContain('s-maxage=15')
		expect(((await first.json()) as any).Results[0].SubRooms).toBeUndefined()
		const second = await request('/rooms/hot?take=100&view=web&searchSessionId=ignored')
		expect(second.headers.get('x-feed-cache')).toBe('HIT')
		expect(calls()).toBe(1)
		const conditional = await request('/rooms/hot?view=web', {
			headers: { 'If-None-Match': `W/${first.headers.get('etag')}` },
		})
		expect(conditional.status).toBe(304)
		expect(await conditional.text()).toBe('')
		const full = await request('/rooms/hot')
		expect(((await full.json()) as any).Results[0].SubRooms).toEqual(rooms[0].SubRooms)
		for (const headers of [{ Authorization: 'Bearer test' }, { Cookie: 'session=test' }] as Record<
			string,
			string
		>[]) {
			const bypass = await request('/rooms/hot?view=web', { headers })
			expect(bypass.headers.get('x-feed-cache')).toBe('BYPASS')
			expect(bypass.headers.get('cache-control')).toBe('private, no-cache')
		}
		const written = await request('/rooms/hot', { method: 'POST' })
		expect(written.headers.get('x-feed-cache')).toBeNull()
		await request('/rooms/search?query=a')
		await request('/rooms/search?query=b')
		expect(calls()).toBe(7)
	})

	it('shares one entry across identical carousels and caches the other public feeds', async () => {
		const { request, calls } = harness()
		for (const path of [
			'/rooms/carousel/foryou',
			'/rooms/carousel/staffpicks',
			'/rooms/carousel/inkshowcase',
			'/rooms/hot',
		]) {
			await request(path)
		}
		expect(calls()).toBe(1)
		// rro/new carousels are the tagged hot feed.
		await request('/rooms/carousel/rro')
		const tagged = await request('/rooms/hot?tag=rro')
		expect(tagged.headers.get('x-feed-cache')).toBe('HIT')
		expect(calls()).toBe(2)
		for (const path of [
			'/rooms/carousel/rising',
			'/rooms/carousel/recentlyupdated',
			'/rooms/carousel/battle_algoendpoint',
			'/rooms/recommendations?splitTestId=x&splitTestValue=y',
			'/rooms/123/similar',
			'/rooms/ownedby/456',
		]) {
			const miss = await request(path)
			expect(miss.headers.get('x-feed-cache')).toBe('MISS')
			const hit = await request(path)
			expect(hit.headers.get('x-feed-cache')).toBe('HIT')
		}
		// splitTest params do not fragment recommendations.
		const rec = await request('/rooms/recommendations')
		expect(rec.headers.get('x-feed-cache')).toBe('HIT')
		// Unknown slug and non-allowlisted routes are never cached.
		const unknown = await request('/rooms/carousel/unknownslug')
		expect(unknown.status).toBe(404)
		expect(unknown.headers.get('x-feed-cache')).toBeNull()
		for (const path of ['/featuredrooms/current', '/rooms/favoritedby/me', '/rooms?id=1']) {
			const res = await request(path)
			expect(res.headers.get('x-feed-cache')).toBeNull()
		}
		// Pollution guards bypass instead of storing.
		const deep = await request('/rooms/hot?skip=999999')
		expect(deep.headers.get('x-feed-cache')).toBe('BYPASS')
	})

	it('coalesces a cold burst onto one leader and serves stale while refreshing', async () => {
		const feed = createPublicFeed({ freshMs: 60, staleMs: 5_000 })
		const { request, calls } = harness(feed, 40)
		const burst = await Promise.all(
			Array.from({ length: 10 }, () => request('/rooms/carousel/foryou'))
		)
		expect(calls()).toBe(1)
		expect(burst.filter((r) => r.headers.get('x-feed-cache') === 'MISS')).toHaveLength(1)
		await sleep(80) // past fresh, inside stale window
		const refresh = await Promise.all(
			Array.from({ length: 5 }, () => request('/rooms/carousel/staffpicks'))
		)
		expect(calls()).toBe(2)
		expect(refresh.filter((r) => r.headers.get('x-feed-cache') === 'MISS')).toHaveLength(1)
		expect(
			refresh.filter((r) => r.headers.get('x-feed-cache') === 'STALE').length
		).toBeGreaterThan(0)
	})

	it('cuts seeded room JSON by at least 40% without mutating game DTOs', () => {
		const before = JSON.stringify(rooms)
		expect(JSON.stringify(rooms.map(compactRoom)).length).toBeLessThan(before.length * 0.6)
		expect(JSON.stringify(rooms)).toBe(before)
	})
})
