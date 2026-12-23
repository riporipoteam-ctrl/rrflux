import { describe, expect, test } from 'vitest'

import communityBoardSnapshot from '../../static-assets/api/communityboard/v2/current?raw'
import amplitudeSnapshot from '../../static-assets/api/config/v1/amplitude?raw'
import azurespeechSnapshot from '../../static-assets/api/config/v1/azurespeech?raw'
import backtraceSnapshot from '../../static-assets/api/config/v1/backtrace?raw'
import configV2Snapshot from '../../static-assets/api/config/v2?raw'
import globalconfigSnapshot from '../../static-assets/api/keepsakes/globalconfig?raw'
import islandedVersionsSnapshot from '../../static-assets/api/versioncheck/islandedversions?raw'
import voiceConfigSnapshot from '../../static-assets/voice/config?raw'
import app from '../api.app'

/**
 * The files under static-assets/ answer these paths asset-first in
 * production (see wrangler.jsonc), so the handlers are only a fallback.
 * That makes the snapshots a second copy of each body: this test is what
 * keeps them honest. If it fails, a handler body changed — regenerate the
 * snapshot under static-assets/ (same JSON, at the client path) instead of
 * editing this test.
 */
const TEST_ENV = { NAME: 'api', ENVIRONMENT: 'vitest' } as never

const SNAPSHOTS: Array<[string, string]> = [
	['/api/config/v1/amplitude', amplitudeSnapshot],
	['/api/config/v1/azurespeech', azurespeechSnapshot],
	['/api/config/v1/backtrace', backtraceSnapshot],
	['/api/config/v2', configV2Snapshot],
	['/api/keepsakes/globalconfig', globalconfigSnapshot],
	['/api/communityboard/v2/current', communityBoardSnapshot],
	['/api/versioncheck/islandedversions', islandedVersionsSnapshot],
	['/voice/config', voiceConfigSnapshot],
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
