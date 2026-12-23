import { describe, expect, test } from 'vitest'

import voiceConfigSnapshot from '../../static-assets/voice/config?raw'
import app from '../moderation.app'

/**
 * static-assets/voice/config answers GET /voice/config asset-first in
 * production (see wrangler.jsonc), so the handler is only a fallback.
 * This test keeps the snapshot honest: if it fails, the handler body
 * changed — regenerate the snapshot instead of editing this test.
 */
describe('static-assets snapshots match their handlers', () => {
	test('GET /voice/config', async () => {
		const res = await app.request('/voice/config', {}, {
			NAME: 'moderation',
			ENVIRONMENT: 'vitest',
		} as never)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(JSON.parse(voiceConfigSnapshot))
	})
})
