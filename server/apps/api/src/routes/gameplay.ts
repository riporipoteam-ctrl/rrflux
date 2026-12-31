import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import announcements from '../../static/announcements.json'
import charadesAprilWords from '../../static/charades-april.json'
import charadesWords from '../../static/charades.json'
import communityBoard from '../../static/community-board.json'
import { logger } from '@repo/hono-helpers'

import { authedId, unauthorized } from '../http'
import {
	AUTHED,
	BareString,
	idParam,
	IsPureResponse,
	json,
	JsonArray,
	jsonBody,
	JsonObject,
	KeepsakeCategories,
	KeepsakeConfig,
	SanitizeRequest,
	stringParam,
	UNAUTHORIZED_RESPONSE,
} from '../openapi'
import {
	censorSwears,
	containsSwears,
	DEFAULT_REPLACEMENT_CHAR,
	removeBlockedCharacters,
} from '../sanitize'
import { circuitChipList } from './circuit-chip-lists'
import { markAnnouncementsViewed, viewedAnnouncementIds } from '@repo/domain/src/official-messages'

import { clientAnnouncementId, ensureAnnouncementTable, parseTargetAccountIds } from '../announcements-db'

import type { Context } from 'hono'
import type { App } from '../context'

/**
 * A sanitize request, as the client posts it:
 *
 * ```json
 * { "Value": "...", "ReplacementChar": "*", "Context": "RoomChat",
 *   "Intent": 1, "ruleset": 0, "PreRemoveBlockedCharacters": false }
 * ```
 *
 * Fields are read case-insensitively because the client's own casing isn't consistent —
 * it sends `ruleset` lowercase among otherwise PascalCase keys, and a reader that trusts
 * one spelling silently ignores the other.
 *
 * `Context` ("RoomChat", and whatever else names the surface being checked), `Intent` and
 * `ruleset` are read but not acted on: they select among the reference's several
 * filtering policies and this server has one, so honouring them would mean inventing
 * differences between them. A body that isn't JSON, or carries no `Value`, reads as the
 * empty string — nothing to object to, rather than a bad request.
 */
async function sanitizeRequest(
	c: Context<App>
): Promise<{ value: string; replacementChar: string; preRemoveBlockedCharacters: boolean }> {
	const body = await c.req
		.json<Record<string, unknown>>()
		.catch(() => ({}) as Record<string, unknown>)
	const field = (name: string): unknown => {
		const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
		return key === undefined ? undefined : body[key]
	}
	const value = field('Value')
	const replacementChar = field('ReplacementChar')
	return {
		value: typeof value === 'string' ? value : '',
		replacementChar:
			typeof replacementChar === 'string' && replacementChar !== ''
				? replacementChar
				: DEFAULT_REPLACEMENT_CHAR,
		preRemoveBlockedCharacters: field('PreRemoveBlockedCharacters') === true,
	}
}

/**
 * The Charades word bank for a given moment: the April Fools list on April 1st, the
 * ordinary list every other day.
 *
 * A REPLACEMENT, not an addition — the joke list stands alone for the day, which is why
 * its ids (1258+) start past the end of the ordinary one rather than overlapping it. The
 * client fetches the bank when the activity starts, so a game already running keeps
 * whichever list it drew.
 *
 * The date is read in UTC, so the swap runs 00:00-23:59 UTC on April 1 for everyone
 * rather than rolling around the world with local midnight. `now` is injectable so tests
 * can pick a day.
 */
export function charadesWordsFor(now: Date = new Date()) {
	const isAprilFools = now.getUTCMonth() === 3 && now.getUTCDate() === 1
	return isAprilFools ? charadesAprilWords : charadesWords
}

// Videos are filtered out of the community board: the static blob carries
// Ripo Team promotional videos (YouTube links), not authentic Rec Room board
// content. The user explicitly requested videos not appear on boards. Served
// as empty rather than deleting the static data — computed once here.
const { Videos: _videos, ...communityBoardRest } = communityBoard as Record<string, unknown>
const COMMUNITY_BOARD = { ...communityBoardRest, Videos: [] }

