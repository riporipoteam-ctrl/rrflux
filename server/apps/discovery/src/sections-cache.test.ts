import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import { createSectionsCache } from './sections-cache'

describe('sections bulk cache', () => {
	it('normalizes id order/duplicates and bypasses identity and junk', async () => {
		let calls = 0
		const app = new Hono().use('*', createSectionsCache()).all('*', (c) => {
			calls++
			c.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
			return c.json([{ id: 'Rooms_MostPopular' }])
		})
		const request = async (path: string, init?: RequestInit) => {
			const ctx = createExecutionContext()
			const res = await app.fetch(new Request(`https://disc-test.example${path}`, init), {}, ctx)
			await waitOnExecutionContext(ctx)
			return res
		}
		const first = await request('/sections/bulk?id=B&id=A&id=A')
		expect(first.headers.get('x-sections-cache')).toBe('MISS')
		const second = await request('/sections/bulk?id=A&id=B')
		expect(second.headers.get('x-sections-cache')).toBe('HIT')
		expect(calls).toBe(1)
		// Signed-in game requests carry Authorization on every call; the bulk
		// answer is identity-independent so they share the same cached entry.
		const authed = await request('/sections/bulk?id=A&id=B', {
			headers: { Authorization: 'Bearer test' },
		})
		expect(authed.headers.get('x-sections-cache')).toBe('HIT')
		expect(calls).toBe(1)
		for (const [path, init] of [
			['/sections/bulk', undefined],
			['/sections/bulk?id=../etc', undefined],
			['/sections/bulk?id=A', { headers: { Cookie: 'session=test' } }],
			['/sections/pagesource/WatchHome', undefined],
		] as const) {
			const res = await request(path, init)
			expect(res.headers.get('x-sections-cache')).toBeNull()
		}
	})
})
