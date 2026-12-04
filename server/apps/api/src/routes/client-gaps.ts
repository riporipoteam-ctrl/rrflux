import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import type { App } from '../context'

/**
 * Endpoints the 2026 (May 2026) client calls on the API host that had no route here, so
 * they answered the JSON 404 envelope — `{ success:false, error }` — which the client
 * logs as "Malformed Response" and renders as an empty panel or a dead button. Each
 * answers the exact type the client's RecNet wrapper deserializes (taken from the
 * client's own DTOs): a bare bool, an empty list, or a RecNetResult envelope. None of
 * these features exist on this server, so the honest answer is "off" / "none".
 */
const result = (value: unknown = null) => ({ Success: true, Error: null, ErrorId: null, Value: value })

export const clientGapRoutes = new Hono<App>({ strict: false })
	.get(
		'/api/config/v1/freegiftbutton',
		describeRoute({ tags: ['Config'], summary: 'Free-gift button enabled (bool)' }),
		(c) => c.json(false)
	)
	.get(
		'/api/config/v1/cohortnux/:id',
		describeRoute({ tags: ['Config'], summary: 'Cohort NUX buttons (List<CohortNUXButtonConfig>)' }),
		(c) => c.json([])
	)
	.get(
		'/api/apple/musicpromotion/active',
		describeRoute({ tags: ['Config'], summary: 'Apple Music promotion active (bool)' }),
		(c) => c.json(false)
	)
	.post(
		'/api/rooms/v3/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a room (RecNetResultPrimitive<long>)' }),
		(c) => c.json(result(0))
	)
	.post(
		'/api/rooms/v1/report/addScreenshot',
		describeRoute({ tags: ['Moderation'], summary: 'Attach a screenshot to a room report' }),
		(c) => c.json(result())
	)
	.post(
		'/api/screensharereports/v1/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a screen share (OkResponse)' }),
		(c) => c.json({ Ok: true })
	)
	.post(
		'/api/clubreporting/v1/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a club (OkResponse)' }),
		(c) => c.json({ Ok: true })
	)
	.post(
		'/api/externalfriendinvite/v1/getplatformreferrers',
		describeRoute({ tags: ['Social'], summary: 'Platform referrers (List<int>)' }),
		(c) => c.json([])
	)
	.post(
		'/api/externalfriendinvite/v1/gettextmessagereferrers',
		describeRoute({ tags: ['Social'], summary: 'Text-message referrers (List<int>)' }),
		(c) => c.json([])
	)
	.post(
		'/api/externalfriendinvite/v1/createplatforminvite',
		describeRoute({ tags: ['Social'], summary: 'Create a platform invite (RecNetResult)' }),
		(c) => c.json(result())
	)
	.post(
		'/api/playerevents/v1/clubs',
		describeRoute({ tags: ['Events'], summary: 'Club events (List<PlayerEvent>)' }),
		(c) => c.json([])
	)
