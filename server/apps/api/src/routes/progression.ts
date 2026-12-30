import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import {
	getPlayerIdsInInstance,
	getPresence,
	getProgression,
	getProgressions,
	getXpEarnedToday,
	MessageType,
} from '@repo/domain'
import { logger, serveCachedBulkJson } from '@repo/hono-helpers'

// The notification-type ids the hub carries (owned by the `notify` worker). Imported as a
// value — the enum has no runtime dependencies.
import { NotificationType } from '../../../notify/src/notification-types'
import { authedId, parseFormIds, queryIds, unauthorized } from '../http'
import {
	AUTHED,
	BareInteger,
	BulkIdsRequest,
	CheerPlayerRequest,
	CheerPlayerResponse,
	form,
	idParam,
	intQuery,
	json,
	JsonArray,
	JsonObject,
	ProgressionDto,
	ReputationDto,
	SetSelectedCheerRequest,
	UNAUTHORIZED_RESPONSE,
} from '../openapi'
import {
	addCheer,
	CheerCategory,
	DAILY_CHEER_CREDIT,
	getReputation,
	getReputations,
	isCheerCategory,
	setSelectedCheer,
	spendCheerCredit,
} from '../reputation-db'

import type { Context } from 'hono'
import type { Progression } from '@repo/domain'
import type { ReputationPayload } from '../../../notify/src/notification-payloads'
import type { App } from '../context'
import type { Reputation } from '../reputation-db'

/** The notifications hub is a single global DO instance (see the `notify` worker). */
const HUB_INSTANCE = 'global'

/**
 * Push the caller's own progression back at them over the socket, mirroring the reference's
 * `HubSendProgressionUpdate` on this same read. Pushing from a GET looks odd, but it is how
 * a client that just connected gets its level bar right: the frame is what the client acts
 * on, the response body is only what it asked for. Best-effort — a hub failure leaves the
 * body correct.
 */
