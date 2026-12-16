import { describe, expect, test } from 'vitest'
import app from '../api.app'
import { clientAnnouncementId } from '../announcements-db'

/**
 * The app's global middleware reads `c.env.NAME` (workers-tagged-logger), so a
 * bare `app.request()` without env bindings 500s on EVERY route — a test-harness
 * artifact, not an endpoint bug. Pass a minimal env so this test exercises the
 * actual announcement handler.
 */
const TEST_ENV = { NAME: 'api', ENVIRONMENT: 'vitest' } as never

describe('announcement endpoint smoke test', () => {
	test('GET /api/announcement/v1/get returns 200 with announcements', async () => {
		const res = await app.request('/api/announcement/v1/get', {}, TEST_ENV)
		expect(res.status).toBe(200)
		const data = (await res.json()) as Array<{ ImageName?: string }>
		expect(Array.isArray(data)).toBe(true)
		expect(data.length).toBeGreaterThan(0)
		// Every banner must name a real image — a dangling ImageName makes the
		// client render the DefaultProfileImage.jpg fallback for the banner.
		for (const a of data) {
			expect(typeof a.ImageName).toBe('string')
			expect(a.ImageName!.length).toBeGreaterThan(0)
		}
	})

	test('GET /api/announcement/v1/get is never cached and ids fit int32', async () => {
		const res = await app.request('/api/announcement/v1/get', {}, TEST_ENV)
		expect(res.status).toBe(200)
		// Per-caller targeting + instant publish/delete: a public hour-long
		// cache (leaked from configRoutes) hid new announcements in-game.
		expect(res.headers.get('Cache-Control')).toContain('no-store')
		const data = (await res.json()) as Array<Record<string, unknown>>
		for (const a of data) {
			expect(Number.isInteger(a.AnnouncementId)).toBe(true)
			expect(a.AnnouncementId as number).toBeGreaterThan(0)
			expect(a.AnnouncementId as number).toBeLessThanOrEqual(2_147_483_647)
			for (const k of ['Title', 'Body', 'ImageName', 'LinkButtonLabel', 'LinkName', 'LinkUri'])
				expect(typeof a[k]).toBe('string')
		}
	})

	test('clientAnnouncementId maps oversized stored ids into int32 range', () => {
		expect(clientAnnouncementId(1)).toBe(1)
		expect(clientAnnouncementId(2_147_483_647)).toBe(2_147_483_647)
		const mapped = clientAnnouncementId(1_840_571_796_071_717)
		expect(mapped).toBeGreaterThan(0)
		expect(mapped).toBeLessThanOrEqual(2_147_483_647)
		expect(clientAnnouncementId(1_840_571_796_071_717)).toBe(mapped)
	})
})
