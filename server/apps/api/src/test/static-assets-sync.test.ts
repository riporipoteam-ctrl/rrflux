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
import perfSnap0 from '../../static-assets/api/quickPlay/v1/getandclear?raw'
import perfSnap1 from '../../static-assets/api/messages/v1/favoriteFriendOnlineStatus?raw'
import perfSnap2 from '../../static-assets/api/progressionEvents/active?raw'
import perfSnap3 from '../../static-assets/api/purchasableXpBoosts/activations?raw'
import perfSnap4 from '../../static-assets/api/images/v2/named?raw'
import perfSnap5 from '../../static-assets/api/roomkeys/v1/mine?raw'
import perfSnap6 from '../../static-assets/api/roomkeys/v1/room?raw'
import perfSnap8 from '../../static-assets/api/customAvatarItems/v1/isCreationAllowedForAccount?raw'
import perfSnap9 from '../../static-assets/api/customAvatarItems/v1/isCreationEnabled?raw'
import perfSnap10 from '../../static-assets/api/customAvatarItems/v1/isRenderingEnabled?raw'
import perfSnap11 from '../../static-assets/api/customAvatarItems/v1/minPriceForPublicItem?raw'
import perfSnap12 from '../../static-assets/api/inventions/v1/featureddormskins?raw'
import perfSnap13 from '../../static-assets/api/inventions/v1/fromcreators?raw'
import perfSnap14 from '../../static-assets/api/inventions/v1/specialTags?raw'
import perfSnap15 from '../../static-assets/api/keepsakes/categories?raw'
import perfSnap16 from '../../static-assets/api/config/v1/freegiftbutton?raw'
import perfSnap17 from '../../static-assets/api/apple/musicpromotion/active?raw'
import perfSnap18 from '../../static-assets/api/referee/files?raw'
import perfSnap19 from '../../static-assets/api/rooms/v1/filters?raw'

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
	['/api/quickPlay/v1/getandclear', perfSnap0],
	['/api/messages/v1/favoriteFriendOnlineStatus', perfSnap1],
	['/api/progressionEvents/active', perfSnap2],
	['/api/purchasableXpBoosts/activations', perfSnap3],
	['/api/images/v2/named', perfSnap4],
	['/api/roomkeys/v1/mine', perfSnap5],
	['/api/roomkeys/v1/room', perfSnap6],
	['/api/customAvatarItems/v1/isCreationAllowedForAccount', perfSnap8],
	['/api/customAvatarItems/v1/isCreationEnabled', perfSnap9],
	['/api/customAvatarItems/v1/isRenderingEnabled', perfSnap10],
	['/api/customAvatarItems/v1/minPriceForPublicItem', perfSnap11],
	['/api/inventions/v1/featureddormskins', perfSnap12],
	['/api/inventions/v1/fromcreators', perfSnap13],
	['/api/inventions/v1/specialTags', perfSnap14],
	['/api/keepsakes/categories', perfSnap15],
	['/api/config/v1/freegiftbutton', perfSnap16],
	['/api/apple/musicpromotion/active', perfSnap17],
	['/api/referee/files', perfSnap18],
	['/api/rooms/v1/filters', perfSnap19],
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