async function pushProgression(c: Context<App>, progression: Progression): Promise<void> {
	if (progression.PlayerId == null || !Number.isSafeInteger(progression.PlayerId)) return
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			progression.PlayerId,
			NotificationType.PlayerProgressionLevelUpdate,
			{ PlayerId: progression.PlayerId, Level: progression.Level, XP: progression.XP }
		)
	} catch (err) {
		logger.error('failed to push PlayerProgressionLevelUpdate notification', {
			accountId: progression.PlayerId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push the `MessageReceived` frame that actually plays a cheer on the cheered player's
 * client — a Message of type `PlayerCheer` (or its anonymous twin). That message, NOT
 * `ReputationUpdate`, is what the client renders the cheer from; every reference server
 * (meownet-api, DorkNet, the E12354 C# server) sends it, and a cheer that only pushes
 * `ReputationUpdate` moves the counters and plays nothing.
 *
 * `Data` is the category given, as a string (a Message's `Data` is always a string). An
 * anonymous cheer uses the anonymous type and names sender 0, so the recipient's client
 * neither shows nor can look up who gave it — `Anonymous` decides nothing else.
 *
 * Durable, like the rest of the target's frames: the cheer is theirs whether or not they are
 * connected right now. Best-effort — the cheer is already counted.
 */
async function pushCheerMessage(
	c: Context<App>,
	fromId: number,
	toId: number,
	category: number,
	anonymous: boolean
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			toId,
			NotificationType.MessageReceived,
			{
				FromPlayerId: anonymous ? 0 : fromId,
				ToPlayerId: toId,
				Type: anonymous ? MessageType.PlayerCheerAnonymous : MessageType.PlayerCheer,
				Data: String(category),
			}
		)
	} catch (err) {
		logger.error('failed to push PlayerCheer MessageReceived notification', {
			fromId,
			toId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Trim a stored reputation to the fields a `ReputationUpdate` frame carries — the client's
 * decoder has no `Noteriety` or subscriber counts on this payload. Nothing else changes:
 * `IsCheerful` and `SelectedCheer` are the record's, exactly as the profile DTO serves them.
 * (This once overrode both per send to "play" the cheer — no reference does that, and the
 * client plays a cheer off the `PlayerCheer` MESSAGE, not this frame.) Built against the
 * recovered interface so a renamed key fails the build rather than vanishing on the wire.
 *
 * `AccountId` is who the frame is ABOUT, which is not who it is sent to: a cheer's frame
 * names the player being cheered and goes to everyone watching.
 */
function reputationFrame(reputation: Reputation): ReputationPayload {
	const { Noteriety: _n, SubscriberCount: _sr, SubscribedCount: _sd, ...payload } = reputation
	return payload
}

/**
 * Push a `ReputationUpdate` frame to one player, durably — it survives them being offline
 * and lands on their next connect. For the frames that report a real change to the player
 * they name: their counters moved, or their credit did.
 *
 * Best-effort: the cheer is already stored by the time this runs, so a hub hiccup must not
 * fail the request — the numbers are right on the next read either way.
 */
async function pushReputation(
	c: Context<App>,
	playerId: number,
	frame: ReputationPayload
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			playerId,
			NotificationType.ReputationUpdate,
			{ ...frame }
		)
	} catch (err) {
		logger.error('failed to push ReputationUpdate notification', {
			playerId,
			accountId: frame.AccountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push the same frame to a roomful of players, EPHEMERALLY — delivered to whoever is
 * connected and dropped for anyone who isn't.
 *
 * That is the right send for an audience frame. A cheer's effect belongs to the moment it
 * happened; queueing it would play someone else's cheer at a bystander when they next log
 * in, hours later and somewhere else. The people the cheer actually changed something for
 * get their own durable frame instead.
 */
async function pushReputationToRoom(
	c: Context<App>,
	playerIds: number[],
	frame: ReputationPayload
): Promise<void> {
	if (playerIds.length === 0) return
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayersEphemeral(
			playerIds,
			NotificationType.ReputationUpdate,
			{ ...frame }
		)
	} catch (err) {
		logger.error('failed to push ReputationUpdate notification to room', {
			playerIds,
			accountId: frame.AccountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Read one field of the cheer form. The client posts it form-encoded, but the same names
 * also arrive as a query string on some builds, so both are accepted (same helper the
 * moderation routes use on their forms).
 */
function formField(
	body: Record<string, unknown>,
	c: Context<App>,
	name: string
): string | undefined {
	const raw = body[name]
	if (typeof raw === 'string' && raw !== '') return raw
	return c.req.query(name) || undefined
}

/** Parse a form field as an integer, or null when absent / not a number. */
function asInt(value: string | undefined): number | null {
	if (value === undefined) return null
	const n = Number.parseInt(value, 10)
	return Number.isNaN(n) ? null : n
}

/**
 * Parse a form field as a bool. The client sends .NET's `True`/`False`, so the match is
 * case-insensitive; anything else — an absent field included — reads as false, which is the
 * safe default for `Anonymous` (a cheer nobody asked to hide is a signed one).
 */
function asBool(value: string | undefined): boolean {
	return value !== undefined && /^(true|1)$/i.test(value.trim())
}

/**
 * The `{ Success, Message }` body a cheer answers with — PascalCase, as the reference, and
 * `Message` is NULL on success rather than an empty string. That is not the same envelope
 * as the lowercase `{ success, error: "" }` the reports and warnings use; don't unify them.
 */
function cheerResult(c: Context<App>, message: string | null = null) {
	return c.json({ Success: message === null, Message: message })
}

/**
 * The repeated `id` query param the 2023 client uses on the bulk GET forms — each value
 * may itself be a comma-separated list, so `?id=1,2&id=3` is three ids.
 */
const BULK_ID_QUERY = [
	intQuery('id', 'Repeated once per account id (`?id=1&id=2`); not comma-separated'),
]

/** The `Ids` form body the bulk POST forms take. */
const BULK_ID_BODY = form(BulkIdsRequest, 'The account ids to look up')

// ---- Limited-time progression event -----------------------------------------
/** Weekly reset boundary, shared with the weekly challenges: Wed 21:00 UTC. */
const EVENT_EPOCH_MS = Date.UTC(2020, 0, 1, 21, 0, 0)
const EVENT_WEEK_MS = 7 * 24 * 60 * 60 * 1000
/** Event ids live above the challenge-map id space so the two never collide. */
const EVENT_ID_BASE = 7000
const EVENT_NAMES = [
	'Flux Weekly Rush',
	'Token Trail Week',
	'Cheer Squad Week',
	'Room Hopper Week',
	'Quest Runner Week',
	'Photo Finish Week',
	'Boost Bonanza Week',
	'Level Up Week',
]

function progressionEventById(id: number): { id: number; name: string; start: Date; end: Date } {
	// Ids below the base are not real events: 0 is what /active answers
	// (limited-time event removed) and small ids are stale/cached client
	// state. The 2026 client still fetches event/0 + record/0 after
	// /active=0 and re-asks record ~2x/s (duo rerun4: count=2000+ in one
	// stage, saturating its connection slots). Clamping 0 up to event
	// 7000 answered with a mismatched id and a Jan-2020 expired window --
	// exactly the shape a client discards and retries. Echo the requested
	// id with the CURRENT weekly window instead, so the answer is
	// coherent (id matches, not expired) while /active stays 0 and no
	// limited-time tab is built.
	if (id < EVENT_ID_BASE) {
		const week = Math.max(0, Math.floor((Date.now() - EVENT_EPOCH_MS) / EVENT_WEEK_MS))
		const start = new Date(EVENT_EPOCH_MS + week * EVENT_WEEK_MS)
		return {
			id,
			name: EVENT_NAMES[week % EVENT_NAMES.length]!,
			start,
			end: new Date(start.getTime() + EVENT_WEEK_MS),
		}
	}
	const week = id - EVENT_ID_BASE
	const start = new Date(EVENT_EPOCH_MS + week * EVENT_WEEK_MS)
	return {
		id: EVENT_ID_BASE + week,
		name: EVENT_NAMES[week % EVENT_NAMES.length]!,
		start,
		end: new Date(start.getTime() + EVENT_WEEK_MS),
	}
}

// ---- Reputation / progression ----------------------------------------------
// Bulk reputation/progression: public per-player counters, identical for
// every caller, resolved for whole friends/profile lists on page opens.
// The POST forms never enter the HTTP cache and the GET form declared
// no-store, so each open re-queried D1. Shared bulk cache, 15s fresh:
// a cheer/level-up still pushes live over the hub, this only bounds
// lookup staleness. Key keeps request order (answers are in it).
function bulkReputations(c: Context<App>, ids: number[]) {
	return serveCachedBulkJson(c, `reputation-bulk:${ids.join(',')}`, { freshSeconds: 15 }, () =>
		getReputations(c.env.DB, ids)
	)
}
function bulkProgressions(c: Context<App>, ids: number[]) {
	return serveCachedBulkJson(c, `progression-bulk:${ids.join(',')}`, { freshSeconds: 15 }, () =>
		getProgressions(c.env.DB, ids)
	)
}

export const progressionRoutes = new Hono<App>({ strict: false })
	.get(
		'/api/playerReputation/v1/:id',
		describeRoute({
			tags: ['Progression'],
			summary: 'A player’s reputation',
			description:
				'The cheer counters shown on a player’s profile, from the `reputation` table. A ' +
				'player nobody has cheered has no row and reads back all-zero. `CheerCredit` is ' +
				'the odd one out — what they have left to GIVE today, out of ' +
				`${DAILY_CHEER_CREDIT}; it refills lazily, so a stale window reads as full ` +
				'without being reset here.',
			parameters: [idParam('id', 'Account id')],
			responses: { 200: json(ReputationDto, 'The player’s reputation') },
		}),
		async (c) => c.json(await getReputation(c.env.DB, Number.parseInt(c.req.param('id'), 10)))
	)
	.get(
		'/api/players/v1/progression/xpEarnedToday',
		describeRoute({
			tags: ['Progression'],
			summary: 'XP earned today',
			description:
				'Total XP granted to the authenticated player today (UTC), as the bare integer ' +
				'required by the 2026 client. Returns 0 when nothing was earned.',
			security: AUTHED,
			responses: {
				200: json(BareInteger, 'XP earned today'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// This response belongs to the authenticated player and changes as XP is
			// granted. Prevent browser/CDN caches from holding the value until a room
			// transition or a fresh login.
			c.header('Cache-Control', 'private, no-store, max-age=0')
			const total = await getXpEarnedToday(c.env.DB, id)
			return c.json(total)
		}
	)
	.get(
		'/api/players/v1/progression/:id',
		describeRoute({
			tags: ['Progression'],
			summary: 'A player’s level and XP',
			description:
				'The level and XP banked in `progression` (game rewards pay into it from the `econ` ' +
				'worker); `XP` is the progress into the current level, not a lifetime total. A ' +
				'player who has earned none has no row and reads back as level 1 with 0 XP. Also ' +
				'pushes the same values as a `PlayerProgressionLevelUpdate` frame, as the reference ' +
				'does — that is what moves the client’s bar.',
			parameters: [idParam('id', 'Account id')],
			responses: { 200: json(ProgressionDto, 'The player’s progression') },
		}),
		async (c) => {
			const id = Number.parseInt(c.req.param('id'), 10)
			// Non-numeric path segments (e.g. a client calling an unimplemented
			// named endpoint like `xpEarnedToday`) must not flow into the DB and
			// notification hub as NaN — D1/DO coerce NaN to NULL and the pending
			// notification insert fails its NOT NULL constraint.
			if (!Number.isSafeInteger(id)) return c.json({ error: 'invalid player id' }, 404)
			c.header('Cache-Control', 'private, no-store, max-age=0')
			const progression = await getProgression(c.env.DB, id)
			// Best-effort hub push (errors already swallowed inside): don't make
			// the profile read wait on a Durable Object RPC round trip.
			try {
				c.executionCtx.waitUntil(pushProgression(c, progression))
			} catch {
				void pushProgression(c, progression)
			}
			return c.json(progression)
		}
	)
	.post(
		'/api/playerReputation/v1/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Reputations in bulk (v1)',
			description:
				'The older bulk form, superseded by v2. It answers an empty list rather than ' +
				'synthesizing defaults — the client only uses v2.',
			requestBody: BULK_ID_BODY,
			responses: { 200: json(JsonArray, 'An empty list') },
		}),
		(c) => c.json([])
	)
	.post(
		'/api/playerReputation/v2/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Reputations in bulk',
			description:
				'One reputation per requested id, in request order. Ids that name no account — or ' +
				'that nobody has cheered — still get an all-zero record rather than being dropped: ' +
				'the client renders a profile card from each entry.',
			requestBody: BULK_ID_BODY,
			responses: { 200: json(ReputationDto.array(), 'One reputation per requested id') },
		}),
		async (c) => bulkReputations(c, await parseFormIds(c))
	)
	// The 2023 client calls this as a GET with repeated `id` query params.
	.get(
		'/api/playerReputation/v2/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Reputations in bulk (GET form)',
			description:
				'What the 2023 client sends: the same bulk lookup with the ids as repeated query ' +
				'params instead of a form body.',
			parameters: BULK_ID_QUERY,
			responses: { 200: json(ReputationDto.array(), 'One reputation per requested id') },
		}),
		async (c) => bulkReputations(c, queryIds(c))
	)
	// Cheering another player: spend one of the caller's daily credits, count it against the
	// target's category counter, and play it in front of the room.
	//
	// Nothing stores an individual cheer — this keeps a per-player counter, not a log of who
	// cheered whom. So neither `RoomId` nor `Anonymous` reaches storage: both are spent
	// immediately on the notification, one deciding who sees it and the other whether it is
	// seen at all.
	.post(
		'/api/PlayerCheer/v1/create',
		describeRoute({
			tags: ['Progression'],
			summary: 'Cheer another player',
			description:
				'Hands one cheer to `PlayerIdTo` in the category `CheerCategory` names (0 General, ' +
				'10 Helpful, 20 Sportmanship, 30 GreatHost, 40 Creative), counting it on their ' +
				'`reputation` row.\n\n' +
				`A player may give ${DAILY_CHEER_CREDIT} cheers per day. The credit refills lazily: ` +
				'the first cheer opens a 24-hour window, and the first cheer after that window has ' +
				'passed starts a fresh one at full credit — so a player who spends all day refills ' +
				'24h after their FIRST cheer, not their last.\n\n' +
				'The cheered player gets a durable `MessageReceived` frame carrying a Message of ' +
				'type 50 (`PlayerCheer`) — 51 (`PlayerCheerAnonymous`, sender 0) when `Anonymous` — ' +
				'with `Data` = the category. That message is what plays the cheer on their ' +
				'client; the `ReputationUpdate` frames below only refresh the numbers.\n\n' +
				'A cheer is played in front of people, so the `ReputationUpdate` frame naming the ' +
				'cheered player goes to EVERYONE in the room instance the caller is standing in, ' +
				'not just the two of them. The cheered player gets it durably (their counters ' +
				'really moved); the rest of the room gets it only if they are connected, since ' +
				'the effect belongs to the moment. The caller gets a second frame of their own ' +
				'because their `CheerCredit` moved and the response body does not carry it.\n\n' +
				'`Anonymous` swaps the message for its anonymous twin (type 51, sender 0) and ' +
				'nothing else — the counters move the same either way.\n\n' +
				'The audience comes from the caller’s live presence, not from `RoomId`, which is ' +
				'accepted and unused: a client cannot aim its effect at a room it is not in. ' +
				'Neither field is stored — this keeps counters, not a log of individual cheers.\n\n' +
				'Refusals (no credit left, an unknown category, cheering yourself) answer 200 with ' +
				'`{ Success: false, Message }` rather than an error status — the client shows the ' +
				'message.',
			security: AUTHED,
			requestBody: form(CheerPlayerRequest, 'The cheer'),
			responses: {
				200: json(
					CheerPlayerResponse,
					'`{ Success: true, Message: null }` — see above for refusals'
				),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const fromId = await authedId(c)
			if (fromId === null) return unauthorized(c)

			const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
			const toId = asInt(formField(body, c, 'PlayerIdTo'))
			if (toId === null) return cheerResult(c, 'PlayerIdTo is required')
			if (toId === fromId) return cheerResult(c, 'You cannot cheer yourself')

			// Validated BEFORE the credit is spent: a category we can't count would otherwise
			// take a cheer off the caller and give nothing to anyone.
			const category = asInt(formField(body, c, 'CheerCategory'))
			if (category === null || !isCheerCategory(category)) {
				return cheerResult(c, 'CheerCategory is not a cheer category')
			}

			const remaining = await spendCheerCredit(c.env.DB, fromId)
			if (remaining === null) return cheerResult(c, 'You are out of cheers for today')

			const cheered = await addCheer(c.env.DB, toId, category)

			// The frame that PLAYS the cheer on the cheered player's client — a Message of
			// type PlayerCheer (or its anonymous twin). `ReputationUpdate` alone moves the
			// numbers and shows nothing.
			await pushCheerMessage(c, fromId, toId, category, asBool(formField(body, c, 'Anonymous')))

			// The frame the room sees: the cheered player's record, so everyone's copy of
			// their counters moves. It is ABOUT them — `AccountId` is theirs — but goes to
			// everyone standing there.
			const frame = reputationFrame(cheered)

			// The audience is read from the GIVER's live presence, not from the body's
			// `RoomId` — a client that lied about the room would otherwise play its effect in
			// someone else's. A cheer given outside a room instance (from a profile screen)
			// simply has no audience.
			const presence = await getPresence<{ roomInstanceId?: number }>(c.env.DB, fromId)
			const instanceId = presence?.roomInstance?.roomInstanceId
			const audience =
				instanceId === undefined
					? []
					: (await getPlayerIdsInInstance(c.env.DB, instanceId)).filter((id) => id !== toId)

			// The cheered player is deliberately not in that list: for them this is a real
			// change to their own record, so they get it durably and get it whether or not
			// they were in the room — the room gets a copy that expires with the moment.
			await pushReputation(c, toId, frame)
			await pushReputationToRoom(c, audience, frame)

			// The caller's own record, with the credit the spend just resolved rather than a
			// re-read — a cheer they fired off in parallel must not make this frame report a
			// credit they no longer have.
			await pushReputation(
				c,
				fromId,
				reputationFrame({ ...(await getReputation(c.env.DB, fromId)), CheerCredit: remaining })
			)

			return cheerResult(c)
		}
	)
	// Pinning a cheer to the caller's own profile: the badge the client shows next to
	// their name, read back as `SelectedCheer` on the reputation DTO.
	.post(
		'/api/PlayerCheer/v1/SetSelectedCheer',
		describeRoute({
			tags: ['Progression'],
			summary: 'Pin a cheer to your profile',
			description:
				'Stores `CheerCategory` as the caller’s `SelectedCheer` (-1 `None` unpins, read ' +
				'back as 0) and pushes them a `ReputationUpdate` so a second device catches up. ' +
				'Same `{ Success, Message }` reply as the cheer.',
			security: AUTHED,
			requestBody: form(SetSelectedCheerRequest, 'The category to pin'),
			responses: {
				200: json(CheerPlayerResponse, '`{ Success: true, Message: null }`'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
			const category = asInt(formField(body, c, 'CheerCategory'))
			if (category === null || !(category === CheerCategory.None || isCheerCategory(category))) {
				return cheerResult(c, 'CheerCategory is not a cheer category')
			}

			const reputation = await setSelectedCheer(c.env.DB, id, category)
			const frame = reputationFrame(reputation)
			// Self (durable) + everyone online (ephemeral broadcast): the pinned
			// badge shows next to their name on other clients too, instantly.
			await Promise.all([
				pushReputation(c, id, frame),
				c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
					.broadcast(NotificationType.ReputationUpdate, { ...frame })
					.catch(() => undefined),
			])
			return cheerResult(c)
		}
	)
	.post(
		'/api/players/v1/progression/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Progressions in bulk (v1)',
			description:
				'One stored progression per requested id, in request order. Missing rows default to ' +
				'level 1 / 0 XP so every profile card receives a value.',
			requestBody: BULK_ID_BODY,
			responses: { 200: json(ProgressionDto.array(), 'One progression per requested id') },
		}),
		async (c) => bulkProgressions(c, await parseFormIds(c))
	)
	// v2 is identical to v1 — same form-id parse + stored progression query.
	.post(
		'/api/players/v2/progression/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Progressions in bulk (v2)',
			description: 'Identical to v1 — same ids in, same stored progression values out.',
			requestBody: BULK_ID_BODY,
			responses: { 200: json(ProgressionDto.array(), 'One progression per requested id') },
		}),
		async (c) => bulkProgressions(c, await parseFormIds(c))
	)
	// The 2023 client calls this as a GET with repeated `id` query params.
	// Return a default progression per requested id.
	.get(
		'/api/players/v2/progression/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Progressions in bulk (GET form)',
			description:
				'What the 2023 client sends. Unlike the POST forms this one does answer — one ' +
				'progression per requested id, in request order, defaulting to level 1 / 0 XP for ' +
				'ids that have earned nothing.',
			parameters: BULK_ID_QUERY,
			responses: { 200: json(ProgressionDto.array(), 'One progression per requested id') },
		}),
		async (c) => bulkProgressions(c, queryIds(c))
	)
	.post(
		'/api/v1/progression/bulk',
		describeRoute({
			tags: ['Progression'],
			summary: 'Progressions in bulk (unversioned path)',
			description:
				'An older unversioned path some client builds still call. Returns the same stored ' +
				'progression values as the versioned POST forms.',
			requestBody: BULK_ID_BODY,
			responses: { 200: json(ProgressionDto.array(), 'One progression per requested id') },
		}),
		async (c) => bulkProgressions(c, await parseFormIds(c))
	)

	// Limited-time progression event: REMOVED (owner mandate). /active answers
	// the scalar 0 ("none active" — returning [] throws in the 2026 client's
	// integer formatter), so the client builds no limited-time challenges tab;
	// Daily (objectives) and Weekly (econ rotation) remain. The event/record
	// routes below stay only so a stale client holding a cached event id gets
	// a well-formed answer instead of an error surface. Reward tiers at
	// 40/80/120 XP (the client's 0/120 goal): with `Rewards: []` the client
	// read collected(0) >= tiers(0) and showed "Congratulations, completed"
	// at 0 XP with blank reward boxes. Tier DTO shape was never captured, so
	// each tier carries every plausible field name; unknown fields are
	// ignored by the client's parser.
	.get(
		'/api/progressionEvents/active',
		describeRoute({
			tags: ['Progression'],
			summary: 'Active progression event id',
			description: 'No limited-time event (removed); 0 = none active. Weekly challenges remain in econ.',
			responses: { 200: json(BareInteger, 'The active event id') },
		}),
		(c) => c.json(0) // limited-time events removed; 0 = no active event
	)
	.get(
		'/api/progressionEvents/event/:eventId{[0-9]+}',
		describeRoute({
			tags: ['Progression'],
			summary: 'Progression event',
			responses: { 200: json(JsonObject, 'The event, with its weekly window') },
		}),
		(c) => {
			const event = progressionEventById(Number(c.req.param('eventId')))
			// Immutable per id within its week; let any client/edge cache
			// that honours Cache-Control stop re-asking.
			c.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
			return c.json({
				ProgressionEventId: event.id,
				Name: event.name,
				Rewards: [40, 80, 120].map((requiredXp, i) => ({
					ProgressionEventRewardId: event.id * 10 + i + 1,
					RewardId: event.id * 10 + i + 1,
					ProgressionEventId: event.id,
					RequiredXp: requiredXp,
					XpRequired: requiredXp,
					RequiredProgress: requiredXp,
					ProgressRequired: requiredXp,
					ImageName: 'GoldenTrophy.jpg',
					RewardImageName: 'GoldenTrophy.jpg',
					GiftDropId: null,
					IsPremium: false,
					IsBonus: false,
				})),
				KeepsakeRoomLists: [],
				StartTime: event.start.toISOString(),
				EndTime: event.end.toISOString(),
				CollectionEndTime: event.end.toISOString(),
				UsesBoost: false,
				BoostDailyGameplayMinutesLimit: 0,
				BoostXpMultiplier: 1,
				PurchasableXpBoostId: null,
				ActiveExperiment: null,
				ChallengesIconImageName: 'GoldenTrophy.jpg',
				RewardsPipImageName: 'GoldenTrophy.jpg',
				EventInfoImageName: 'GoldenTrophy.jpg',
				EventLeaderboardId: null,
			})
		}
	)
	.get(
		'/api/progressionEvents/record/:eventId{[0-9]+}',
		describeRoute({
			tags: ['Progression'],
			summary: 'The player’s record for a progression event',
			security: AUTHED,
			responses: { 200: json(JsonObject, 'XP earned inside the event window'), 401: UNAUTHORIZED_RESPONSE },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const event = progressionEventById(Number(c.req.param('eventId')))
			// A non-event id (0 = removed) has no XP record; answering 0
			// without the D1 SUM also removes the per-flood-request query.
			// private max-age lets a cache-honouring client throttle itself.
			c.header('Cache-Control', 'private, max-age=60')
			const row = event.id < EVENT_ID_BASE ? null : await c.env.DB.prepare(
				`SELECT COALESCE(SUM(xp_delta), 0) AS total FROM xp_history
				 WHERE account_id = ?1 AND created_at >= ?2 AND created_at < ?3`
			)
				.bind(id, event.start.toISOString().replace('T', ' ').slice(0, 19), event.end.toISOString().replace('T', ' ').slice(0, 19))
				.first<{ total: number }>()
				.catch(() => null)
			const xp = row?.total ?? 0
			return c.json({
				AccountId: id,
				ProgressionEventId: event.id,
				Xp: xp,
				GameMinutesToday: 0,
				// Tiers reached (40/80/120) — never "all collected" below 120 XP.
				RewardsCollected: [40, 80, 120].filter((t) => xp >= t).length,
				BonusRewardsCollected: 0,
				XpBoostLastPurchasedAt: null,
				PremiumRewardsCollected: 0,
				LimitedRewardCollectionState: 0,
			})
		}
	)
	.get(
		'/api/progressionEvents/:eventId{[0-9]+}/xpboosts',
		describeRoute({
			tags: ['Progression'],
			summary: 'XP boosts on sale for an event (none)',
			responses: { 200: json(JsonArray, 'Empty list') },
		}),
		(c) => c.json([])
	)
	.get(
		'/api/purchasableXpBoosts/activations',
		describeRoute({
			tags: ['Progression'],
			summary: 'The player’s active XP boosts (none)',
			responses: { 200: json(JsonArray, 'Empty list') },
		}),
		(c) => c.json([])
	)
// redeploy trigger
