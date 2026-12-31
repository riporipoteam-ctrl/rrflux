import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	clearHomeClub,
	ClubJoinability,
	ClubMembershipType,
	ClubVisibility,
	countClubsByCreator,
	createClub,
	createNotification,
	createClubAnnouncement,
	deleteClubAnnouncement,
	deleteClub,
	getAccount,
	getClub,
	getClubAnnouncement,
	getClubAnnouncementReadState,
	getClubAnnouncements,
	getClubsWithUnreadAnnouncements,
	markClubAnnouncementRead,
	getClubDetails,
	getClubMembers,
	getClubsByCreator,
	getClubsByMember,
	getHomeClub,
	getMembership,
	MessageType,
	glyphLength,
	joinClub,
	leaveClub,
	MAX_ADDITIONAL_IMAGES,
	MAX_CLUB_DESCRIPTION_LENGTH,
	MAX_CLUB_NAME_LENGTH,
	requestToJoinClub,
	searchClubs,
	setClubAdditionalImage,
	setHomeClub,
	setMemberType,
	updateClub,
} from '@repo/domain'
import {
	intVar,
	logger,
	withCleanSpec,
	withNotFound,
	withOnError,
	withPublicEdgeCache,
} from '@repo/hono-helpers'
import { validateAndGetAccountId, cachedSecret } from '@repo/jwt'

// The notifications hub is the `notify` worker's DO (see the `accounts` worker's
// `pushAccountUpdate`, mirrored here). Imported rather than copied so the wire
// names stay in sync with the client's decoder.
import { NotificationType } from '../../notify/src/notification-types'
import type { Account } from '@repo/domain'

import {
	AnnouncementIdEnvelope,
	AnnouncementRequest,
	AUTHED,
	CategoryTags,
	ChatDisabledResponse,
	ClubAnnouncementsEnvelope,
	ClubAnnouncementDto,
	ClubDetailsDto,
	ClubDetailsEnvelope,
	ClubDto,
	ClubEnvelope,
	ClubhouseRequest,
	ClubMembersEnvelope,
	ClubSearchResponse,
	CreateClubRequest,
	EmptyObject,
	ErrorEnvelope,
	form,
	HomeClubRequest,
	ImageNameRequest,
	InviteMemberRequest,
	json,
	JsonArray,
	MinLevelRequest,
	ModifyClubRequest,
	NullEnvelope,
	SubscriberCountResponse,
	SubscriptionDetailsResponse,
	UNAUTHORIZED_RESPONSE,
} from './openapi'

import type { Context } from 'hono'
import type { App } from './context'

/**
 * Clubs Worker. Hosts the club endpoints the game client calls on the `clubs` host:
 * club creation and editing, membership (join / ask-to-join / leave / ban tiers),
 * search, announcements, the club gallery, a club's clubhouse room, and each player's
 * home club. Everything is D1-backed (the shared `recflare` database); the
 * `/subscription/*` routes are stubs, since there are no subscription clubs yet.
 *
 * Auth-gated routes validate the Bearer JWT issued by the `auth` worker.
 */

/** The `clubId` path parameter, shared by every per-club route. */
const CLUB_ID_PARAM = {
	name: 'clubId',
	in: 'path',
	required: true,
	description: 'The club’s id (digits only — a non-numeric id doesn’t match the route)',
	schema: { type: 'string' },
} as const

/** The `announcementId` path parameter for the per-announcement routes. */
const ANNOUNCEMENT_ID_PARAM = {
	name: 'announcementId',
	in: 'path',
	required: true,
	description: 'The announcement’s id (digits only)',
	schema: { type: 'string' },
} as const

/**
 * Resolve the account id from a Bearer token. Returns `null` when the header is
 * missing, the token is invalid, or the `sub` claim isn't an integer.
 */
/**
 * Answer to a Subscribe/Unsubscribe press (2026-12-08). The client updates the profile
 * button from this response, so it carries the fresh CreatorClubSubscriptionDTO
 * (AccountId, ClubId, SubscriberCount) plus the new state, with the old
 * `{success,error,value}` envelope kept for older callers. No caching anywhere.
 *
 * The response alone does NOT refresh the profile in the 2026 client (take-12:
 * after an unsubscribe the button still read "Unsubscribe" and the count still
 * read 1 until the profile was re-opened). So the write also pushes an
 * `AccountUpdate` through the notifications hub — the same frame the `accounts`
 * worker sends after a profile change — and every client looking at that
 * creator's profile redraws the button and count live. Best-effort: the
 * subscription has already committed, so a hub hiccup must not fail the request.
 */
async function subscriptionResult(
	c: Context<App>,
	subscriberId: number,
	accountId: number,
	isSubscribed: boolean
) {
	const subscriberCount = await countSubscribers(c, accountId)
	const membershipType = isSubscribed ? ClubMembershipType.Member : ClubMembershipType.None
	// The full caller state in the client's own PascalCase spellings, not just
	// camelCase: a response-driven button reads IsSubscribed/MembershipType and
	// previously found neither, so it kept the pre-press label until re-entry
	// even though the write (and the push below) had landed.
	const dto = {
		AccountId: accountId,
		CreatorAccountId: accountId,
		ClubId: accountId,
		SubscriberCount: subscriberCount,
		IsSubscribed: isSubscribed,
		MembershipType: membershipType,
		MyMembershipType: membershipType,
	}
	await pushSubscriptionUpdate(c, subscriberId, accountId, isSubscribed, subscriberCount)
	c.header('Cache-Control', 'no-store')
	return c.json({
		success: true,
		error: '',
		value: dto,
		...dto,
		accountId,
		clubId: accountId,
		subscriberCount,
		isSubscribed,
	})
}

/** The notifications hub is a single global DO instance (see the `notify` worker). */
const HUB_INSTANCE = 'global'

/**
 * Project a stored account into the public account DTO — the client's camelCase
 * shape, mirroring the `accounts` worker's `toAccountDto` (the same DTO rides
 * the `AccountUpdate` hub frame there, verified live). Rows stored before the
 * banner/emoji fields existed have neither key — always emit them as "".
 */
function toSubscriptionAccountDto(account: Account) {
	return {
		accountId: account.accountId,
		username: account.username,
		displayName: account.displayName,
		profileImage: account.profileImage,
		bannerImage: account.bannerImage ?? '',
		displayEmoji: account.displayEmoji ?? '',
		isJunior: account.isJunior,
		isDeveloper: account.isDeveloper === true,
		isModerator: account.isModerator === true,
		isVerified: account.isVerified === true,
		platforms: account.platforms,
		personalPronouns: account.personalPronouns,
		identityFlags: account.identityFlags,
		createdAt: account.createdAt,
	}
}

/**
 * Project a stored account into the private self DTO — the public DTO plus
 * owner-only fields, mirroring the `accounts` worker's `toSelfAccountDto`
 * (the same DTO rides the `SelfAccountUpdate` hub frame there, verified live).
 * `juniorState`/`parentAccountId` are omitted: the stored Account has no such
 * fields, and emitting them as null makes the client's enum parser throw.
 * An unset `email` is `""`, never null — the hub drops null values from `Msg`,
 * so a null email would vanish from the frame entirely.
 */
function toSelfSubscriptionAccountDto(account: Account) {
	return {
		...toSubscriptionAccountDto(account),
		email: account.email ?? '',
		// The game client needs this to be set; see the `accounts` worker.
		birthday: '1904-01-01T00:00:00.000Z',
		availableUsernameChanges: account.availableUsernameChanges ?? 3,
	}
}

/**
 * Push the notifications that follow a subscribe/unsubscribe, so the creator's
 * profile redraws its Subscribe button and subscriber count live. The creator
 * gets an `AccountUpdate`, and the subscriber — who is looking at the profile —
 * gets both an `AccountUpdate` for the creator AND a `SelfAccountUpdate` for
 * their own account, plus a broadcast to every connected client. Take-15
 * proved `AccountUpdate` alone does not move the viewed profile: the viewing
 * client re-reads its own subscription state from the self frame, so without
 * it the button and count stay stale. Mirrors the `accounts` worker's
 * `pushAccountUpdate`. Best-effort: failures are logged and swallowed, since
 * the subscription row has already committed.
 */
