import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import { getImageById, getImageByName, getRoomById } from '@repo/domain'

import { authedId } from '../http'
import { createReport, ensureReportColumns } from '../reports-db'

import type { Context } from 'hono'
import type { App } from '../context'

/**
 * Endpoints the 2026 (May 2026) client calls on the API host that had no route here, so
 * they answered the JSON 404 envelope — `{ success:false, error }` — which the client
 * logs as "Malformed Response" and renders as an empty panel or a dead button. Each
 * answers the exact type the client's RecNet wrapper deserializes (taken from the
 * client's own DTOs): a bare bool, an empty list, or a RecNetResult envelope.
 *
 * The REPORT endpoints here are real: room / club / screenshare / image / bug reports
 * land in the shared `report` table (see reports-db) with `report_kind` + `target_id`,
 * so they show in the Flux website admin Reports → Flux Rec tab alongside player,
 * event, invention, custom-item and chat reports.
 */
const result = (value: unknown = null) => ({ Success: true, Error: null, ErrorId: null, Value: value })

type Body = Record<string, unknown>

/** Accept JSON or form bodies; the client uses both across report flows. */
async function readBody(c: Context<App>): Promise<Body> {
	const json = await c.req.json().catch(() => null)
	if (json && typeof json === 'object') return json as Body
	const form = await c.req.parseBody().catch(() => ({}))
	return form as Body
}

/** Case-insensitive field pick: client DTOs vary PascalCase/camelCase per flow. */
function pick(body: Body, ...names: string[]): unknown {
	const lower = new Map(Object.entries(body).map(([k, v]) => [k.toLowerCase(), v]))
	for (const name of names) {
		const v = lower.get(name.toLowerCase())
		if (v !== undefined && v !== null && v !== '') return v
	}
	return undefined
}

const asInt = (v: unknown): number | null => {
	const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
	return Number.isFinite(n) ? Math.trunc(n) : null
}

const asText = (v: unknown): string | null => {
	const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
	return s === '' ? null : s.slice(0, 2000)
}

function reportFields(body: Body) {
	return {
		category: asInt(pick(body, 'ReportCategory', 'Category', 'ReasonCategory')) ?? 0,
		details:
			asText(pick(body, 'Details', 'Description', 'ReportDescription', 'Reason', 'Message', 'Comment')) ??
			null,
	}
}