// Text sanitization, keepsakes, objectives/events/rewards, and the misc analytics
// sinks the client hits during load.
export const gameplayRoutes = new Hono<App>({ strict: false })
	// Text sanitization (display names, room names, chat). `v1` masks the swears in the
	// text and hands it back; `isPure` answers the same question as a yes/no.
	.post(
		'/api/sanitize/v1',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Sanitize a string',
			description:
				'Masks any swear in the posted `Value` and returns the cleaned text as a bare JSON ' +
				'string. Each character of a swear becomes the request’s `ReplacementChar` (`*` when ' +
				'it names none), so the shape of the message survives; text with nothing to object ' +
				'to comes back untouched. `PreRemoveBlockedCharacters` strips control and zero-width ' +
				'characters first — the ones used to break a word up so a filter misses it. ' +
				'`Context`, `Intent` and `ruleset` are accepted and ignored: they pick among the ' +
				'reference’s filtering policies, and this server has one.',
			requestBody: jsonBody(SanitizeRequest, 'The text to clean'),
			responses: { 200: json(BareString, 'The cleaned text (a bare JSON string)') },
		}),
		async (c) => {
			const { value, replacementChar, preRemoveBlockedCharacters } = await sanitizeRequest(c)
			const text = preRemoveBlockedCharacters ? removeBlockedCharacters(value) : value
			return c.json(censorSwears(text, replacementChar))
		}
	)
	// The yes/no form of the filter, and the one that actually filters: the client asks
	// this before it accepts a display name, a room name or an invention title. Auth-gated,
	// as the reference is — the client only ever asks while logged in.
	.post(
		'/api/sanitize/v1/isPure',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Whether a string is clean',
			description:
				'Reports whether the posted `Value` contains a swear — the check the client runs ' +
				'against a display name, room name or invention title before it accepts one. ' +
				'Matching is word-boundary aware, so ordinary words that contain a swear ' +
				'(`analysis`, `Scunthorpe`, `class`) are pure, while leetspeak (`sh1t`, `a$$hole`) ' +
				'is not. An empty or absent `Value` is pure.',
			security: AUTHED,
			requestBody: jsonBody(SanitizeRequest, 'The text to check'),
			responses: {
				200: json(IsPureResponse, 'Whether the text is clean'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const { value } = await sanitizeRequest(c)
			return c.json({ IsPure: !containsSwears(value) })
		}
	)

	// ---- Activities -----------------------------------------------------------
	// Word bank for the Charades activity. The client requests the list by
	// activity name (`.../words/Charades`); other activities have no data yet.
	// On April 1st (UTC) the joke list replaces it — see `charadesWordsFor`.
	.get(
		'/api/activities/charades/v1/words/:activity',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'An activity’s word bank',
			description:
				'The words the Charades activity draws from. The client asks by activity name ' +
				'(`.../words/Charades`); the name is not matched on, so every activity gets the ' +
				'charades list — no other activity has data yet. On April 1st (UTC) the April ' +
				'Fools word list is served in place of the ordinary one.',
			parameters: [stringParam('activity', 'Activity name, e.g. `Charades`. Not matched on.')],
			responses: { 200: json(JsonArray, 'The word list') },
		}),
		(c) => {
			// Static word bank (April-1 swap is by UTC date): a day of cache
			// still lands the swap within the stale window's revalidation.
			c.header('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
			return c.json(charadesWordsFor())
		}
	)

	// Keepsakes (room mementos). Stubbed empty.
	.get(
		'/api/keepsakes/globalconfig',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Keepsake feature switches',
			description:
				'Whether keepsakes (room mementos) are on and how many a room may hold. The ' +
				'feature reports as enabled, but nothing stores keepsakes yet.',
			responses: { 200: json(KeepsakeConfig, 'The keepsake config') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
			return c.json({
				KeepsakeFeatureEnabled: true,
				KeepsakeRoomLimit: 10,
				SocialXpBoostEnabled: false,
			})
		}
	)
	.get(
		'/api/keepsakes/rooms/:roomId',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'A room’s keepsakes',
			description:
				'No keepsake storage yet. Answers 204 with no body rather than an empty list — ' +
				'that is what the reference does, and the client treats a body here as data.',
			parameters: [idParam('roomId', 'Room id')],
			responses: { 204: { description: 'No keepsakes (empty body)' } },
		}),
		(c) => c.body(null, 204)
	)
	// A counted result set, NOT the bare list the stubs around it serve: the client parses
	// this one as an object and an array fails it outright — "expected:'{', actual:'[', at
	// offset:0", logged as "Failed to get keepsake categories" — which takes the keepsake
	// load down with it. `TotalResults` is the length of `Results`, not a total behind a
	// page; the reference returns `results.Length`.
	.get(
		'/api/keepsakes/categories',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Keepsake categories',
			description:
				'No keepsake catalog yet, so the result set is empty — but it IS a result set ' +
				'(`{ Results, TotalResults }`), not the empty list the stubs around it serve. ' +
				"The client parses this one as an object and fails on an array (\"expected '{', " +
				"actual '['\"), taking the keepsake load down with it. `TotalResults` counts " +
				'`Results` itself — there is no paging here.',
			responses: { 200: json(KeepsakeCategories, 'An empty result set') },
		}),
		(c) => c.json({ Results: [], TotalResults: 0 })
	)

	// ---- Objectives / events / rewards ---------------------------------------
	// Objectives live on the `econ` host (`updateobjective` / `myprogress`), which is
	// where the client calls them — they are not served here.
	.get(
		'/api/communityboard/v2/current',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'The current community board',
			description:
				'The rotating community board on the home screen — featured player, featured room ' +
				'group, announcement and image strips. Served verbatim from a static blob.',
			responses: { 200: json(JsonObject, 'The community board') },
		}),
		(c) => {
			// Static for every player until the next deploy: cacheable, so
			// repeat watch/home opens don't re-fetch it. Body precomputed
			// once at module load (below), not re-spread per request.
			c.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
			return c.json(COMMUNITY_BOARD)
		}
	)
	// Circuit chip lists — the palettes the Maker Pen's circuit board groups its chips into
	// (`/api/CircuitChipLists/Favorites`, `/api/CircuitChipLists/Recent`, and so on). The path
	// segment names the list; nothing here records which chips a player has used or favourited,
	// so every one of them is empty.
	//
	// EMPTY rather than 404 for a name this server doesn't know: the client asks for whichever
	// palettes its build has, and an unknown one is a palette this server has no opinion about
	// rather than an error — a 404 shows as a palette that failed to load, where an empty list
	// shows as one with nothing in it, which is the truth for all of them.
	.get(
		'/api/CircuitChipLists/:list',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'One circuit chip list',
			description:
				'A palette on the Maker Pen’s circuit board, named by the path (`Favorites`, ' +
				'`Recent`, …). Always empty: nothing records which chips a player has used or ' +
				'favourited yet. An unknown name is empty too rather than a 404 — the client asks ' +
				'for whichever palettes its build has, and a 404 renders as a palette that failed ' +
				'to load rather than one with nothing in it.',
			parameters: [stringParam('list', 'The palette name, e.g. `Favorites`')],
			responses: { 200: json(JsonArray, 'An empty list') },
		}),
		(c) => c.json(circuitChipList(c.req.param('list') ?? ''))
	)

	// Player events live in their own controller (routes/events.ts) — they're D1-backed
	// now, unlike the stubs around them here.
	.get(
		'/api/announcement/v1/get',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Announcements',
			description: 'The announcement banners on the home screen. Static announcements from the blob plus player-created ones from the database.',
			responses: { 200: json(JsonArray, 'The announcement banners') },
		}),
		async (c) => {
			// Merge static announcements with player-created ones from D1.
			// Targeted announcements only reach their named players.
			// Never cache: the answer is per-caller (targeting) and a publish/delete
			// must show on the client's next fetch (watch Official tab). Without
			// this, configRoutes' static-cache middleware stamps
			// `public, max-age=3600, stale-while-revalidate=86400` on this GET, so
			// new announcements stay invisible for up to an hour (and a targeted
			// one could be served from a shared cache to everyone).
			c.header('Cache-Control', 'private, no-store')
			try {
				const db = c.env.DB
				// Caller identity and the rows are independent: resolve both in
				// one wave instead of auth-then-query (ensure is memoized per
				// isolate, so it no longer serializes ahead of either).
				const callerPromise = authedId(c).catch(() => null)
				await ensureAnnouncementTable(db)
				const rowsPromise = db
					.prepare(
						`SELECT announcement_id as AnnouncementId, 1 as AnnouncementType, body as Body,
							created_at as CreatedAt, COALESCE(image_name, '') as ImageName,
							COALESCE(link_label, '') as LinkButtonLabel,
							'' as LinkName, 0 as LinkType, COALESCE(link_uri, '') as LinkUri, 0 as Platform, title as Title,
							target_account_ids as TargetAccountIds
						FROM announcement
						WHERE expires_at IS NULL OR expires_at > datetime('now')
						ORDER BY created_at DESC LIMIT 50`
					)
					.all<Record<string, unknown>>()
				const [callerId, rows] = await Promise.all([callerPromise, rowsPromise])
				// Viewed announcements do not show again as home banners; they
				// stay in Notifications -> Official until an admin removes them.
				const viewed =
					callerId === null
						? new Set<number>()
						: await viewedAnnouncementIds(db, callerId).catch(() => new Set<number>())
				const dynamic = (rows.results || [])
					.filter((row) => !viewed.has(Number(row.AnnouncementId)))
					.filter((row) => {
						const targets = parseTargetAccountIds(row.TargetAccountIds)
						return targets === null || (callerId !== null && targets.includes(callerId))
					})
					.map(({ TargetAccountIds: _targets, ...row }) => ({
						...row,
						AnnouncementId: clientAnnouncementId(Number(row.AnnouncementId)),
					}))
				return c.json([...dynamic, ...announcements])
			} catch (error) {
				// Serve static so the home screen never breaks, but LOG it:
				// swallowing this silently made a broken dynamic merge
				// indistinguishable from "no custom announcements exist"
				// (2026-12-30 audit: only the 3 static items ever served).
				logger.error('announcement dynamic merge failed; serving static announcements', {
					error: error instanceof Error ? error.message : String(error),
				})
				return c.json(announcements)
			}
		}
	)

	// Create a player announcement. Stores in D1; appears in /api/announcement/v1/get.
	.post(
		'/api/announcement/v1/create',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Create announcement',
			description: 'Creates a player announcement banner.',
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'The created announcement'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			let body: { title?: string; body?: string; imageName?: string; linkUri?: string; linkLabel?: string }
			try {
				body = await c.req.json()
			} catch {
				return c.json({ success: false, error: 'invalid_json' }, 400)
			}
			const title = (body.title || '').trim()
			const text = (body.body || '').trim()
			if (!title || !text) {
				return c.json({ success: false, error: 'title_and_body_required' }, 400)
			}

			const announcementId = Date.now()
			const now = new Date().toISOString()
			try {
				await c.env.DB.prepare(
					`INSERT INTO announcement (announcement_id, title, body, image_name, link_uri, link_label, created_by, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
				)
					.bind(
						announcementId,
						title,
						text,
						body.imageName || null,
						body.linkUri || null,
						body.linkLabel || null,
						id,
						now
					)
					.run()
			} catch (e) {
				return c.json({ success: false, error: 'db_error' }, 500)
			}

			return c.json({
				success: true,
				AnnouncementId: clientAnnouncementId(announcementId),
				Title: title,
				Body: text,
				CreatedAt: now,
			})
		}
	)

	// Mark announcements viewed for the caller (explicit dismissal path; the
	// Official channel also records viewed on serve). Accepts stored ids and
	// the int32 client-mapped ids the banner list serves.
	.post('/api/announcement/v1/viewed', async (c) => {
		const id = await authedId(c)
		if (id === null) return unauthorized(c)
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const raw = Array.isArray(body.ids)
			? body.ids
			: [body.id ?? body.AnnouncementId ?? body.announcementId]
		const wanted = raw.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)
		if (wanted.length === 0) return c.json({ success: false, error: 'ids_required' }, 400)
		try {
			await ensureAnnouncementTable(c.env.DB)
			const rows = await c.env.DB.prepare('SELECT announcement_id FROM announcement LIMIT 500').all<{
				announcement_id: number
			}>()
			const stored = (rows.results ?? [])
				.map((r) => Number(r.announcement_id))
				.filter((sid) => wanted.includes(sid) || wanted.includes(clientAnnouncementId(sid)))
			await markAnnouncementsViewed(c.env.DB, id, stored)
			return c.json({ success: true, viewed: stored.length })
		} catch {
			return c.json({ success: false, error: 'db_error' }, 500)
		}
	})

	// GameSight attribution/analytics event sink. Accept and ack without persisting.
	.post(
		'/api/gamesight/event',
		describeRoute({
			tags: ['Gameplay'],
			summary: 'Analytics event sink',
			description:
				'The client’s GameSight attribution/analytics events. Accepted and dropped — ' +
				'nothing is persisted. Answers 200 with an empty body.',
			responses: { 200: { description: 'Accepted (empty body)' } },
		}),
		(c) => c.body(null, 200)
	)
