import { describe, expect, test } from 'vitest'

import app from '../econ.app'

import consumablesSnapshot from '../../static/storefronts/api/consumables/v1/all?raw'
import defaultUnlockedSnapshot from '../../static/storefronts/api/avatar/v1/defaultunlocked?raw'
import defaultBaseSnapshot from '../../static/storefronts/api/avatar/v1/defaultbaseavataritems?raw'
import adCarouselSnapshot from '../../static/storefronts/api/storefronts/v1/adcarouselitems?raw'

/**
 * The files under static/storefronts/api/ answer these paths asset-first
 * in production (see static/storefronts/_headers), so the handlers are
 * only a fallback. That makes the snapshots a second copy of each body:
 * this test is what keeps them honest. If it fails, a source catalog or
 * the consumable thumbnail mapping changed — regenerate the snapshot
 * instead of editing this test.
 */
const TEST_ENV = { NAME: 'econ', ENVIRONMENT: 'vitest' } as never

const SNAPSHOTS: Array<[string, string]> = [
	['/api/consumables/v1/all', consumablesSnapshot],
	['/api/avatar/v1/defaultunlocked', defaultUnlockedSnapshot],
	['/api/avatar/v1/defaultbaseavataritems', defaultBaseSnapshot],
	['/api/storefronts/v1/adcarouselitems', adCarouselSnapshot],
]

describe('static-assets snapshots match their handlers', () => {
	for (const [path, snapshot] of SNAPSHOTS) {
		test(`GET ${path}`, async () => {
			const res = await app.request(path, {}, TEST_ENV)
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual(JSON.parse(snapshot))
		})
	}
})