export const clientGapRoutes = new Hono<App>({ strict: false })
	.get(
		'/api/config/v1/freegiftbutton',
		describeRoute({ tags: ['Config'], summary: 'Free-gift button enabled (bool)' }),
		// True: free gifts (Friendotron / gift machine) work end to end —
		// POST /api/freegifts/v1/sendmultiple grants a real box and pushes it.
		// Answering false hid the button, so the machine read as broken.
		(c) => c.json(true)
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
	// Report a ROOM. Stored kind=room, reported player = room creator.
	.post(
		'/api/rooms/v3/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a room (RecNetResultPrimitive<long>)' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId === null) return c.json(result(0))
			const body = await readBody(c)
			const roomId = asInt(pick(body, 'RoomId', 'roomId', 'Id'))
			const room = roomId !== null && roomId > 0 ? await getRoomById(c.env.DB, roomId).catch(() => null) : null
			const { category, details } = reportFields(body)
			const row = await createReport(c.env.DB, {
				reporterPlayerId: reporterId,
				reportedPlayerId:
					room && typeof room.CreatorAccountId === 'number' ? room.CreatorAccountId : reporterId,
				reportCategory: category,
				details: details ?? (room?.Name ? `Room report: ${room.Name}` : 'Room report'),
				roomId: roomId !== null && roomId > 0 ? roomId : null,
				reportKind: 'room',
				targetId: roomId,
			})
			return c.json(result(row.id))
		}
	)
	// Attach a screenshot note to a room report (image bytes are not stored;
	// the reference/name the client sends is appended to the report details).
	.post(
		'/api/rooms/v1/report/addScreenshot',
		describeRoute({ tags: ['Moderation'], summary: 'Attach a screenshot to a room report' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId === null) return c.json(result())
			const body = await readBody(c)
			const reportId = asInt(pick(body, 'ReportId', 'RoomReportId', 'Id'))
			const shot = asText(pick(body, 'ImageName', 'Screenshot', 'ScreenshotName', 'FileName'))
			await ensureReportColumns(c.env.DB)
			if (reportId !== null && reportId > 0) {
				await c.env.DB.prepare(
					`UPDATE report SET details = COALESCE(details, '') || ?2 WHERE id = ?1 AND reporter_player_id = ?3`
				)
					.bind(reportId, `\n[screenshot: ${shot ?? 'attached'}]`, reporterId)
					.run()
					.catch(() => undefined)
			} else {
				await createReport(c.env.DB, {
					reporterPlayerId: reporterId,
					reportedPlayerId: reporterId,
					details: `[screenshot: ${shot ?? 'attached'}]`,
					reportKind: 'room',
					targetId: asInt(pick(body, 'RoomId')),
				})
			}
			return c.json(result())
		}
	)
	.post(
		'/api/screensharereports/v1/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a screen share (OkResponse)' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId !== null) {
				const body = await readBody(c)
				const { category, details } = reportFields(body)
				await createReport(c.env.DB, {
					reporterPlayerId: reporterId,
					reportedPlayerId:
						asInt(pick(body, 'PlayerIdReported', 'ReportedPlayerId', 'PlayerId')) ?? reporterId,
					reportCategory: category,
					details: details ?? 'Screen share report',
					reportKind: 'screenshare',
					targetId: asText(pick(body, 'ScreenShareId', 'Id')),
				})
			}
			return c.json({ Ok: true })
		}
	)
	.post(
		'/api/clubreporting/v1/report',
		describeRoute({ tags: ['Moderation'], summary: 'Report a club (OkResponse)' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId !== null) {
				const body = await readBody(c)
				const { category, details } = reportFields(body)
				const clubId = asInt(pick(body, 'ClubId', 'Id'))
				// Club owner if resolvable (subscription clubs: clubId == owner accountId).
				let ownerId: number | null = null
				if (clubId !== null) {
					const row = await c.env.DB.prepare(
						'SELECT creator_account_id AS owner FROM club WHERE club_id = ?1'
					)
						.bind(clubId)
						.first<{ owner: number | null }>()
						.catch(() => null)
					ownerId = row?.owner ?? null
				}
				await createReport(c.env.DB, {
					reporterPlayerId: reporterId,
					reportedPlayerId: ownerId ?? clubId ?? reporterId,
					reportCategory: category,
					details: details ?? 'Club report',
					reportKind: 'club',
					targetId: clubId,
				})
			}
			return c.json({ Ok: true })
		}
	)
	// Report an IMAGE/photo. Several plausible client paths; all store kind=image,
	// reported player = image owner.
	.on(
		['POST'],
		['/api/images/v1/report', '/api/images/v4/report', '/api/images/v5/report', '/api/imagereporting/v1/report'],
		describeRoute({ tags: ['Moderation'], summary: 'Report an image' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId === null) return c.json({ success: false, error: 'unauthorized' }, 401)
			const body = await readBody(c)
			const imageId = asInt(pick(body, 'SavedImageId', 'ImageId', 'Id'))
			const imageName = asText(pick(body, 'ImageName', 'Name'))
			const image =
				imageId !== null && imageId > 0
					? await getImageById(c.env.DB, imageId).catch(() => null)
					: imageName
						? await getImageByName(c.env.DB, imageName).catch(() => null)
						: null
			const { category, details } = reportFields(body)
			await createReport(c.env.DB, {
				reporterPlayerId: reporterId,
				reportedPlayerId: image?.PlayerId ?? reporterId,
				reportCategory: category,
				details: details ?? 'Image report',
				roomId: image?.RoomId ?? null,
				reportKind: 'image',
				targetId: image ? String(image.Id) : (imageName ?? imageId),
			})
			return c.json({ success: true, error: '' })
		}
	)
	// Bug reports: anything broken, straight to admin Reports → Flux Rec.
	.on(
		['POST'],
		[
			'/api/bugreports/v1/report',
			'/api/bugreport/v1/report',
			'/api/PlayerReporting/v1/bugreport',
			'/api/PlayerReporting/v1/bug',
		],
		describeRoute({ tags: ['Moderation'], summary: 'Report a bug' }),
		async (c) => {
			const reporterId = await authedId(c)
			if (reporterId === null) return c.json({ success: false, error: 'unauthorized' }, 401)
			const body = await readBody(c)
			const { category, details } = reportFields(body)
			const title = asText(pick(body, 'Title', 'Subject'))
			await createReport(c.env.DB, {
				reporterPlayerId: reporterId,
				reportedPlayerId: reporterId,
				reportCategory: category,
				details: [title, details].filter(Boolean).join('\n') || 'Bug report',
				roomId: asInt(pick(body, 'RoomId')),
				reportKind: 'bug',
				targetId: asText(pick(body, 'Build', 'Version', 'Platform')),
			})
			return c.json({ success: true, error: '' })
		}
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
