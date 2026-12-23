import { describe, expect, test } from 'vitest'

import samplingSnapshot from '../../static-assets/sampling?raw'
import app from '../datacollection.app'

/**
 * static-assets/sampling answers GET /sampling asset-first in production
 * (see wrangler.jsonc), so the handler is only a fallback. This test keeps
 * the snapshot honest: if it fails, the handler body changed — regenerate
 * the snapshot instead of editing this test.
 */
describe('static-assets snapshots match their handlers', () => {
	test('GET /sampling', async () => {
		const res = await app.request('/sampling?sessionId=00000000-0000-0000-0000-000000000000', {}, {
			NAME: 'datacollection',
			ENVIRONMENT: 'vitest',
		} as never)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(JSON.parse(samplingSnapshot))
	})
})
