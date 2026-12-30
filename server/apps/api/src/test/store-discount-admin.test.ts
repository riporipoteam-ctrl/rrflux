import { describe, expect, test } from 'vitest'

import app from '../api.app'

/** Minimal env, same harness note as announcement-smoke.test.ts. */
const TEST_ENV = { NAME: 'api', ENVIRONMENT: 'vitest' } as never

describe('store discount admin endpoints are admin-gated', () => {
	test('unauthenticated reads and writes all answer 401', async () => {
		for (const [method, path, body] of [
			['GET', '/api/admin/v1/store-discount', undefined],
			['POST', '/api/admin/v1/store-discount/preview', { percent: 50, scope: 'all' }],
			['POST', '/api/admin/v1/store-discount/set', { percent: 50, scope: 'all' }],
			['POST', '/api/admin/v1/store-discount/clear', {}],
		] as const) {
			const res = await app.request(
				path,
				{
					method,
					headers: { 'Content-Type': 'application/json' },
					body: body ? JSON.stringify(body) : undefined,
				},
				TEST_ENV
			)
			expect(res.status).toBe(401)
			const data = (await res.json()) as { success: boolean }
			expect(data.success).toBe(false)
		}
	})
})