async function pushSubscriptionUpdate(
	c: Context<App>,
	subscriberId: number,
	targetId: number,
	isSubscribed: boolean,
	subscriberCount?: number
): Promise<void> {
	try {
		const [target, subscriber] = await Promise.all([
			getAccount(c.env.DB, targetId),
			getAccount(c.env.DB, subscriberId),
		])
		if (target === null) return
		const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
		const count = subscriberCount ?? (await countSubscribers(c, targetId))
		// SubscriberCount rides the account frames too: the viewed profile's count
		// has nowhere else to update from — AccountUpdate's DTO has no count field,
		// so a handler redrawing from the frame alone kept the old number.
		const publicDto = {
			...toSubscriptionAccountDto(target),
			subscriberCount: count,
			SubscriberCount: count,
		}
		const membershipType = isSubscribed ? ClubMembershipType.Member : ClubMembershipType.None
		await Promise.all([
			// The exact channels the client dispatches subscription state on. AccountUpdate
			// alone left the viewed profile stale until re-open (2026-12-24 report):
			// CreatorClubSubscriptionUpdate carries the caller's new membership of the
			// creator's subscription club, ClubMembershipUpdate the same for club UI.
			// IsSubscribed/SubscriberCount are additive (unknown Msg fields are
			// dropped by the client decoder) for handlers that read them by name.
			hub.notifyPlayer(subscriberId, NotificationType.CreatorClubSubscriptionUpdate, {
				CreatorAccountId: targetId,
				ClubId: targetId,
				MembershipType: membershipType,
				IsSubscribed: isSubscribed,
				SubscriberCount: count,
			}),
			hub.notifyPlayer(subscriberId, NotificationType.ClubMembershipUpdate, {
				ClubId: targetId,
				MembershipType: membershipType,
				IsSubscribed: isSubscribed,
				SubscriberCount: count,
			}),
			hub.notifyPlayer(targetId, NotificationType.SubscriptionUpdateProfile, publicDto),
			hub.notifyPlayer(subscriberId, NotificationType.SubscriptionUpdateProfile, publicDto),
			subscriber !== null
				? hub.notifyPlayer(
						subscriberId,
						NotificationType.SubscriptionUpdateSelfProfile,
						toSelfSubscriptionAccountDto(subscriber)
					)
				: Promise.resolve(),
			hub.broadcast(NotificationType.SubscriptionUpdateProfile, publicDto),
		])
	} catch (err) {
		logger.error('failed to push subscription update notifications', {
			subscriberId,
			targetId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Store and push the club-invite MESSAGE (ClubMemberInvited 200 /
 * ClubModeratorInvited 201 / ClubCoownerInvited 202 by tier) — the entry the
 * invited player's notifications page lists. The ClubMembershipUpdate frame
 * alone only refreshed club UI; nothing ever landed in their inbox, so a club
 * invite was invisible there. `Data` carries the club id as a string (the
 * Message model has no ClubId field). Best-effort: the membership write has
 * already committed, so a store/push failure is logged, never fatal.
 */
async function pushClubInviteMessage(
	c: Context<App>,
	fromAccountId: number,
	toAccountId: number,
	clubId: number,
	membershipType: number
): Promise<void> {
	const type =
		membershipType >= ClubMembershipType.Coowner
			? MessageType.ClubCoownerInvited
			: membershipType >= ClubMembershipType.Moderator
				? MessageType.ClubModeratorInvited
				: MessageType.ClubMemberInvited
	try {
		const stored = await createNotification(c.env.DB, {
			FromPlayerId: fromAccountId,
			ToPlayerId: toAccountId,
			Type: type,
			Data: String(clubId),
		})
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			toAccountId,
			NotificationType.MessageReceived,
			{ ...stored }
		)
	} catch (err) {
		logger.error('failed to store/push club invite message', {
			clubId,
			toAccountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push ClubMembershipUpdate after a club membership write (join/leave/invite/
 * request). These routes answered with the details envelope but pushed nothing,
 * so any other open view of the club — and the acting player's own club page
 * when it renders from the membership cache — kept the old Join/Leave button
 * until re-entry. Best-effort like the subscription push.
 */
async function pushClubMembership(
	c: Context<App>,
	accountId: number,
	clubId: number,
	membershipType: number
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.ClubMembershipUpdate,
			{ ClubId: clubId, MembershipType: membershipType }
		)
	} catch (err) {
		logger.error('failed to push club membership update', {
			accountId,
			clubId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/** Subscribers of an account from `player_subscription` (shared with the api worker). 0 on any error. */
async function countSubscribers(c: Context<App>, accountId: number): Promise<number> {
	try {
		const row = await c.env.DB.prepare(
			'SELECT COUNT(*) AS n FROM player_subscription WHERE subscribed_to_id = ?1'
		)
			.bind(accountId)
			.first<{ n: number }>()
		return row?.n ?? 0
	} catch {
		return 0
	}
}

async function authedId(c: Context<App>): Promise<number | null> {
	let memo = c.get('authedIdMemo')
	if (!memo) {
		memo = (async () => validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))()
		c.set('authedIdMemo', memo)
	}
	return memo
}

/**
 * How many clubs one account may create, when the `MAX_CLUBS_PER_ACCOUNT` var is
 * unset. Counts the clubs the account created (subscription clubs excluded — those
 * aren't made by hand). Setting the var to 0 lifts the cap entirely. Existing clubs
 * are never touched: lowering the cap just stops new ones.
 */
const DEFAULT_MAX_CLUBS_PER_ACCOUNT = 10


/**
 * The tiers `members/invite` may grant — the real member roles only. Creator (100) is
 * excluded so an invite can't mint a second owner, and the pending/none/banned states
 * aren't something you "invite" someone to.
 */
const INVITABLE_TIERS: ReadonlySet<number> = new Set([
	ClubMembershipType.Member,
	ClubMembershipType.Moderator,
	ClubMembershipType.Coowner,
])

/** The punctuation a club name may use, on top of letters and digits. */
const ALLOWED_NAME_PUNCTUATION = new Set(` .,'!?-_&()#@:+`)

/**
 * Club names are letters (any Latin script), digits, and basic punctuation — the
 * reference's IsValidName. Anything else (emoji, other scripts, control chars) is
 * rejected rather than stored.
 */
function isValidClubName(name: string): boolean {
	return [...name.normalize('NFC')].every(
		(ch) => /\p{Script=Latin}|\p{Nd}/u.test(ch) || ALLOWED_NAME_PUNCTUATION.has(ch)
	)
}

/** A rejected club action: the same envelope as success, carrying the message. */
function clubError(c: Context<App>, message: string) {
	return c.json({ error: message, success: false, value: null }, 400)
}

/**
 * The client sends enums by *name* (`visibility=Public`, `joinability=Open`), not by
 * number — though the numbers are accepted too. An unrecognized value is undefined,
 * and leaves the field unchanged rather than resetting it.
 */
function parseVisibility(value: string | undefined): number | undefined {
	switch (value?.trim().toLowerCase()) {
		case 'private':
		case '0':
			return ClubVisibility.Private
		case 'public':
		case '1':
			return ClubVisibility.Public
		default:
			return undefined
	}
}

function parseJoinability(value: string | undefined): number | undefined {
	switch (value?.trim().toLowerCase().replace(/_/g, '')) {
		case 'open':
		case '0':
			return ClubJoinability.Open
		case 'inviteonly':
		case '1':
			return ClubJoinability.InviteOnly
		// The client calls this AskToJoin; the reference parses it as RequestToJoin.
		case 'asktojoin':
		case 'requesttojoin':
		case '2':
			return ClubJoinability.AskToJoin
		default:
			return undefined
	}
}

/** Form booleans arrive as `True`/`false`/`1`/`yes`. */
function parseFormBool(value: string | undefined): boolean | undefined {
	switch (value?.trim().toLowerCase()) {
		case 'true':
		case '1':
		case 'yes':
			return true
		case 'false':
		case '0':
		case 'no':
			return false
		default:
			return undefined
	}
}

const app: Hono<App> = new Hono<App>()
	.use(
		'*',
		// middleware
		(c, next) =>
			useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
	)

	// Public club browse/members reads declare Cache-Control: public, but a
	// Worker response is not shared-cached unless the worker uses the Cache
	// API — without this every club-page open rebuilt the answer from D1.
	// Shared key + background refresh at the declared lifetime; private and
	// no-store responses are never stored.
	.use(
		'*',
		withPublicEdgeCache({
			fetchSelf: (request, env, ctx) => app.fetch(request, env as never, ctx as never),
		})
	)
	// Subscription state is caller-dependent (am I subscribed, counts after my own
	// press): never let the client/edge cache it, or the profile button reads stale
	// until the page is left and re-entered.
	.use('/subscription/*', async (c, next) => {
		await next()
		c.res.headers.set('Cache-Control', 'private, no-store, max-age=0')
	})

	.onError(withOnError())
	.notFound(withNotFound())

	// The player's home club — the one whose clubhouse they spawn into, stored on their
	// account. Auth-gated. 404 when they have no home club, the club is gone, or it has
	// no clubhouse room: the client expects a 404 for "no home club" and errors on an
	// empty object. Returns the bare club (not the envelope), as the reference does.
	.get(
		'/club/home/me',
		describeRoute({
			tags: ['Home club'],
			summary: 'The player’s home club',
			description: [
				'The club whose clubhouse the player spawns into (a field on their account row).',
				'404 when they have no home club, the club is gone, or it has no clubhouse room —',
				'the client expects a 404 for “no home club” and errors on an empty object. Returns',
				'the bare club, not the envelope, as the reference does.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(ClubDto, 'The player’s home club'),
				401: UNAUTHORIZED_RESPONSE,
				404: { description: 'No home club, or it has no clubhouse room' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)
			const club = await getHomeClub(c.env.DB, id)
			return club === null ? c.notFound() : c.json(club)
		}
	)

	// Set the player's home club (`clubId` form field). They must be a member of it —
	// you can't make a club you don't belong to your home. Answers the envelope.
	.put(
		'/club/home/me',
		describeRoute({
			tags: ['Home club'],
			summary: 'Set the player’s home club',
			description: [
				'Points the player’s home club at the posted `clubId`. They must already be a member',
				'of it — you can’t make a club you don’t belong to your home. Answers the envelope',
				'carrying the bare club.',
			].join(' '),
			security: AUTHED,
			requestBody: form(HomeClubRequest, 'The club to make home'),
			responses: {
				200: json(ClubEnvelope, 'The envelope carrying the new home club'),
				400: json(ErrorEnvelope, 'Missing, non-numeric or zero clubId'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'The caller isn’t a member of that club'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const key = Object.keys(body).find((k) => k.toLowerCase() === 'clubid')
			const clubId = Number.parseInt(
				typeof body[key ?? ''] === 'string' ? String(body[key ?? '']) : '',
				10
			)
			if (Number.isNaN(clubId) || clubId === 0) return clubError(c, 'Invalid clubId.')

			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()

			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Member) {
				return c.json(
					{ error: 'You are not a member of that club.', success: false, value: null },
					403
				)
			}

			await setHomeClub(c.env.DB, id, clubId)
			return c.json({ error: '', success: true, value: club })
		}
	)

	// Clear the player's home club — they spawn into the default hub again instead of a
	// clubhouse. No body, idempotent (clearing when there's none set is a no-op, not a
	// 404), and it doesn't touch their membership of the club. The envelope's value is
	// null because there's no home club left to describe; GET goes back to 404ing.
	.delete(
		'/club/home/me',
		describeRoute({
			tags: ['Home club'],
			summary: 'Clear the player’s home club',
			description: [
				'The player spawns into the default hub again instead of a clubhouse. No body,',
				'idempotent (clearing when none is set is a no-op, not a 404), and it doesn’t touch',
				'their membership of the club. The envelope’s `value` is null because there’s no home',
				'club left to describe; GET goes back to 404ing.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(NullEnvelope, 'Cleared (value null)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)
			await clearHomeClub(c.env.DB, id)
			return c.json({ error: '', success: true, value: null })
		}
	)

	// A real Rec Room client endpoint with no backing implementation yet. The
	// client calls it on the clubs host at /subscription/mine/member (no /club
	// prefix) and sends no auth header, so it isn't gated. Returns an empty
	// array = no club subscription memberships (the client chokes on null).
	.get(
		'/subscription/mine/member',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'The caller’s club-subscription memberships',
			description: [
				'A real client endpoint with no backing implementation yet. The client calls it on',
				'the clubs host at `/subscription/mine/member` (no `/club` prefix) and sends no auth',
				'header, so it isn’t gated. Always `[]` — no subscription memberships (the client',
				'chokes on null).',
			].join(' '),
			responses: { 200: json(JsonArray, 'The creators the caller subscribes to') },
		}),
		async (c) => {
			// Each creator's subscription "club" is keyed by the creator's own account id
			// (see /subscription/details/:accountId), so membership = a player_subscription row.
			// The client uses this list to show "Subscribed"/"Unsubscribe" on profiles.
			const id = await authedId(c).catch(() => null)
			if (id === null) return c.json([])
			const rows = await c.env.DB.prepare(
				`SELECT s.subscribed_to_id AS a,
					(SELECT COUNT(*) FROM player_subscription x WHERE x.subscribed_to_id = s.subscribed_to_id) AS n
				FROM player_subscription s WHERE s.subscriber_id = ?1`
			)
				.bind(id)
				.all<{ a: number; n: number }>()
			const mine = (rows.results ?? []).map((r) => ({
				AccountId: r.a,
				ClubId: r.a,
				SubscriberCount: r.n,
				MembershipType: ClubMembershipType.Member,
				MyMembershipType: ClubMembershipType.Member,
			}))
			// Own subscription club: caller is its Creator — without this row the
			// client greys out New Announcement / Subscribers on own profile.
			if (!mine.some((r) => r.AccountId === id)) {
				mine.push({
					AccountId: id,
					ClubId: id,
					SubscriberCount: await countSubscribers(c, id),
					MembershipType: ClubMembershipType.Creator,
					MyMembershipType: ClubMembershipType.Creator,
				})
			}
			return c.json(mine)
		}
	)

	// Subscription details for an account (numeric id) — simulated: no club, no subs.
	.get(
		'/subscription/details/:accountId{[0-9]+}',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Subscription details for an account',
			description: 'Simulated — no subscription club, no subscribers.',
			parameters: [
				{
					name: 'accountId',
					in: 'path',
					required: true,
					description: 'Account id (digits only)',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(SubscriptionDetailsResponse, 'Zeroed subscription details') },
		}),
		async (c) => {
			const accountId = Number.parseInt(c.req.param('accountId'), 10)
			// ClubId is the creator's own account id: a non-zero id tells the client the
			// creator has a subscription it can join, and it matches /subscription/mine/member.
			const subscriberCount = await countSubscribers(c, accountId)
			const id = await authedId(c).catch(() => null)
			const isSubscribed =
				id !== null &&
				(await c.env.DB.prepare(
					'SELECT 1 AS v FROM player_subscription WHERE subscriber_id = ?1 AND subscribed_to_id = ?2'
				)
					.bind(id, accountId)
					.first<{ v: number }>()) !== null
			// Both casings: the 2026 client DTOs are PascalCase elsewhere;
			// camelCase-only left subscriber UI reading defaults (0/false).
			return c.json({
				accountId,
				clubId: accountId,
				subscriberCount,
				isSubscribed,
				AccountId: accountId,
				ClubId: accountId,
				SubscriberCount: subscriberCount,
				IsSubscribed: isSubscribed,
				MembershipType:
					id === accountId
						? ClubMembershipType.Creator
						: isSubscribed
							? ClubMembershipType.Member
							: ClubMembershipType.None,
				MyMembershipType:
					id === accountId
						? ClubMembershipType.Creator
						: isSubscribed
							? ClubMembershipType.Member
							: ClubMembershipType.None,
				IsCreator: id === accountId,
			})
		}
	)

	// Details for a named subscription (e.g. `rrplus`). The client deserializes this
	// into an object, so it must return `{}` (not `[]`).
	.get(
		'/subscription/details/:subscription',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Details for a named subscription',
			description: [
				'A named subscription (e.g. `rrplus`). The client deserializes this into an object,',
				'so it must return `{}` — not `[]`.',
			].join(' '),
			parameters: [
				{
					name: 'subscription',
					in: 'path',
					required: true,
					description: 'The subscription name, e.g. `rrplus`',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(EmptyObject, 'Always an empty object') },
		}),
		(c) => c.json({})
	)

	// Subscriber count for an account. No club subscriptions yet → 0.
	.get(
		'/subscription/subscriberCount/:accountId{[0-9]+}',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Subscriber count for an account',
			description: 'No club subscriptions yet, so this is always 0. A bare JSON integer.',
			parameters: [
				{
					name: 'accountId',
					in: 'path',
					required: true,
					description: 'Account id (digits only)',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(SubscriberCountResponse, 'Subscriber count') },
		}),
		async (c) => c.json(await countSubscribers(c, Number.parseInt(c.req.param('accountId'), 10)))
	)

	// 2026 client profile "Subscribe" button: POST /subscription/:id subscribes, DELETE
	// unsubscribes; /subscription/my/subscriptions + /my/subscribers list account ids.
	// Shares the `player_subscription` table with the api worker's /api/players/v1/:id/subscribe.
	.get(
		'/subscription/my/subscriptions',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Account ids the caller subscribes to',
			responses: { 200: json(JsonArray, 'Account ids') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json([])
			const rows = await c.env.DB.prepare(
				'SELECT subscribed_to_id AS v FROM player_subscription WHERE subscriber_id = ?1'
			)
				.bind(id)
				.all<{ v: number }>()
			return c.json((rows.results ?? []).map((r) => r.v))
		}
	)
	.get(
		'/subscription/my/subscribers',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Account ids subscribed to the caller',
			responses: { 200: json(JsonArray, 'Account ids') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json([])
			const rows = await c.env.DB.prepare(
				'SELECT subscriber_id AS v FROM player_subscription WHERE subscribed_to_id = ?1'
			)
				.bind(id)
				.all<{ v: number }>()
			return c.json((rows.results ?? []).map((r) => r.v))
		}
	)
	.get(
		'/subscription/top/creators',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Most-subscribed creators',
			responses: { 200: json(JsonArray, 'Account ids, most subscribers first') },
		}),
		async (c) => {
			const rows = await c.env.DB.prepare(
				'SELECT subscribed_to_id AS v FROM player_subscription GROUP BY subscribed_to_id ORDER BY COUNT(*) DESC LIMIT 50'
			).all<{ v: number }>()
			return c.json((rows.results ?? []).map((r) => r.v))
		}
	)
	.get(
		'/subscription/top/creators/count',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Number of creators with subscribers',
			responses: { 200: json(SubscriberCountResponse, 'Count') },
		}),
		async (c) => {
			const row = await c.env.DB.prepare(
				'SELECT COUNT(DISTINCT subscribed_to_id) AS n FROM player_subscription'
			).first<{ n: number }>()
			return c.json(row?.n ?? 0)
		}
	)
	// Portfolio subscribers click-through: any player's subscriber/subscription
	// id lists (previously only the caller's own /my/* existed, so tapping
	// "Subscribers" on someone else's portfolio had nowhere to load from).
	.get('/subscription/:accountId{[0-9]+}/subscribers', async (c) => {
		const rows = await c.env.DB.prepare(
			'SELECT subscriber_id AS v FROM player_subscription WHERE subscribed_to_id = ?1'
		)
			.bind(Number.parseInt(c.req.param('accountId'), 10))
			.all<{ v: number }>()
		return c.json((rows.results ?? []).map((r) => r.v))
	})
	.get('/subscription/:accountId{[0-9]+}/subscriptions', async (c) => {
		const rows = await c.env.DB.prepare(
			'SELECT subscribed_to_id AS v FROM player_subscription WHERE subscriber_id = ?1'
		)
			.bind(Number.parseInt(c.req.param('accountId'), 10))
			.all<{ v: number }>()
		return c.json((rows.results ?? []).map((r) => r.v))
	})
	.post(
		'/subscription/:accountId{[0-9]+}',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Subscribe to a player (profile Subscribe button)',
			responses: { 200: json(EmptyObject, 'Subscribed') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json({ success: false, error: 'Unauthorized', value: null }, 401)
			const target = Number.parseInt(c.req.param('accountId'), 10)
			if (target > 0 && target !== id) {
				await c.env.DB.prepare(
					'INSERT OR IGNORE INTO player_subscription (subscriber_id, subscribed_to_id) VALUES (?1, ?2)'
				)
					.bind(id, target)
					.run()
			}
			return subscriptionResult(c, id, target, true)
		}
	)
	.delete(
		'/subscription/:accountId{[0-9]+}',
		describeRoute({
			tags: ['Subscriptions'],
			summary: 'Unsubscribe from a player',
			responses: { 200: json(EmptyObject, 'Unsubscribed') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json({ success: false, error: 'Unauthorized', value: null }, 401)
			await c.env.DB.prepare(
				'DELETE FROM player_subscription WHERE subscriber_id = ?1 AND subscribed_to_id = ?2'
			)
				.bind(id, Number.parseInt(c.req.param('accountId'), 10))
				.run()
			return subscriptionResult(c, id, Number.parseInt(c.req.param('accountId'), 10), false)
		}
	)

	// A club by id (2026-12-06). The profile Subscribe button loads /club/{clubId} where
	// clubId is the creator's account id (subscription club); it was a 404, so Subscribe failed.
	.get('/club/:clubId{[0-9]+}', async (c) => {
		const clubId = Number.parseInt(c.req.param('clubId'), 10)
		const club = await getClub(c.env.DB, clubId)
		const id = await authedId(c).catch(() => null)
		if (club !== null) {
			const details = await getClubDetails(c.env.DB, club, id)
			// MyMembershipType on the bare club too: this is the shape the profile
			// Subscribe/Join button loads, and without the caller's membership on
			// it the button rendered from a default (None) no matter what the
			// push had just told the membership cache.
			return c.json({
				...(details.Club ?? club),
				MembershipType: details.MyMembershipType,
				MyMembershipType: details.MyMembershipType,
			})
		}
		// Subscription club (keyed by the creator's account id, no club row): the
		// caller's membership is their player_subscription row. Omitting it left
		// every refetch of this DTO reading None, so even a correct push was
		// overwritten by the next profile load until leave/re-enter.
		const isSubscribed =
			id !== null &&
			id !== clubId &&
			(await c.env.DB.prepare(
				'SELECT 1 AS v FROM player_subscription WHERE subscriber_id = ?1 AND subscribed_to_id = ?2'
			)
				.bind(id, clubId)
				.first<{ v: number }>()) !== null
		const membershipType =
			id === clubId
				? ClubMembershipType.Creator
				: isSubscribed
					? ClubMembershipType.Member
					: ClubMembershipType.None
		const subscriberCount = await countSubscribers(c, clubId)
		return c.json({
			ClubId: clubId,
			Name: 'Subscription',
			Description: '',
			Category: 'Social',
			Visibility: 1,
			Joinability: 0,
			AllowJuniors: true,
			MainImageName: 'DefaultImgPurple',
			ClubType: 1,
			ClubhouseRoomId: null,
			CreatorAccountId: clubId,
			IsRRO: false,
			MinLevel: 0,
			State: 0,
			MemberCount: subscriberCount,
			SubscriberCount: subscriberCount,
			IsSubscribed: isSubscribed,
			MembershipType: membershipType,
			MyMembershipType: membershipType,
		})
	})
	// Subscribe aliases (2026-12-06): the 2026 profile button may use another path or verb.
	.on(
		['POST', 'PUT'],
		[
			'/subscription/subscribe/:accountId{[0-9]+}',
			'/subscription/:accountId{[0-9]+}/subscribe',
			'/subscriptions/v1/:accountId{[0-9]+}',
			'/subscription/player/:accountId{[0-9]+}',
		],
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json({ success: false, error: 'Unauthorized', value: null }, 401)
			const target = Number.parseInt(c.req.param('accountId') ?? '0', 10)
			if (target > 0 && target !== id) {
				await c.env.DB.prepare(
					'INSERT OR IGNORE INTO player_subscription (subscriber_id, subscribed_to_id) VALUES (?1, ?2)'
				)
					.bind(id, target)
					.run()
			}
			return subscriptionResult(c, id, target, true)
		}
	)
	.on(
		['POST', 'DELETE'],
		[
			'/subscription/unsubscribe/:accountId{[0-9]+}',
			'/subscription/:accountId{[0-9]+}/unsubscribe',
			'/subscriptions/v1/:accountId{[0-9]+}/unsubscribe',
		],
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json({ success: false, error: 'Unauthorized', value: null }, 401)
			await c.env.DB.prepare(
				'DELETE FROM player_subscription WHERE subscriber_id = ?1 AND subscribed_to_id = ?2'
			)
				.bind(id, Number.parseInt(c.req.param('accountId') ?? '0', 10))
				.run()
			return subscriptionResult(c, id, Number.parseInt(c.req.param('accountId') ?? '0', 10), false)
		}
	)

	// The player's clubs that have unread announcements (MyClubsWithUnread-
	// Announcements). Nothing tracks what a player has read yet → nothing is unread.
	.get(
		'/announcements/v2/mine/unread',
		describeRoute({
			tags: ['Announcements'],
			summary: 'The player’s clubs with unread announcements',
			description: [
				'MyClubsWithUnreadAnnouncements. Nothing tracks what a player has read yet, so',
				'nothing is unread → always `[]`.',
			].join(' '),
			responses: { 200: json(JsonArray, 'Club ids with unread announcements') },
		}),
		async (c) => {
			const id = await authedId(c).catch(() => null)
			if (id === null) return c.json([])
			return c.json(await getClubsWithUnreadAnnouncements(c.env.DB, id, false))
		}
	)

	// The same unread lookup over the clubs the player SUBSCRIBES to, rather than the ones
	// they belong to. `sendAnnouncements=true` asks for the announcement bodies alongside
	// the clubs; nothing tracks read state yet, so nothing is unread either way and the
	// flag makes no difference to what we serve.
	.get(
		'/announcements/v2/subscription/mine/unread',
		describeRoute({
			tags: ['Announcements'],
			summary: 'The player’s subscribed clubs with unread announcements',
			description: [
				'The subscription-side counterpart of `/announcements/v2/mine/unread`. Nothing tracks',
				'what a player has read yet, so nothing is unread → always `[]`, whatever',
				'`sendAnnouncements` says.',
			].join(' '),
			parameters: [
				{
					name: 'sendAnnouncements',
					in: 'query',
					required: false,
					description: 'Whether to include the announcement bodies. Ignored — the list is empty.',
					schema: { type: 'boolean' },
				},
			],
			responses: { 200: json(JsonArray, 'Subscribed club ids with unread announcements') },
		}),
		async (c) => {
			const id = await authedId(c).catch(() => null)
			if (id === null) return c.json([])
			return c.json(await getClubsWithUnreadAnnouncements(c.env.DB, id, true))
		}
	)

	// A club's announcements — its noticeboard, newest first. Public. Answers the
	// envelope, with `LastAnnouncementId` the newest one (null when there are none)
	// and `LastReadAnnouncementId` 0: nothing tracks read state yet.
	.get(
		'/announcements/club/:clubId{[0-9]+}',
		describeRoute({
			tags: ['Announcements'],
			summary: 'A club’s announcements',
			description: [
				'The club’s noticeboard, newest first. Public. Answers the envelope, with',
				'`LastAnnouncementId` the newest one (null when there are none) and',
				'`LastReadAnnouncementId` 0 — nothing tracks read state yet. An unknown club simply',
				'has no announcements.',
			].join(' '),
			parameters: [CLUB_ID_PARAM],
			responses: { 200: json(ClubAnnouncementsEnvelope, 'The club’s noticeboard') },
		}),
		async (c) => {
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const viewer = await authedId(c).catch(() => null)
			const [announcements, lastRead] = await Promise.all([
				getClubAnnouncements(c.env.DB, clubId),
				viewer === null ? Promise.resolve(0) : getClubAnnouncementReadState(c.env.DB, clubId, viewer),
			])
			return c.json({
				error: '',
				success: true,
				value: {
					Announcements: announcements,
					ClubId: clubId,
					LastAnnouncementId: announcements[0]?.AnnouncementId ?? null,
					LastReadAnnouncementId: lastRead,
				},
			})
		}
	)

	// Post an announcement to a club. Co-owner or above only. The envelope's value is
	// the new announcement's id.
	.post(
		'/announcements/club/:clubId{[0-9]+}',
		describeRoute({
			tags: ['Announcements'],
			summary: 'Post an announcement to a club',
			description: 'Co-owner or above only. The envelope’s `value` is the new announcement’s id.',
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(AnnouncementRequest, 'The announcement fields'),
			responses: {
				200: json(AnnouncementIdEnvelope, 'The new announcement’s id'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			// Profile announcements post to the player's own subscription club
			// (clubId == accountId), which is synthetic — no club row exists.
			// The owner may always announce there; real clubs need co-owner+.
			if (clubId !== id) {
				const club = await getClub(c.env.DB, clubId)
				if (club === null) return c.notFound()
				const membership = await getMembership(c.env.DB, clubId, id)
				if (membership < ClubMembershipType.Coowner) {
					return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
				}
			}

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const field = (name: string): string | undefined => {
				const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
				const v = key === undefined ? undefined : body[key]
				return typeof v === 'string' ? v : undefined
			}

			const announcementId = await createClubAnnouncement(c.env.DB, clubId, id, {
				title: field('title'),
				body: field('body'),
				imageName: field('imageName'),
				meta: field('meta'),
			})
			return c.json({ error: '', success: true, value: announcementId })
		}
	)

	// One announcement by id. The 2023 client fetches this for the announcement
	// detail view (`announcements/club/{0}/{1}` in its metadata). Public, like the
	// noticeboard list — 404 when the club or the announcement doesn't exist.
	.get(
		'/announcements/club/:clubId{[0-9]+}/:announcementId{[0-9]+}',
		describeRoute({
			tags: ['Announcements'],
			summary: 'One club announcement',
			parameters: [CLUB_ID_PARAM, ANNOUNCEMENT_ID_PARAM],
			responses: {
				200: json(ClubAnnouncementDto, 'The announcement'),
				404: { description: 'No such club or announcement' },
			},
		}),
		async (c) => {
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const announcementId = Number.parseInt(c.req.param('announcementId'), 10)
			const announcement = await getClubAnnouncement(c.env.DB, clubId, announcementId)
			if (announcement === null) return c.notFound()
			return c.json(announcement)
		}
	)

	// Mark an announcement read. Nothing tracks read state yet (the noticeboard
	// answers `LastReadAnnouncementId: 0` for the same reason), so this is a
	// no-op answering success — the client's read-receipt call (`.../{1}/read` in
	// its metadata) must not 404.
	.post(
		'/announcements/club/:clubId{[0-9]+}/:announcementId{[0-9]+}/read',
		describeRoute({
			tags: ['Announcements'],
			summary: 'Mark a club announcement read',
			parameters: [CLUB_ID_PARAM, ANNOUNCEMENT_ID_PARAM],
			security: AUTHED,
			responses: { 200: json(NullEnvelope, 'Marked read') },
		}),
		async (c) => {
			const id = await authedId(c).catch(() => null)
			if (id !== null) {
				const clubId = Number.parseInt(c.req.param('clubId'), 10)
				const announcementId = Number.parseInt(c.req.param('announcementId'), 10)
				await markClubAnnouncementRead(c.env.DB, clubId, id, announcementId)
			}
			return c.json({ error: '', success: true, value: null })
		}
	)

	// Delete an announcement (manage). Owner of own subscription club, or
	// co-owner+ of a real club.
	.delete('/announcements/club/:clubId{[0-9]+}/:announcementId{[0-9]+}', async (c) => {
		const id = await authedId(c)
		if (id === null) return c.body(null, 401)
		const clubId = Number.parseInt(c.req.param('clubId'), 10)
		if (clubId !== id) {
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}
		}
		await deleteClubAnnouncement(
			c.env.DB,
			clubId,
			Number.parseInt(c.req.param('announcementId'), 10)
		)
		return c.json({ error: '', success: true, value: null })
	})

	// The clubs the player is a member of (GetMyMembershipClubs). Reads the caller's
	// memberships from `club_member`. A caller with no valid token has no clubs, so
	// this answers an empty list rather than 401ing — the client shows the "my clubs"
	// shelf either way, and an error there breaks the screen.
	.get(
		'/club/mine/member',
		describeRoute({
			tags: ['Clubs'],
			summary: 'The clubs the player is a member of',
			description: [
				'GetMyMembershipClubs — the caller’s memberships from `club_member`, oldest club',
				'first (pending/denied/banned rows excluded). A caller with no valid token has no',
				'clubs, so this answers `[]` rather than 401ing: the client shows the “my clubs”',
				'shelf either way, and an error there breaks the screen.',
			].join(' '),
			security: AUTHED,
			responses: { 200: json(ClubDto.array(), 'The caller’s clubs (empty when signed out)') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json([])
			return c.json(await getClubsByMember(c.env.DB, id))
		}
	)

	// The clubs the player created (GetMyCreatedClubs). Empty list when signed out,
	// like mine/member.
	.get(
		'/club/mine/created',
		describeRoute({
			tags: ['Clubs'],
			summary: 'The clubs the player created',
			description: 'GetMyCreatedClubs, oldest first. Empty list when signed out, like mine/member.',
			security: AUTHED,
			responses: { 200: json(ClubDto.array(), 'The clubs the caller created') },
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json([])
			return c.json(await getClubsByCreator(c.env.DB, id))
		}
	)

	// Club search / browse. Public, non-subscription clubs; `category` filters to that
	// category, `query` matches the name or description, `sort` picks the order (1 =
	// newest, 2 = by name, default = most members first), and `count` caps the page
	// (out of range → 30). Public. Answers `{ Clubs, ContinuationToken, TotalClubs }`.
	.get(
		'/club/search',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Club search / browse',
			description: [
				'Public, non-subscription clubs. Public (no auth). `TotalClubs` is the full match',
				'count, not the page size.',
			].join(' '),
			parameters: [
				{
					name: 'category',
					in: 'query',
					required: false,
					description: 'Filter to one category (exact, case-insensitive)',
					schema: { type: 'string' },
				},
				{
					name: 'query',
					in: 'query',
					required: false,
					description: 'Substring of the club name or description',
					schema: { type: 'string' },
				},
				{
					name: 'sort',
					in: 'query',
					required: false,
					description: '1 = newest first, 2 = by name, anything else = most members first',
					schema: { type: 'string' },
				},
				{
					name: 'count',
					in: 'query',
					required: false,
					description: 'Page size; out of range (or absent) falls back to 30',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(ClubSearchResponse, 'The matching page of clubs') },
		}),
		async (c) => {
			const count = Number.parseInt(c.req.query('count') ?? '', 10)
			// Public browse, identical for every caller: short edge TTL absorbs
			// repeat club-page opens. (No Cache-Control anywhere in this worker
			// before, so every public read hit D1.)
			c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
			return c.json(
				await searchClubs(
					c.env.DB,
					c.req.query('category') ?? '',
					c.req.query('query') ?? '',
					c.req.query('sort'),
					Number.isNaN(count) || count <= 0 || count > 100 ? 30 : count
				)
			)
		}
	)

	// The set of club category tags a club can be filed under — a fixed list.
	.get(
		'/club/categoryTags',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Club category tags',
			description: 'The fixed set of categories a club can be filed under.',
			responses: { 200: json(CategoryTags, 'The category list') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800')
			return c.json(['Social', 'Creative', 'Competitive', 'Casual', 'Entertainment'])
		}
	)

	// Create a club. The client posts a form to `/club/create` with lowercase fields
	// (`name`, `description`, `category`). Auth-gated. Answers the `{ error, success,
	// value }` envelope carrying the new club's details — not a bare club.
	.post(
		'/club/create',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Create a club',
			description: [
				'The client posts a form with lowercase fields (`name`, `description`, `category`);',
				'either casing is accepted. Enums arrive by name (`visibility=Public`,',
				'`joinability=Open`). `ClubType` is never taken from the client — a player-created',
				'club is always a regular one, since letting the client pick would let it mint a',
				'subscription club (type 1), which is excluded from every listing. The caller becomes',
				'the club’s Creator. Answers the `{ error, success, value }` envelope carrying the new',
				'club’s full details — not a bare club.',
			].join(' '),
			security: AUTHED,
			requestBody: form(CreateClubRequest, 'The new club’s fields'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The new club’s details'),
				400: json(
					ErrorEnvelope,
					'Missing/invalid/too-long name, or the per-account club limit is reached'
				),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			// The client sends lowercase field names; accept either casing.
			const field = (name: string): string | undefined => {
				const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
				const v = key === undefined ? undefined : body[key]
				return typeof v === 'string' ? v : undefined
			}
			const int = (v: string | undefined): number | undefined => {
				const n = v === undefined ? Number.NaN : Number.parseInt(v, 10)
				return Number.isNaN(n) ? undefined : n
			}

			const name = field('name')?.trim() ?? ''
			const description = field('description') ?? ''
			if (name === '') return clubError(c, 'You must enter a name for your club.')
			if (!isValidClubName(name)) {
				return clubError(c, 'Club names can only use letters, numbers, and basic punctuation.')
			}
			if ([...name].length > MAX_CLUB_NAME_LENGTH) {
				return clubError(c, `Club names can be at most ${MAX_CLUB_NAME_LENGTH} characters.`)
			}
			// Counted in code points like the name above, so an emoji-heavy description is
			// measured the way a player sees it rather than by UTF-16 units.
			if (glyphLength(description) > MAX_CLUB_DESCRIPTION_LENGTH) {
				return clubError(
					c,
					`Club descriptions can be at most ${MAX_CLUB_DESCRIPTION_LENGTH} characters.`
				)
			}
			// The per-account cap, checked after the cheap validations so a rejected name
			// costs no extra D1 read.
			const maxClubs = intVar(c.env.MAX_CLUBS_PER_ACCOUNT, DEFAULT_MAX_CLUBS_PER_ACCOUNT)
			if (maxClubs > 0 && (await countClubsByCreator(c.env.DB, id)) >= maxClubs) {
				logger.info('club create rejected: per-account club limit', { accountId: id })
				return clubError(c, `You can only have ${maxClubs} clubs.`)
			}

			const club = await createClub(c.env.DB, id, {
				name,
				description,
				// An unset category files the club under Social, as the reference does.
				category: field('category')?.trim() || 'Social',
				visibility: parseVisibility(field('visibility')),
				joinability: parseJoinability(field('joinability')),
				allowJuniors: parseFormBool(field('allowJuniors')),
				mainImageName: field('mainImageName'),
				// ClubType is deliberately not taken from the client: a player-created club
				// is always a regular one. Letting the client pick would let it mint a
				// subscription club (type 1), which is excluded from every club listing.
				minLevel: int(field('minLevel')),
			})
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, club, id),
			})
		}
	)

	// Edit a club's details. The client PUTs a form of the fields it's changing —
	// enums by name (`visibility=Public`, `joinability=Open`, `allowJuniors=True`) —
	// and absent fields keep their stored value. `customTags` may repeat; when present
	// it replaces the club's tag set wholesale. Co-owner or above only. Answers the
	// same `{ error, success, value }` envelope create does.
	//
	// `/modify` is the same endpoint under the shorter name the client also PUTs to
	// (`name=…&description=…&category=…`); one handler, so the two can't drift.
	.on(
		'PUT',
		['/club/:clubId{[0-9]+}/modifydetails', '/club/:clubId{[0-9]+}/modify'],
		describeRoute({
			tags: ['Clubs'],
			summary: 'Edit a club’s details',
			description: [
				'The client PUTs a form of just the fields it’s changing — enums by name',
				'(`visibility=Public`, `joinability=Open`, `allowJuniors=True`) — and absent fields',
				'keep their stored value (an empty `name`/`description` means “unchanged”, not',
				'“clear it”). `customTags` may repeat; when present it replaces the club’s tag set',
				'wholesale. Co-owner or above only. `/modify` is the same endpoint under the shorter',
				'name the client also PUTs to — one handler, so the two can’t drift. Answers the same',
				'details envelope create does, since the client re-renders the club screen from it.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(ModifyClubRequest, 'The fields to change'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The updated club’s details'),
				400: json(ErrorEnvelope, 'Invalid or too-long name'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()

			// Editing details is a co-owner power — plain members and moderators can't.
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			// `all: true` so a repeated `customTags` field arrives as a list.
			const body = (await c.req.parseBody({ all: true }).catch(() => ({}))) as Record<
				string,
				unknown
			>
			const field = (name: string): string | undefined => {
				const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
				const v = key === undefined ? undefined : body[key]
				const first = Array.isArray(v) ? v[0] : v
				return typeof first === 'string' ? first : undefined
			}
			const list = (name: string): string[] | undefined => {
				const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
				if (key === undefined) return undefined
				const v = body[key]
				const values = Array.isArray(v) ? v : [v]
				return values.filter((t): t is string => typeof t === 'string')
			}
			const int = (v: string | undefined): number | undefined => {
				const n = v === undefined ? Number.NaN : Number.parseInt(v, 10)
				return Number.isNaN(n) ? undefined : n
			}

			// An empty name/description means "unchanged", not "clear it" — the reference
			// only applies these when non-empty.
			const name = field('name')?.trim() || undefined
			if (name !== undefined) {
				if (!isValidClubName(name)) {
					return clubError(c, 'Club names can only use letters, numbers, and basic punctuation.')
				}
				if ([...name].length > MAX_CLUB_NAME_LENGTH) {
					return clubError(c, `Club names can be at most ${MAX_CLUB_NAME_LENGTH} characters.`)
				}
			}

			// Same absent-means-unchanged rule as the name, so a club with no description
			// isn't forced to grow one just to be edited.
			const description = field('description') || undefined
			if (description !== undefined && glyphLength(description) > MAX_CLUB_DESCRIPTION_LENGTH) {
				return clubError(
					c,
					`Club descriptions can be at most ${MAX_CLUB_DESCRIPTION_LENGTH} characters.`
				)
			}

			const updated = await updateClub(c.env.DB, clubId, {
				name,
				description,
				category: field('category')?.trim() || undefined,
				visibility: parseVisibility(field('visibility')),
				joinability: parseJoinability(field('joinability')),
				allowJuniors: parseFormBool(field('allowJuniors')),
				mainImageName: field('mainImageName') || undefined,
				minLevel: int(field('minLevel')),
				customTags: list('customTags'),
			})
			if (updated === null) return c.notFound()

			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// A club's full details — the club plus its tags, the per-tier permissions, and the
	// caller's own membership. Public (a signed-out viewer just gets MyMembershipType
	// 0). Unlike create/modifydetails this one is *not* enveloped: the reference writes
	// the details object straight out.
	.get(
		'/club/:clubId{[0-9]+}/details',
		describeRoute({
			tags: ['Clubs'],
			summary: 'A club’s full details',
			description: [
				'The club plus its custom tags, the per-tier permissions, its gallery, and the',
				'caller’s own membership. Public — a signed-out viewer just gets `MyMembershipType` 0.',
				'Unlike create/modifydetails this one is NOT enveloped: the details object is written',
				'straight out, as the reference does.',
			].join(' '),
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDetailsDto, 'The club’s details (not enveloped)'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const id = await authedId(c).catch(() => null)
			let club = await getClub(c.env.DB, clubId)
			if (club === null) {
				// Subscription club (keyed by creator account id, no club row):
				// synthesize like GET /club/:id so details/permissions load.
				club = {
					ClubId: clubId,
					Name: 'Subscription',
					Description: '',
					Category: 'Social',
					Visibility: 1,
					Joinability: 0,
					AllowJuniors: true,
					MainImageName: 'DefaultImgPurple',
					ClubType: 1,
					ClubhouseRoomId: null,
					CreatorAccountId: clubId,
					IsRRO: false,
					MinLevel: 0,
					State: 0,
					MemberCount: await countSubscribers(c, clubId),
				} as never
			}
			return c.json(await getClubDetails(c.env.DB, club, id))
		}
	)

	// Whether a club has turned its club chat off. Nothing can disable club chat yet
	// (no setting, no storage), so chat is always on → `false`. A bare JSON boolean,
	// like the other `is…`/`has…` gates the client polls; not in the reference, so if
	// the client chokes on this it likely wants the `{ error, success, value }`
	// envelope the other club endpoints use.
	.get(
		'/club/:clubId{[0-9]+}/hasDisabledClubChat',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Whether the club has turned club chat off',
			description: [
				'Nothing can disable club chat yet (no setting, no storage), so chat is always on →',
				'`false`. A bare JSON boolean, like the other `is…`/`has…` gates the client polls; not',
				'in the reference, so if the client chokes on this it likely wants the',
				'`{ error, success, value }` envelope the other club endpoints use.',
			].join(' '),
			parameters: [CLUB_ID_PARAM],
			responses: { 200: json(ChatDisabledResponse, 'Always false') },
		}),
		(c) => c.json(false)
	)

	// A club's members. `membershipType` filters to exactly that tier (an exact match,
	// not a threshold — `30` lists co-owners only, not the creator above them), and
	// `sortBy` picks the order (1 = account id, 2 = oldest first, default = highest
	// tier first). Public, and an unknown club is an empty list. Answers the envelope.
	.get(
		'/club/:clubId{[0-9]+}/members',
		describeRoute({
			tags: ['Membership'],
			summary: 'A club’s members',
			description:
				'Public, and an unknown club is an empty list rather than a 404. Answers the envelope.',
			parameters: [
				CLUB_ID_PARAM,
				{
					name: 'membershipType',
					in: 'query',
					required: false,
					description: [
						'Filter to exactly that tier — an exact match, not a threshold, so `30` lists',
						'co-owners only, not the creator above them',
					].join(' '),
					schema: { type: 'string' },
				},
				{
					name: 'sortBy',
					in: 'query',
					required: false,
					description: '1 = account id, 2 = oldest first, anything else = highest tier first',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(ClubMembersEnvelope, 'The club’s membership rows') },
		}),
		async (c) => {
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const raw = c.req.query('membershipType')
			const membershipType = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)

			const members = await getClubMembers(
				c.env.DB,
				clubId,
				Number.isNaN(membershipType) ? undefined : membershipType,
				c.req.query('sortBy')
			)
			// Subscription club: subscribers are the members (no club_member rows).
			if (members.length === 0) {
				const subs = await c.env.DB.prepare(
					'SELECT subscriber_id AS a FROM player_subscription WHERE subscribed_to_id = ?1'
				)
					.bind(clubId)
					.all<{ a: number }>()
					.catch(() => ({ results: [] as Array<{ a: number }> }))
				for (const r of subs.results ?? []) {
					members.push({
						ClubMemberId: r.a,
						ClubId: clubId,
						AccountId: r.a,
						MembershipType: ClubMembershipType.Member,
					} as never)
				}
			}
			c.header('Cache-Control', 'public, max-age=15, stale-while-revalidate=60')
			return c.json({ error: '', success: true, value: members })
		}
	)

	// Set the minimum player level required to join the club. The reference has no such
	// route (it only takes `minLevel` on modifydetails), but the client PUTs it here.
	// Same rules as the other club edits: co-owner or above, and the details envelope.
	.put(
		'/club/:clubId{[0-9]+}/minlevel',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Set the club’s minimum join level',
			description: [
				'The reference has no such route (it only takes `minLevel` on modifydetails), but the',
				'client PUTs it here. Same rules as the other club edits: co-owner or above, and the',
				'details envelope back.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(MinLevelRequest, 'The new minimum level'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The updated club’s details'),
				400: json(ErrorEnvelope, 'Missing, non-numeric or negative minLevel'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const key = Object.keys(body).find((k) => k.toLowerCase() === 'minlevel')
			const minLevel = Number.parseInt(
				typeof body[key ?? ''] === 'string' ? String(body[key ?? '']) : '',
				10
			)
			if (Number.isNaN(minLevel) || minLevel < 0) return clubError(c, 'Invalid minLevel.')

			const updated = await updateClub(c.env.DB, clubId, { minLevel })
			if (updated === null) return c.notFound()
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// Set (or clear) the club's clubhouse room — the room players spawn into when the
	// club is their home. `roomId` sets it; omitting it clears the clubhouse. Co-owner
	// or above only. Answers the details envelope (the reference returns a null value
	// here, but the client re-renders from the response and leaves the old clubhouse
	// on screen unless it gets the updated club back).
	//
	// DELETE is the same thing with the clearing spelled out — it ignores any body and
	// always unsets the room, so "remove the clubhouse" doesn't depend on the client
	// remembering to send an empty PUT.
	.on(
		['PUT', 'DELETE'],
		'/club/:clubId{[0-9]+}/clubhouse',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Set or clear the club’s clubhouse room',
			description: [
				'The clubhouse is the room players spawn into when the club is their home. PUT with',
				'`roomId` sets it; omitting `roomId` clears it. DELETE is the same thing with the',
				'clearing spelled out — it ignores any body and always unsets the room, so “remove the',
				'clubhouse” doesn’t depend on the client remembering to send an empty PUT. Co-owner or',
				'above only. Answers the full details envelope: the reference returns a null value',
				'here, but the client re-renders from the response and leaves the old clubhouse on',
				'screen unless it gets the updated club back.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(ClubhouseRequest, 'The clubhouse room (PUT only; DELETE ignores the body)'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The updated club’s details'),
				400: json(ErrorEnvelope, 'Non-numeric roomId'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			let roomId: number | null = null
			if (c.req.method !== 'DELETE') {
				const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
				const key = Object.keys(body).find((k) => k.toLowerCase() === 'roomid')
				const raw = typeof body[key ?? ''] === 'string' ? String(body[key ?? '']).trim() : ''
				if (raw !== '' && Number.isNaN(Number.parseInt(raw, 10))) {
					return clubError(c, 'Invalid roomId.')
				}
				roomId = raw === '' ? null : Number.parseInt(raw, 10)
			}

			const updated = await updateClub(c.env.DB, clubId, { clubhouseRoomId: roomId })
			if (updated === null) return c.notFound()
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// The club's main image. PUT sets it from an uploaded image's `imageName` (the
	// name the `storage` worker handed back); co-owner or above only. GET reads it —
	// the reference has no GET here (it 404s), but the client asks for it, so this
	// answers the same details envelope rather than erroring; the image name is on
	// `value.Club.MainImageName`.
	.get(
		'/club/:clubId{[0-9]+}/mainimage',
		describeRoute({
			tags: ['Images'],
			summary: 'Read the club’s main image',
			description: [
				'The reference has no GET here (it 404s), but the client asks for it, so this answers',
				'the same details envelope rather than erroring; the image name is on',
				'`value.Club.MainImageName`. Public.',
			].join(' '),
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDetailsEnvelope, 'The club’s details, carrying MainImageName'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const id = await authedId(c)
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, club, id),
			})
		}
	)
	.put(
		'/club/:clubId{[0-9]+}/mainimage',
		describeRoute({
			tags: ['Images'],
			summary: 'Set the club’s main image',
			description: [
				'Sets the main image from an uploaded image’s `imageName` (the name the `storage`',
				'worker handed back). Co-owner or above only. Answers the details envelope.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(ImageNameRequest, 'The uploaded image’s name'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The updated club’s details'),
				400: json(ErrorEnvelope, 'Missing imageName'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const key = Object.keys(body).find((k) => k.toLowerCase() === 'imagename')
			const imageName =
				typeof body[key ?? ''] === 'string' ? (body[key ?? ''] as string).trim() : ''
			if (imageName === '') return clubError(c, 'imageName is required.')

			const updated = await updateClub(c.env.DB, clubId, { mainImageName: imageName })
			if (updated === null) return c.notFound()
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// One of the club's gallery images, by position (`/additionalimage/{index}`, 0-based
	// — the client PUTs the first image to 0, the second to 1). Takes the same
	// `imageName` the `storage` worker handed back. Co-owner or above, like the main
	// image. The list is packed: a PUT past the end appends rather than leaving a gap,
	// and the images come back in order on `value.AdditionalImages`.
	//
	// DELETE removes that position's image and shifts the rest up, so there's never a
	// blank slot in the gallery. It ignores any body, so it can't accidentally set an
	// image instead, and deleting a position that holds nothing is a no-op.
	.on(
		['PUT', 'DELETE'],
		'/club/:clubId{[0-9]+}/additionalimage/:index{[0-9]+}',
		describeRoute({
			tags: ['Images'],
			summary: 'Set or remove one of the club’s gallery images',
			description: [
				'One gallery image by position (0-based — the client PUTs the first image to 0, the',
				'second to 1), taking the same `imageName` the `storage` worker handed back. Co-owner',
				'or above, like the main image. The list is PACKED, never sparse: a PUT past the end',
				'appends rather than leaving a gap, and DELETE removes that position and shifts the',
				'rest up, so there’s never a blank slot. DELETE ignores any body (so it can’t',
				'accidentally set an image instead) and deleting an empty position is a no-op. The',
				'images come back on `value.AdditionalImages` as whole image records, in order — a',
				'bare array of names fails the client’s parser.',
			].join(' '),
			security: AUTHED,
			parameters: [
				CLUB_ID_PARAM,
				{
					name: 'index',
					in: 'path',
					required: true,
					description: 'The 0-based gallery slot; a club has 3 slots (0–2)',
					schema: { type: 'string' },
				},
			],
			requestBody: form(ImageNameRequest, 'The uploaded image’s name (PUT only)'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The updated club’s details'),
				400: json(ErrorEnvelope, 'The index is past the club’s gallery slots'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			const index = Number.parseInt(c.req.param('index'), 10)
			if (index >= MAX_ADDITIONAL_IMAGES) {
				return clubError(c, `A club has ${MAX_ADDITIONAL_IMAGES} additional image slots (0-based).`)
			}

			let imageName = ''
			if (c.req.method !== 'DELETE') {
				const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
				const key = Object.keys(body).find((k) => k.toLowerCase() === 'imagename')
				imageName = typeof body[key ?? ''] === 'string' ? (body[key ?? ''] as string).trim() : ''
			}

			const updated = await setClubAdditionalImage(c.env.DB, clubId, index, imageName)
			if (updated === null) return c.notFound()
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// A single club by id. 404 when the club isn't in the DB. Public.
	.get(
		'/club/:clubId{[0-9]+}',
		describeRoute({
			tags: ['Clubs'],
			summary: 'A single club by id',
			description: 'The bare club (not the details view, not enveloped). Public.',
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDto, 'The club'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const club = await getClub(c.env.DB, Number.parseInt(c.req.param('clubId'), 10))
			return club ? c.json(club) : c.notFound()
		}
	)

	// Delete a club, along with its memberships and announcements. The creator only —
	// not co-owners, who can edit a club but can't destroy one — which is also the way
	// out for a creator, since they aren't allowed to leave (see /members/leave).
	// Answers the envelope with a null value; the club is gone, so there are no details
	// left to return.
	.delete(
		'/club/:clubId{[0-9]+}',
		describeRoute({
			tags: ['Clubs'],
			summary: 'Delete a club',
			description: [
				'Deletes the club along with its memberships and announcements, and clears it from the',
				'home club of anyone who’d set it. The creator only — not co-owners, who can edit a',
				'club but can’t destroy one — which is also the way out for a creator, since they',
				'aren’t allowed to leave. The envelope’s `value` is null: the club is gone, so there',
				'are no details left to return.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(NullEnvelope, 'Deleted (value null)'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Not the club’s creator'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()

			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Creator) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			await deleteClub(c.env.DB, clubId)
			return c.json({ error: '', success: true, value: null })
		}
	)

	// Ask to join a club. No body — the club id and the Bearer token are the whole
	// request. What it does depends on the club's Joinability: an Open club takes the
	// caller straight in as a Member, an AskToJoin club records a PendingRequested row
	// for a co-owner to approve, and an InviteOnly club refuses (you can only get in
	// through an invite). Repeats are idempotent; a banned account stays out. Answers
	// the details envelope so the client can read its new `MyMembershipType`.
	.put(
		'/club/:clubId{[0-9]+}/members/requesttojoin',
		describeRoute({
			tags: ['Membership'],
			summary: 'Ask to join a club',
			description: [
				'No body — the club id and the Bearer token are the whole request. What it does',
				'depends on the club’s Joinability: an Open club takes the caller straight in as a',
				'Member, an AskToJoin club records a PendingRequested row for a co-owner to approve,',
				'and an InviteOnly club refuses (you can only get in through an invite). Repeats are',
				'idempotent; a banned account stays out. Answers the details envelope so the client',
				'can read its new `MyMembershipType`.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDetailsEnvelope, 'The club’s details, with the caller’s new membership'),
				400: json(ErrorEnvelope, 'The club is invite only'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'The caller is banned from the club'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const outcome = await requestToJoinClub(c.env.DB, clubId, id)
			if (outcome === null) return c.notFound()

			if (outcome.result === 'inviteOnly') {
				return clubError(c, 'This club is invite only.')
			}
			if (outcome.result === 'banned') {
				return c.json({ error: 'You are banned from this club.', success: false, value: null }, 403)
			}

			const details = await getClubDetails(c.env.DB, outcome.club, id)
			await pushClubMembership(c, id, clubId, details.MyMembershipType)
			return c.json({ error: '', success: true, value: details })
		}
	)

	// Invite an account into the club at a given tier — the co-owner's "add member" /
	// role-assignment write. `accountId` is who to add and `membershipType` the tier they
	// get (10 Member, 20 Moderator, 30 Co-owner); the client sends both as form fields.
	// Co-owner or above only. The membership is upserted, so this also promotes/demotes an
	// existing member and overrides a ban — but it can't mint another Creator (100) and it
	// can't touch the club's own Creator. Answers the details envelope, like the other
	// membership writes.
	.put(
		'/club/:clubId{[0-9]+}/members/invite',
		describeRoute({
			tags: ['Membership'],
			summary: 'Invite an account into the club',
			description: [
				'Adds `accountId` to the club at `membershipType` (10 Member, 20 Moderator, 30',
				'Co-owner) — the co-owner’s “add member” / role-assignment write; both arrive as form',
				'fields, and an absent `membershipType` defaults to Member. Co-owner or above only. The',
				'membership is upserted, so this also promotes/demotes an existing member and overrides',
				'a ban; it can’t mint another Creator (100) or change the club’s own Creator. Answers the',
				'details envelope, like the other membership writes.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			requestBody: form(InviteMemberRequest, 'The account to add and the tier to grant'),
			responses: {
				200: json(ClubDetailsEnvelope, 'The club’s details after the invite'),
				400: json(
					ErrorEnvelope,
					'Missing/invalid accountId, a tier outside Member/Moderator/Co-owner, or targeting the creator'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'Below co-owner'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await getClub(c.env.DB, clubId)
			if (club === null) return c.notFound()
			const membership = await getMembership(c.env.DB, clubId, id)
			if (membership < ClubMembershipType.Coowner) {
				return c.json({ error: 'Insufficient permissions.', success: false, value: null }, 403)
			}

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const field = (name: string): string | undefined => {
				const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
				const v = key === undefined ? undefined : body[key]
				return typeof v === 'string' ? v : undefined
			}

			const accountId = Number.parseInt(field('accountId') ?? '', 10)
			if (Number.isNaN(accountId) || accountId <= 0) return clubError(c, 'Invalid accountId.')

			// An absent tier means "add as a plain Member"; anything present must be one of the
			// grantable roles (in particular not Creator), so an invite can't mint a second owner.
			const rawType = field('membershipType')
			const membershipType =
				rawType === undefined || rawType.trim() === ''
					? ClubMembershipType.Member
					: Number.parseInt(rawType, 10)
			if (!INVITABLE_TIERS.has(membershipType)) return clubError(c, 'Invalid membershipType.')

			// The Creator is fixed — you can't demote them or promote someone over them.
			if (accountId === club.CreatorAccountId) {
				return clubError(c, 'You can’t change the club’s creator.')
			}

			const previousType = await getMembership(c.env.DB, clubId, accountId)
			const updated = await setMemberType(c.env.DB, clubId, accountId, membershipType)
			if (updated === null) return c.notFound()
			// The invited/promoted player hears their new tier live, and gets
			// the invite in their notifications inbox — only on an actual tier
			// change, so re-saving the same tier doesn't spam their inbox.
			await pushClubMembership(c, accountId, clubId, membershipType)
			if (previousType !== membershipType && accountId !== id) {
				await pushClubInviteMessage(c, id, accountId, clubId, membershipType)
			}
			return c.json({
				error: '',
				success: true,
				value: await getClubDetails(c.env.DB, updated, id),
			})
		}
	)

	// Leave a club. No body, like requesttojoin — the club id and the Bearer token are
	// the whole request. Idempotent (leaving a club you're not in is a no-op), and it
	// also withdraws a pending request; a ban is preserved, since you can't clear one
	// by leaving. The creator is refused — they'd leave the club ownerless, so they
	// have to delete it instead. Answers the details envelope so the client sees
	// `MyMembershipType` drop to 0 (or stay at -1 for a banned account).
	.post(
		'/club/:clubId{[0-9]+}/members/leave',
		describeRoute({
			tags: ['Membership'],
			summary: 'Leave a club',
			description: [
				'No body, like requesttojoin. Idempotent (leaving a club you’re not in is a no-op),',
				'and it also withdraws a pending request; a ban is preserved, since you can’t clear',
				'one by leaving. The creator is refused — they’d leave the club ownerless, so they',
				'have to delete it instead. Answers the details envelope so the client sees',
				'`MyMembershipType` drop to 0 (or stay at -1 for a banned account).',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDetailsEnvelope, 'The club’s details, with the caller’s membership gone'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'The creator can’t leave — delete the club instead'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)

			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const outcome = await leaveClub(c.env.DB, clubId, id)
			if (outcome === null) return c.notFound()
			if (outcome.result === 'creator') {
				return c.json(
					{
						error: 'You created this club — delete it instead of leaving.',
						success: false,
						value: null,
					},
					403
				)
			}

			const details = await getClubDetails(c.env.DB, outcome.club, id)
			await pushClubMembership(c, id, clubId, details.MyMembershipType)
			return c.json({ error: '', success: true, value: details })
		}
	)

	// Join / leave a club (auth-gated, idempotent). Both return the club with its
	// refreshed MemberCount; 404 when the club doesn't exist.
	.post(
		'/club/:clubId{[0-9]+}/join',
		describeRoute({
			tags: ['Membership'],
			summary: 'Join a club',
			description: [
				'Auth-gated and idempotent. On an Open club the caller becomes a Member immediately;',
				'on an InviteOnly/AskToJoin club the join is recorded as PendingRequested, and a ban',
				'can’t be shed by re-joining. Returns the bare club with its refreshed MemberCount',
				'(not the details envelope — see members/requesttojoin for that).',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDto, 'The club, with its refreshed MemberCount'),
				401: UNAUTHORIZED_RESPONSE,
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const club = await joinClub(c.env.DB, clubId, id)
			if (club === null) return c.notFound()
			const membershipType = await getMembership(c.env.DB, clubId, id)
			await pushClubMembership(c, id, clubId, membershipType)
			return c.json({ ...club, MembershipType: membershipType, MyMembershipType: membershipType })
		}
	)
	// Leaving is refused for the creator here too (see /members/leave), so the two
	// routes can't disagree about who's still in the club.
	.post(
		'/club/:clubId{[0-9]+}/leave',
		describeRoute({
			tags: ['Membership'],
			summary: 'Leave a club (bare-club form)',
			description: [
				'The counterpart to `/join`: returns the bare club with its refreshed MemberCount',
				'rather than the details envelope. Leaving is refused for the creator here too (see',
				'`/members/leave`), so the two routes can’t disagree about who’s still in the club.',
			].join(' '),
			security: AUTHED,
			parameters: [CLUB_ID_PARAM],
			responses: {
				200: json(ClubDto, 'The club, with its refreshed MemberCount'),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorEnvelope, 'The creator can’t leave — delete the club instead'),
				404: { description: 'No such club' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.body(null, 401)
			const outcome = await leaveClub(c.env.DB, Number.parseInt(c.req.param('clubId'), 10), id)
			if (outcome === null) return c.notFound()
			if (outcome.result === 'creator') {
				return c.json(
					{
						error: 'You created this club — delete it instead of leaving.',
						success: false,
						value: null,
					},
					403
				)
			}
			const clubId = Number.parseInt(c.req.param('clubId'), 10)
			const membershipType = await getMembership(c.env.DB, clubId, id)
			await pushClubMembership(c, id, clubId, membershipType)
			return c.json({
				...outcome.club,
				MembershipType: membershipType,
				MyMembershipType: membershipType,
			})
		}
	)

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare clubs',
					version: '1.0.0',
					description: [
						'Club endpoints for recflare, a private-server reimplementation of the Rec Room',
						'backend. The client calls these on the `clubs` host: club creation and editing,',
						'membership (join / ask-to-join / leave, with the ban and pending tiers),',
						'search, announcements, the club gallery and clubhouse room, and each player’s home',
						'club. Everything is D1-backed on the shared `recflare` database; the',
						'`/subscription/*` routes are stubs, since there are no subscription clubs yet.',
						'',
						'Most writes answer the `{ error, success, value }` envelope with HTTP 200, and the',
						'ones the client re-renders a club screen from carry the club’s FULL details as',
						'`value` rather than null.',
					].join('\n'),
				},
				servers: [{ url: 'https://clubs.recflare.net', description: 'Production' }],
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'An `access_token` from the auth worker’s `POST /connect/token`.',
						},
					},
				},
			},
		})
	)
)

export default app
// redeploy trigger
