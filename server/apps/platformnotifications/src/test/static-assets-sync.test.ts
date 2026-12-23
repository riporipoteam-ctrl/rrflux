import { describe, expect, test } from 'vitest'

import categoriesSnapshot from '../../static-assets/config/categories?raw'
import app from '../platformnotifications.app'

/**
 * static-assets/config/categories answers GET /config/categories
 * asset-first in production (see wrangler.jsonc), so the handler is only
 * a fallback. This test keeps the snapshot honest: if it fails, the
 * handler body changed — regenerate the snapshot instead of editing
 * this test.
 */
describe('static-assets snapshots match their handlers', () => {
	test('GET /config/categories', async () => {
		const res = await app.request('/config/categories', {}, {
			NAME: 'platformnotifications',
			ENVIRONMENT: 'vitest',
		} as never)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(JSON.parse(categoriesSnapshot))
	})
})
