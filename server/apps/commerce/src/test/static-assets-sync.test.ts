import { describe, expect, test } from 'vitest'

import app from '../commerce.app'

import catalogSnapshot from '../../static-assets/api/catalog/v1/all?raw'

/**
 * static-assets/api/catalog/v1/all answers /api/catalog/v1/all asset-first
 * in production (see wrangler.jsonc), so the handler is only a fallback.
 * That makes the snapshot a second copy of the catalog: this test is what
 * keeps it honest. If it fails, static/catalog-v1-all.json changed —
 * regenerate the snapshot instead of editing this test.
 */
const TEST_ENV = { NAME: 'commerce', ENVIRONMENT: 'vitest' } as never

describe('static-assets snapshots match their handlers', () => {
	test('GET /api/catalog/v1/all', async () => {
		const res = await app.request('/api/catalog/v1/all', {}, TEST_ENV)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(JSON.parse(catalogSnapshot))
	})
})
