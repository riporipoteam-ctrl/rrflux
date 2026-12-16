import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import rooms from '../static/ImportRooms.json'
import { compactRoom, publicFeed } from './public-feed'

import type { App } from './context'

describe('public discovery cache', () => {
	it('normalizes query keys, handles ETags, separates projections, and bypasses identity and writes', async () => {
		let calls = 0
		const app = new Hono<App>().use('*', publicFeed).all('*', (c) => {
			calls++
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
		const first = await request('/rooms/hot?view=web&take=9999')
		expect(first.headers.get('x-feed-cache')).toBe('MISS')
		expect(((await first.json()) as any).Results[0].SubRooms).toBeUndefined()
		const second = await request('/rooms/hot?take=100&view=web&searchSessionId=ignored')
		expect(second.headers.get('x-feed-cache')).toBe('HIT')
		expect(calls).toBe(1)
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
		expect(calls).toBe(7)
	})
	it('cuts seeded room JSON by at least 40% without mutating game DTOs', () => {
		const before = JSON.stringify(rooms)
		expect(JSON.stringify(rooms.map(compactRoom)).length).toBeLessThan(before.length * 0.6)
		expect(JSON.stringify(rooms)).toBe(before)
	})
})
