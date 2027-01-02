import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler, validator } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	accountSetup,
	createAccount,
	defaultAccount,
	GAME_VERSION,
	getAccount,
	getAccountByUsername,
	getAccountsByIds,
	getPasswordHash,
	getRoomById,
	hashPassword,
	isJuniorBirthday,
	parseBirthday,
	RoomInstanceType,
	setPasswordHash,
	searchAccounts,
	seedNewPlayerInDorm,
	setPresence,
	subRoomDataBlob,
	updateAccount,
	verifyPassword,
} from '@repo/domain'
import {
	logger,
	withCleanSpec,
	withDefaultCors,
	withNotFound,
	withOnError,
	serveCachedBulkJson,
	withPublicEdgeCache,
} from '@repo/hono-helpers'
import { mintServiceToken, validateAndGetAccountId, cachedSecret } from '@repo/jwt'

// The notification-type ids the hub carries (owned by the `notify` worker). Imported as a
// value — the enum has no runtime dependencies.
import { NotificationType } from '../../notify/src/notification-types'
import {
	AccountDto,
	BannerImageRequest,
	BioRequest,
	BioResponse,
	BulkIdsRequest,
	CreateAccountRequest,
	CreateAccountResult,
	DisplayNameRequest,
	EmailRequest,
	EmojiRequest,
	FluxSocialExchangeRequest,
	FluxSocialExchangeResponse,
	FluxSocialCreditTokensResponse,
	FluxSocialBuyTokenPackRequest,
	FluxSocialBuyTokenPackResponse,
	FluxSocialLinkCodeResponse,
	FluxSocialLinkCredentialsRequest,
	FluxSocialMeResponse,
	FluxSocialPhotoVisibilityRequest,
	FluxSocialPhotoVisibilityResponse,
	FluxSocialPrivacySettings,
	FluxSocialShopPurchaseRequest,
	FluxSocialShopPurchaseResponse,
	FluxSocialShopResponse,
	FluxSocialStatusResponse,
	form,
	HealthResponse,
	IdentityFlagsRequest,
	json,
	jsonBody,
	JsonObject,
	ParentalControl,
	PhoneRequest,
	PrivacySettings,
	ProfileImageRequest,
	PronounsRequest,
	SelfAccountDto,
	SuccessResponse,
	UsernameRequest,
	UsernameResult,
	WhitelistedEmojis,
} from './openapi'
import {
	checkExchangeThrottle,
	clearExchangeThrottle,
	getAccountIdBySession,
	getPhotoVisibilities,
	getPrivacy,
	hasWebsiteSession,
	issueLinkCode,
	issueWebsiteSession,
	LINK_CODE_TTL_SECONDS,
	redeemLinkCode,
	revokeWebsiteSession,
	setPhotoVisibility,
	setPrivacy,
} from './fluxsocial-db'
import { verifyFirebaseIdToken, verifyFluxGrantToken } from './firebase-grant'
import { registerFluxSocialMessages } from './fluxsocial-messages'
import { resolveWhitelistedEmoji, WHITELISTED_EMOJIS } from './whitelisted-emojis'

import type { Context } from 'hono'
import type { DescribeRouteOptions } from 'hono-openapi'
import type { Account } from '@repo/domain'
import type { FluxSocialPrivacy } from './fluxsocial-db'
import type { App } from './context'

/**
 * Account reads/writes are backed by the shared `accounts` table in D1 (schema
 * owned by the `auth` worker). Accounts not in the table fall back to a
 * synthesized default (every column has a fallback anyway). Profile mutations
 * persist to the account row and push an AccountUpdate through the notifications
 * hub (see `pushAccountUpdate`).
 *
 * Auth-gated routes validate the Bearer JWT issued by the `auth` worker.
 */

/**
 * Resolve the account id from a Bearer token, mirroring the repeated
 * auth-header check. Returns `null` when the header is missing,
 * the token is invalid, or the `sub` claim isn't an integer.
 */
async function authedId(c: Context<App>): Promise<number | null> {
	return validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
}

/** Results.Unauthorized() equivalent — 401 with empty body. */
function unauthorized(c: Context<App>) {
	return c.body(null, 401)
}

/**
 * Resolve the account id from the Flux Social website's opaque session token
 * (minted by `POST /fluxsocial/exchange`), or `null` when the header is missing
 * or the token is unknown/revoked/expired. Unlike `authedId` this is NOT a JWT —
 * it is resolved by SHA-256 hash against `flux_social_links`.
 */
async function websiteSessionId(c: Context<App>): Promise<number | null> {
	const authHeader = c.req.header('Authorization')
	if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) return null
	const token = authHeader.slice('bearer '.length).trim()
	if (!token) return null
	return getAccountIdBySession(c.env.DB, token)
}

/** In-game photo rows for an account; prod's image table may lack player_id. */
async function photoRows(db: D1Database, accountId: number): Promise<Array<{ data: string }>> {
	const rows = await db
		.prepare('SELECT data FROM image WHERE player_id = ? ORDER BY rowid DESC LIMIT 100')
		.bind(accountId)
		.all<{ data: string }>()
		.catch(() =>
			db
				.prepare(
					"SELECT data FROM image WHERE json_extract(data, '$.PlayerId') = ? ORDER BY rowid DESC LIMIT 100"
				)
				.bind(accountId)
				.all<{ data: string }>()
		)
	return rows.results ?? []
}

/**
 * ONE visibility truth for in-game photos, shared by game and website.
 *
 * The camera's Public toggle writes `Accessibility` on the image blob
 * (1 = public) via the api worker; the website's toggle writes
 * flux_photo_visibility. These used to be read independently, so a
 * photo marked Public in game stayed "private" on the site (empty
 * profile Photos, 404 photo page) and vice versa. Rule: an explicit
 * website row wins (a website "make private" must hide even an
 * Accessibility=1 photo); with no row, the in-game toggle decides.
 * The PATCH below also writes Accessibility, and the api worker's
 * publish/modifyaccessibility write the website row, so both stores
 * converge on every toggle from either side.
 */
function effectivePhotoVisibility(
	d: { Id?: unknown; Accessibility?: unknown },
	visibilities: Map<number, 'public' | 'private'>
): 'public' | 'private' {
	const explicit = visibilities.get(Number(d.Id))
	if (explicit) return explicit
	return d.Accessibility === 1 ? 'public' : 'private'
}

const IMG_BASE = 'https://img.ripo-ripoteam.workers.dev'

/**
 * Website photo card. `imageUrl` alone is a 512px tile (the img
 * worker's bare-URL default for sharecamera keys) — fullUrl asks for
 * the stored original, thumbUrl for the grid tile. Caption is the
 * camera Description; it used to be dropped here, so public photos
 * lost their caption on the site.
 */
function photoCard(
	d: Record<string, unknown>,
	visibility: 'public' | 'private',
	roomName: string | null
) {
	const imageName = typeof d.ImageName === 'string' ? d.ImageName : null
	return {
		imageId: d.Id,
		id: d.Id,
		imageName,
		imageUrl: imageName ? `${IMG_BASE}/${imageName}` : null,
		fullUrl: imageName ? `${IMG_BASE}/${imageName}?width=3840` : null,
		thumbUrl: imageName ? `${IMG_BASE}/${imageName}?width=512` : null,
		roomId: d.RoomId ?? null,
		roomName,
		caption: typeof d.Description === 'string' ? d.Description : '',
		description: typeof d.Description === 'string' ? d.Description : '',
		takenAt: d.CreatedAt ?? null,
		visibility,
		accessibility: typeof d.Accessibility === 'number' ? d.Accessibility : 0,
		cheers: typeof d.CheerCount === 'number' ? d.CheerCount : 0,
	}
}

/** Room names for a set of room ids (photo cards); missing = null. */
async function roomNames(
	db: D1Database,
	ids: Array<number | null | undefined>
): Promise<Map<number, string>> {
	const wanted = [...new Set(ids.filter((id): id is number => typeof id === 'number' && id > 0))]
	const names = new Map<number, string>()
	for (let i = 0; i < wanted.length; i += 90) {
		const chunk = wanted.slice(i, i + 90)
		const placeholders = chunk.map((_, j) => `?${j + 1}`).join(',')
		const rows = await db
			.prepare(`SELECT room_id, name FROM room WHERE room_id IN (${placeholders})`)
			.bind(...chunk)
			.all<{ room_id: number; name: string }>()
			.catch(() => ({ results: [] as Array<{ room_id: number; name: string }> }))
		for (const row of rows.results ?? []) names.set(row.room_id, row.name)
	}
	return names
}

/**
 * Narrow room cards for a profile (the `/fluxsocial/rooms` projection).
 *
 * The counters do NOT live in the room blob: `serializeRoom` zeroes
 * `Stats.VisitCount/CheerCount/FavoriteCount` on every write (the blob must
 * never hold a stale copy), visits are owned by the `room.visits` column and
 * cheers/favorites by the `interaction` table. Reading `d.Visits` off the
 * blob therefore always served 0 visits and no cheers at all — the website's
 * "Your rooms" cards showed 0/0 for rooms with real traffic. Read the same
 * sources the rooms worker's `attachStats` does.
 *
 * Accessibility is the client's RoomAccessibility ordinal: Private=0,
 * Public=1, Unlisted=2. (This used to call Unlisted "private" and Private
 * public.) The dorm is excluded in both modes: it is auto-provisioned, not
 * a room the player made, matching the game client's My Rooms list.
 */
async function roomCards(db: D1Database, accountId: number, publicOnly: boolean) {
	const rows = await db
		.prepare(
			'SELECT data, visits FROM room WHERE creator_account_id = ? ORDER BY visits DESC LIMIT 100'
		)
		.bind(accountId)
		.all<{ data: string; visits: number | null }>()
	const cards = (rows.results ?? [])
		.map((r) => {
			try {
				const d = JSON.parse(r.data)
				if (d.IsDorm === true) return null
				// Public profile: same listability rule as rooms' ownedby/:id
				// (public, non-dorm, not opted out of lists).
				if (publicOnly && (d.Accessibility !== 1 || d.ExcludeFromLists === true)) return null
				return {
					roomId: d.RoomId as number,
					name: d.Name,
					description: d.Description,
					imageName: d.ImageName,
					visits: r.visits ?? 0,
					cheers: 0,
					favorites: 0,
					maxPlayers: typeof d.MaxPlayers === 'number' ? d.MaxPlayers : 0,
					creatorAccountId: accountId,
					accessibility: typeof d.Accessibility === 'number' ? d.Accessibility : 0,
					isPrivate: d.Accessibility === 0,
					isPublic: d.Accessibility === 1,
					isRRO: d.IsRRO ?? false,
					tags: [] as string[],
				}
			} catch {
				return null
			}
		})
		.filter((r) => r !== null)
	if (cards.length === 0) return cards
	// Cheers/favorites (interaction) and tags (room_tag) in one query each,
	// chunked under D1's 100-bound-parameter cap. A missing table in a test
	// database must not take the whole profile down with it.
	const byId = new Map(cards.map((card) => [card.roomId, card]))
	const ids = [...byId.keys()]
	for (let i = 0; i < ids.length; i += 90) {
		const chunk = ids.slice(i, i + 90)
		const placeholders = chunk.map((_, j) => `?${j + 1}`).join(',')
		const [stats, tags] = await Promise.all([
			db
				.prepare(
					`SELECT room_id, SUM(cheered) AS cheers, SUM(favorited) AS favorites
					 FROM interaction WHERE room_id IN (${placeholders}) GROUP BY room_id`
				)
				.bind(...chunk)
				.all<{ room_id: number; cheers: number | null; favorites: number | null }>()
				.catch(() => ({ results: [] as Array<{ room_id: number; cheers: number | null; favorites: number | null }> })),
			db
				.prepare(`SELECT room_id, tag FROM room_tag WHERE room_id IN (${placeholders})`)
				.bind(...chunk)
				.all<{ room_id: number; tag: string }>()
				.catch(() => ({ results: [] as Array<{ room_id: number; tag: string }> })),
		])
		for (const row of stats.results ?? []) {
			const card = byId.get(row.room_id)
			if (card) {
				card.cheers = row.cheers ?? 0
				card.favorites = row.favorites ?? 0
			}
		}
		for (const row of tags.results ?? []) byId.get(row.room_id)?.tags.push(row.tag)
	}
	return cards
}

/** Public-visibility photo cards for a profile (the photos/public projection). */
async function publicPhotoCards(db: D1Database, accountId: number) {
	// Independent reads: visibilities and rows in one wave, not two.
	const [visibilities, rows] = await Promise.all([
		getPhotoVisibilities(db, accountId).catch(
			() => new Map<number, 'public' | 'private'>()
		),
		photoRows(db, accountId),
	])
	const parsed = rows
		.map((r) => {
			try {
				return JSON.parse(r.data) as Record<string, unknown>
			} catch {
				return null
			}
		})
		.filter((d): d is Record<string, unknown> => d !== null)
		.filter((d) => effectivePhotoVisibility(d, visibilities) === 'public')
	const names = await roomNames(db, parsed.map((d) => d.RoomId as number))
	return parsed.map((d) =>
		photoCard(d, 'public', names.get(Number(d.RoomId)) ?? null)
	)
}

/**
 * Resolve the caller for Flux Social routes that accept EITHER credential: the
 * game client's Bearer JWT or the website's opaque session token. The token
 * spaces don't overlap (a JWT vs 64 hex chars), so the order is irrelevant.
 */
async function fluxAccountId(c: Context<App>): Promise<number | null> {
	return (await authedId(c)) ?? (await websiteSessionId(c))
}

// --- Flux-site shop (Plus / room boosts for game tokens). ---
// CurrencyType.RecCenterTokens in econ (see econ currency.ts); the storefront
// holding the room-boost packs is sf3 (see econ findStoreItem/loadStorefront).
const SHOP_CURRENCY_TYPE = 2
const SHOP_STOREFRONT_TYPE = 3

interface ShopCatalogEntry {
	id: 'plus' | 'roomBoost3' | 'roomBoost10'
	name: string
	description: string
	/** Token price. For Plus this is the fallback when econ reports no price. */
	price: number
	/** The storefront PurchasableItemId (boost packs only). */
	purchasableItemId?: number
	/** Room boosts granted (boost packs only). */
	boosts?: number
}

// Boost-pack prices mirror econ's with2026RoomBoostPrices after the Dec 13
// price cut (32322: 1500 → 600 for 3, 32323: 4500 → 1800 for 10). The purchase
// re-validates against econ's priceCheck,
// so a drifted price here fails as 409 instead of over/undercharging.
const SHOP_CATALOG: ShopCatalogEntry[] = [
	{
		id: 'plus',
		name: 'Flux Rec+',
		description: 'Flux Rec+ membership for 1 month — subscriber prices in the game store.',
		price: 4000,
	},
	{
		id: 'roomBoost3',
		name: 'Room Boost ×3',
		description: '3 room boosts — boost a room’s visibility in the game.',
		price: 600,
		purchasableItemId: 32322,
		boosts: 3,
	},
	{
		id: 'roomBoost10',
		name: 'Room Boost ×10',
		description: '10 room boosts — boost a room’s visibility in the game.',
		price: 1800,
		purchasableItemId: 32323,
		boosts: 10,
	},
]

/** Token packs bought with Flux Coins (site currency) — keep in sync with the site. */
const TOKEN_PACKS: Record<string, { id: string; tokens: number; coins: number }> = {
	tokens1000: { id: 'tokens1000', tokens: 1000, coins: 200 },
	tokens5000: { id: 'tokens5000', tokens: 5000, coins: 800 },
	tokens15000: { id: 'tokens15000', tokens: 15000, coins: 2000 },
}

/** Whether the account’s Plus membership is currently active. */
function isPlusActive(account: Account): boolean {
	if (account.hasPlus !== true) return false
	if (account.plusUntil === undefined) return true
	return Date.parse(account.plusUntil) > Date.now()
}

/**
 * Call econ over the ECON service binding as the given account. The call
 * carries a 60-second service token minted with the shared JWT secret — econ
 * validates it like any game JWT, and it dies before it can be replayed far.
 * Throws when econ cannot be reached at all.
 */
async function econFetch(
	c: Context<App>,
	accountId: number,
	path: string,
	init?: RequestInit
): Promise<Response> {
	const secret = await cachedSecret(c.env.JWT_SECRET)
	if (secret === '') throw new Error('JWT_SECRET is empty')
	const token = await mintServiceToken(accountId, secret, 60, path.includes('credit-tokens') ? 'fluxsocial:credit-tokens' : 'service')
	const headers = new Headers(init?.headers)
	headers.set('Authorization', `Bearer ${token}`)
	if (init?.body !== undefined && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json')
	}
	return c.env.ECON.fetch(`https://proxy.internal${path}`, { ...init, headers })
}

/** The account’s game-token balance from econ, or null when unreadable. */
async function econTokenBalance(c: Context<App>, accountId: number): Promise<number | null> {
	try {
		const res = await econFetch(c, accountId, `/api/storefronts/v4/balance/${SHOP_CURRENCY_TYPE}`)
		if (!res.ok) return null
		const entries = (await res.json()) as Array<{ Balance?: unknown }>
		const balance = entries[0]?.Balance
		return typeof balance === 'number' ? balance : null
	} catch {
		return null
	}
}

/** Flux Rec+ token price from econ, or null when econ has none configured. */
async function econPlusPrice(c: Context<App>, accountId: number): Promise<number | null> {
	const res = await econFetch(c, accountId, '/api/subscriptions/v1/prices')
	if (!res.ok) throw new Error(`econ prices returned ${res.status}`)
	const body = (await res.json()) as { Prices?: Array<{ TokenPrice?: unknown }> }
	const price = body.Prices?.[0]?.TokenPrice
	return typeof price === 'number' ? price : null
}

/** The `error` code of an econ error body, or null when it carries none. */
async function econErrorCode(res: Response): Promise<string | null> {
	try {
		const body = (await res.json()) as { error?: unknown }
		return typeof body.error === 'string' ? body.error : null
	} catch {
		return null
	}
}

/**
 * Parse a JSON object body, or `null` when the body isn't one. The request is
 * cloned for the attempt so a non-JSON body stays readable as a form.
 */
async function requestJson(c: Context<App>): Promise<Record<string, unknown> | null> {
	try {
		const parsed: unknown = await c.req.raw.clone().json()
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>
		}
	} catch {
		// Not JSON — the caller falls back to form fields.
	}
	return null
}

/**
 * Read one string field from a JSON body (what website `fetch` sends) or a
 * form-urlencoded/multipart body (what the game client sends).
 */
async function requestField(c: Context<App>, name: string): Promise<string> {
	const fromJson = (await requestJson(c))?.[name]
	if (typeof fromJson === 'string') return fromJson
	return formField(c, name)
}

/** Best-effort client IP for the pairing-code exchange throttle. */
function clientIp(c: Context<App>): string {
	return (
		c.req.header('CF-Connecting-IP') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
	)
}

/** Username changes a fresh account starts with (until one has been consumed). */
const DEFAULT_USERNAME_CHANGES = 3

/**
 * Username-change result envelope: `{ success, error, value }`, always HTTP 200.
 * On success `value` is the updated account; on error `error` carries the message
 * and `value` is an empty string.
 *
 * The envelope-at-200 is the reference's (`RecNet`) convention — a refusal is a
 * successful call that answers "no", and the player-facing sentence rides in `error`.
 * `POST /account/create` does the same. This was briefly a 400 so a caller could branch
 * on the status; it isn't, because that's not what the real service does.
 */
function usernameResult(c: Context<App>, error = '', value: unknown = '') {
	return c.json({ success: error === '', error, value })
}

/** Read a single string field from a form-urlencoded / multipart body. */
async function formField(c: Context<App>, name: string): Promise<string> {
	const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
	const value = body[name]
	return typeof value === 'string' ? value : ''
}

/**
 * Read a REPEATED string field from a form-urlencoded / multipart body (`id=1&id=2`).
 * `parseBody` keeps only the last value for a duplicated key unless it's told to collect
 * them all, which is the whole point here.
 */
async function formFields(c: Context<App>, name: string): Promise<string[]> {
	const body = await c.req.parseBody({ all: true }).catch(() => ({}) as Record<string, unknown>)
	const value = body[name]
	const values = Array.isArray(value) ? value : [value]
	return values.filter((v): v is string => typeof v === 'string')
}

/** The 2026 client enters Orientation immediately after its unauthenticated account-create call. */
async function seedNewAccountInOrientation(db: D1Database, accountId: number, platform: number, deviceClass: number, appVersion: string): Promise<void> {
	await seedNewPlayerInDorm(db, accountId, { platform, deviceClass, appVersion })
}

/**
 * OpenAPI spec for the two `/account/bulk` registrations, which differ only in where the
 * ids ride.
 */
function bulkRouteSpec(source: 'query' | 'body'): DescribeRouteOptions {
	return {
		tags: ['Lookup'],
		summary: 'Look up many accounts by id',
		description: [
			'Accepts repeated `id` values (query params and/or a form-urlencoded body) and',
			'comma-separated lists. Every requested id appears in the response — ids with no',
			'stored row get a synthesized default.',
		].join(' '),
		...(source === 'query'
			? {
					parameters: [
						{
							name: 'id',
							in: 'query',
							required: false,
							description: 'Repeatable; each value may be a comma-separated list of ids',
							schema: { type: 'array', items: { type: 'string' } },
						},
					],
				}
			: { requestBody: form(BulkIdsRequest, 'Repeated `id` fields') }),
		responses: { 200: json(AccountDto.array(), 'One public account per requested id') },
	}
}

/**
 * Look up many accounts at once. Ids come from repeated `id` query params AND, on the
 * POST form, repeated `id` body fields; either may carry a comma-separated list. Deduped
 * (first occurrence wins) so a repeated id can't double a row or waste a bound parameter.
 */
async function bulkAccounts(c: Context<App>) {
	const raw = [...(c.req.queries('id') ?? []), ...(await formFields(c, 'id'))]
	const ids = [
		...new Set(
			raw
				.flatMap((v) => v.split(','))
				.map((v) => Number.parseInt(v.trim(), 10))
				.filter((n) => !Number.isNaN(n))
		),
	]
	// Bound the fan-out like match's batch /player: a friends list is a few
	// hundred ids; an unbounded list turns one counted request into
	// arbitrarily many D1 chunk queries. Truncate, don't 400.
	const capped = ids.slice(0, 1000)
	// Public DTOs, identical for every caller — but the POST form never
	// enters the HTTP cache, so every People/home open rebuilt a friends
	// list from D1 chunk queries. Shared bulk cache (30s fresh + SWR);
	// key keeps request order because the answer is in request order.
	// Profile edits still reach connected clients instantly via the hub
	// AccountUpdate push; this only bounds lookup staleness.
	return serveCachedBulkJson(
		c,
		`accounts-bulk:${capped.join(',')}`,
		{ freshSeconds: 30 },
		async () => {
			// Resolve stored accounts, synthesizing a default for any id not
			// in the DB so every requested id is present in the response.
			const stored = new Map(
				(await getAccountsByIds(c.env.DB, capped)).map((a) => [a.accountId, a])
			)
			return capped.map((id) => toAccountDto(stored.get(id) ?? defaultAccount(id)))
		}
	)
}

/**
 * Project a stored account into the public account DTO — the client's camelCase
 * shape, excluding private fields like `email` (surfaced only by /account/me).
 */
function toAccountDto(account: Account) {
	return {
		accountId: account.accountId,
		username: account.username,
		displayName: account.displayName,
		profileImage: account.profileImage,
		// Rows stored before these fields existed have neither key — always emit them as
		// "" rather than letting them go missing.
		bannerImage: account.bannerImage ?? '',
		displayEmoji: account.displayEmoji ?? '',
		isJunior: account.isJunior,
		// Admin flags — the client gates the Settings admin page and dev-only UI on these.
		// Always emit as booleans (never absent/undefined) so the client's parser sees them.
		isDeveloper: account.isDeveloper === true,
		isModerator: account.isModerator === true,
		// Verification badge (in-game influencer partner badge) — always a boolean.
		isVerified: account.isVerified === true,
		platforms: account.platforms,
		personalPronouns: account.personalPronouns,
		identityFlags: account.identityFlags,
		createdAt: account.createdAt,
	}
}

/**
 * Project a stored account into the private self DTO (the /account/me shape) —
 * the public DTO plus owner-only fields. `juniorState`/`parentAccountId` are
 * OMITTED when null (emitting `null` makes the client's enum parser throw).
 *
 * An unset `email` is `""`, never null — same as `bio`. Two reasons: the client reads
 * it as a string, and this DTO also rides the `SelfAccountUpdate` hub frame, where the
 * hub DROPS null values from `Msg` — so a null email doesn't arrive as null, it
 * vanishes from the frame entirely.
 */
function toSelfAccountDto(account: Account) {
	const setup = accountSetup(account)
	return {
		...toAccountDto(account),
		email: account.email ?? '',
		// Real birthday once the neutral step is done; placeholder only while
		// unset, with birthdaySetupComplete=false telling the client to prompt.
		birthday: account.birthday ? `${account.birthday}T00:00:00.000Z` : '1904-01-01T00:00:00.000Z',
		availableUsernameChanges: account.availableUsernameChanges ?? DEFAULT_USERNAME_CHANGES,
		// Separate setup flags: website-created accounts already have
		// credentials+birthday, so the game skips those fields and only runs
		// avatar customisation + Orientation.
		credentialsSetupComplete: setup.credentials,
		birthdaySetupComplete: setup.birthday,
		avatarSetupComplete: setup.avatar,
		orientationSeeded: setup.orientationSeeded,
		needsSetup: !(setup.credentials && setup.birthday && setup.avatar),
	}
}

/** The notifications hub is a single global DO instance (see the `notify` worker). */
const HUB_INSTANCE = 'global'

/**
 * Push the notifications that follow an account mutation, mirroring the reference
 * hub behavior: the owner receives `SelfAccountUpdate` and `AccountUpdate`, and
 * every connected client receives an `AccountUpdate` broadcast. Hub failures are
 * logged and swallowed — the account write has already committed, so a hub
 * hiccup must not fail the request.
 */
async function pushAccountUpdate(c: Context<App>, account: Account): Promise<void> {
	try {
		const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
		const publicDto = toAccountDto(account)
		// Parallel: three sequential DO RPCs tripled toggle latency.
		await Promise.all([
			hub.notifyPlayer(
				account.accountId,
				NotificationType.SubscriptionUpdateSelfProfile,
				toSelfAccountDto(account)
			),
			hub.notifyPlayer(account.accountId, NotificationType.SubscriptionUpdateProfile, publicDto),
			hub.broadcast(NotificationType.SubscriptionUpdateProfile, publicDto),
		])
	} catch (err) {
		logger.error('failed to push account update notifications', {
			accountId: account.accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/** The empty-body 401 every auth-gated route returns; reused across their specs. */
const UNAUTHORIZED_RESPONSE = { description: 'Missing or invalid bearer token (empty body)' }

/** Bearer-JWT security requirement, for the auth-gated routes. */
const AUTHED = [{ bearerAuth: [] }]

/**
 * Bearer-token security requirement for Flux Social website routes. Same
 * `Authorization: Bearer` mechanism as `AUTHED`, but the token is the opaque
 * website session from `POST /fluxsocial/exchange`, not a game JWT — hence the
 * separate scheme in the generated spec.
 */
const WEBSITE_AUTHED = [{ fluxSocialAuth: [] }]

// Cache policy: public account DTOs are read constantly (friends, profiles,
// nametags) and change rarely, so a few seconds of edge cache absorbs the
// burst without visibly stale profiles. Self/bulk stay no-store: toggles and
// settings must reflect instantly, never from a cache.
const PUBLIC_ACCOUNT_CACHE = 'public, max-age=5, s-maxage=15, stale-while-revalidate=30'
const NO_STORE = 'private, no-store, max-age=0'

/**
 * Public profile aggregate: everything a Flux profile page renders, in ONE
 * request. Replaces the page's waterfall of `/account/:id` + `/account/:id/bio`
 * + `/fluxsocial/photos/public/:id` + `/fluxsocial/tokens/public/:id` (+ a
 * rooms list) — each a separate browser RTT, tokens hopping accounts→econ.
 * Wave 1: account + privacy in parallel. Wave 2: rooms, photos and the econ
 * balance in parallel (tokens degrade to null instead of 502ing the page).
 * Same exposure as the endpoints it replaces: public account DTO + bio,
 * public rooms/photos gated by their privacy toggles, public token balance.
 */
async function publicProfile(c: Context<App>, accountId: number, stored?: Account | null) {
	const [accountRow, privacy] = await Promise.all([
		stored !== undefined ? Promise.resolve(stored) : getAccount(c.env.DB, accountId),
		getPrivacy(c.env.DB, accountId),
	])
	if (!accountRow) return c.json({ success: false, error: 'no such player' }, 404)
	const [rooms, photos, tokens, prog, friendRow, roomRow] = await Promise.all([
		privacy.showRooms ? roomCards(c.env.DB, accountId, true) : Promise.resolve([]),
		privacy.showPhotos ? publicPhotoCards(c.env.DB, accountId) : Promise.resolve([]),
		econTokenBalance(c, accountId),
		// Real level/XP (no progression row = level 1, 0 XP, same as game).
		c.env.DB.prepare('SELECT level, xp FROM progression WHERE account_id = ?1')
			.bind(accountId).first<{ level: number; xp: number }>().catch(() => null),
		c.env.DB.prepare('SELECT COUNT(*) AS n FROM relationship WHERE relationship_type = 3 AND (requester_id = ?1 OR target_id = ?1)')
			.bind(accountId).first<{ n: number }>().catch(() => null),
		c.env.DB.prepare('SELECT COUNT(*) AS n FROM room WHERE creator_account_id = ?1 AND is_dorm IS NOT 1')
			.bind(accountId).first<{ n: number }>().catch(() => null),
	])
	c.header('Cache-Control', 'public, max-age=5, stale-while-revalidate=30')
	return c.json({
		account: { ...toAccountDto(accountRow), bio: accountRow.bio ?? '' },
		privacy,
		rooms,
		photos,
		tokens,
		level: prog?.level ?? 1,
		xp: prog?.xp ?? 0,
		friendCount: friendRow?.n ?? 0,
		roomCount: roomRow?.n ?? rooms.length,
	})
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

	// The website (`www`) is a browser origin calling these endpoints directly, the way
	// rec.net's own site called the game's API — so the responses need CORS headers or
	// the browser discards them. `origin: '*'` is deliberate and safe HERE because these
	// endpoints authenticate with a bearer token in the `Authorization` header, never a
	// cookie: a hostile page can't read another origin's stored token, so there is no
	// ambient credential for `*` to expose. Do not add cookie auth without narrowing it.
	.use('*', withDefaultCors())

	// Public profile/search/stats reads declare Cache-Control: public, but a
	// Worker response is not shared-cached unless the worker uses the Cache
	// API — without this every profile open rebuilt the answer from D1.
	// Shared key + background refresh at the declared lifetime; private and
	// no-store responses (self/bulk/session routes) are never stored.
	.use(
		'*',
		withPublicEdgeCache({
			fetchSelf: (request, env, ctx) => app.fetch(request, env as never, ctx as never),
		})
	)

	.onError(withOnError())
	.notFound(withNotFound())

	// Root health check.
	.get(
		'/',
		describeRoute({
			tags: ['Meta'],
			summary: 'Health check',
			responses: { 200: json(HealthResponse, 'Service is up') },
		}),
		(c) => c.json({ service: 'accounts', status: 'ok' })
	)

	// ---- Emoji config --------------------------------------------------------
	// The picker the client fills its displayEmoji grid from. A BARE array — no
	// `{ success, error, value }` envelope and no wrapper object; the client parses the
	// response body itself as the list.
	.get(
		'/emojiConfig/whitelistedEmojis',
		describeRoute({
			tags: ['Config'],
			summary: 'Emoji a player may use as their displayEmoji',
			description: [
				'A bare JSON array of emoji, in the order the client draws them. Static — not',
				'auth-gated, and identical for every player.',
			].join(' '),
			responses: { 200: json(WhitelistedEmojis, 'The whitelisted emoji, in picker order') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800')
			return c.json(WHITELISTED_EMOJIS)
		}
	)

	// ---- Self account --------------------------------------------------------
	.get(
		'/account/me',
		describeRoute({
			tags: ['Self'],
			summary: 'The caller’s own account',
			description: [
				'The private self DTO, including owner-only fields (email, remaining username',
				'changes). An account with no stored row falls back to a synthesized default.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(SelfAccountDto, 'The caller’s account'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// Load the stored account, falling back to a synthesized default.
			const account = (await getAccount(c.env.DB, id)) ?? defaultAccount(id)
			c.header('Cache-Control', NO_STORE)
			return c.json(toSelfAccountDto(account))
		}
	)

	// ---- Search --------------------------------------------------------------
	// Prefix-search accounts by username (`?name=`). Returns a bare array of public
	// account DTOs, ordered alphabetically. Registered before `/account/:id` so the
	// static `search` path wins over the param route.
	.get(
		'/account/search',
		describeRoute({
			tags: ['Lookup'],
			summary: 'Prefix-search accounts by username',
			description: 'Case-insensitive prefix match on username, ordered alphabetically.',
			parameters: [
				{
					name: 'name',
					in: 'query',
					required: false,
					description: 'Username prefix; empty matches nothing meaningful',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(AccountDto.array(), 'Matching public accounts') },
		}),
		async (c) => {
			const name = c.req.query('name') ?? ''
			const accounts = await searchAccounts(c.env.DB, name)
			c.header('Cache-Control', PUBLIC_ACCOUNT_CACHE)
			return c.json(accounts.map(toAccountDto))
		}
	)

	// ---- Bulk / single lookup ------------------------------------------------
	// Register the static `bulk` path before the `/account/:id` param route.
	.get('/account/bulk', describeRoute(bulkRouteSpec('query')), bulkAccounts)
	// The 2023 client asks for its friends list as a POST with the ids in a
	// form-urlencoded body — the same `id=1&id=2&…` it would put in a query string,
	// moved off the URL because a few hundred friends overflow it. GET is the same
	// lookup and stays for callers (and docs) that prefer it.
	.post('/account/bulk', describeRoute(bulkRouteSpec('body')), bulkAccounts)

	.get(
		'/account/:id/bio',
		describeRoute({
			tags: ['Lookup'],
			summary: 'A player’s bio',
			parameters: [
				{
					name: 'id',
					in: 'path',
					required: true,
					description: 'Account id; non-numeric is 400',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(BioResponse, 'The bio (empty string when unset)'),
				400: { description: 'Non-numeric id (empty body)' },
			},
		}),
		async (c) => {
			const accountId = Number.parseInt(c.req.param('id'), 10)
			if (Number.isNaN(accountId)) return c.body(null, 400)
			// Bio is stored on the account JSON (set via PUT /account/me/bio).
			const account = await getAccount(c.env.DB, accountId)
			c.header('Cache-Control', PUBLIC_ACCOUNT_CACHE)
			return c.json({ accountId, bio: account?.bio ?? '' })
		}
	)

	.get(
		'/account/:id',
		describeRoute({
			tags: ['Lookup'],
			summary: 'A single public account',
			description: 'An id with no stored row falls back to a synthesized default account.',
			parameters: [
				{
					name: 'id',
					in: 'path',
					required: true,
					description: 'Account id; non-numeric is 400',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(AccountDto, 'The public account'),
				400: { description: 'Non-numeric id (empty body)' },
			},
		}),
		async (c) => {
			const accountId = Number.parseInt(c.req.param('id'), 10)
			if (Number.isNaN(accountId)) return c.body(null, 400)
			// Load the stored account, falling back to a synthesized default.
			c.header('Cache-Control', PUBLIC_ACCOUNT_CACHE)
			return c.json(
				toAccountDto((await getAccount(c.env.DB, accountId)) ?? defaultAccount(accountId))
			)
		}
	)

	// ---- Create --------------------------------------------------------------
	.post(
		'/account/create',
		describeRoute({
			tags: ['Self'],
			summary: 'Create an account',
			description: [
				'Mints a new account with an auto-assigned random username (players don’t choose',
				'one initially). Not auth-gated. `platformId` is parsed but not yet persisted. Seeds',
				'the player in Orientation with their device class and client version before the first',
				'matchmake.',
			].join(' '),
			requestBody: form(CreateAccountRequest, 'Platform fields'),
			responses: { 200: json(CreateAccountResult, 'The created account, in a result envelope') },
		}),
		async (c) => {
			// The platform id is parsed for fidelity but is not yet stored here.
			const platform = await formField(c, 'platform')
			await formField(c, 'platformId')
			const deviceClassText =
				(await formField(c, 'deviceClass')) || (await formField(c, 'device_class'))
			const version = await formField(c, 'ver')

			// Persist a new account with an auto-assigned random username (players
			// don't choose one initially).
			const platforms = Number.parseInt(platform, 10)
			const parsedDeviceClass = Number.parseInt(deviceClassText, 10)
			const deviceClass =
				Number.isSafeInteger(parsedDeviceClass) && parsedDeviceClass >= 0 ? parsedDeviceClass : 0
			const account = await createAccount(c.env.DB, {
				platforms: Number.isNaN(platforms) ? 0 : platforms,
			})
			// The game loads Orientation locally after account creation and expects the
			// match heartbeat to see the same sentinel instance it was given at signup.
			try {
				await seedNewAccountInOrientation(
					c.env.DB,
					account.accountId,
					Number.isNaN(platforms) ? 0 : platforms,
					deviceClass,
					version
				)
			} catch (err) {
				logger.error('failed to seed new account in Orientation', {
					accountId: account.accountId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
			return c.json({ success: true, value: toAccountDto(account) })
		}
	)

	// ---- Parental control ----------------------------------------------------
	.get(
		'/parentalcontrol/me',
		describeRoute({
			tags: ['Self'],
			summary: 'The caller’s parental-control flags',
			description: 'Nothing stores parental controls yet; purchases are always allowed.',
			security: AUTHED,
			responses: {
				200: json(ParentalControl, 'Parental-control flags'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			c.header('Cache-Control', 'private, max-age=300')
			return c.json({ accountId: id, disallowInAppPurchases: true })
		}
	)

	// Privacy settings for an account. A bare `{}` fails the client's deserializer
	// ("Deserialization returned null") — it needs the fields, so echo the id back and
	// report recent history as visible. Nothing stores per-player privacy yet.
	.get(
		'/accountprivacysettings/:id{[0-9]+}',
		describeRoute({
			tags: ['Lookup'],
			summary: 'An account’s privacy settings',
			description: [
				'Nothing stores per-player privacy yet; the id is echoed and recent history is',
				'reported visible (a bare `{}` fails the client’s deserializer).',
			].join(' '),
			parameters: [
				{
					name: 'id',
					in: 'path',
					required: true,
					description: 'Account id (digits only)',
					schema: { type: 'string', pattern: '^[0-9]+$' },
				},
			],
			responses: { 200: json(PrivacySettings, 'Privacy settings') },
		}),
		(c) =>
			c.json({
				accountId: Number.parseInt(c.req.param('id'), 10),
				isRecentHistoryVisible: true,
			})
	)

	// ---- Profile mutations ---------------------------------------------------
	// Set the player's display name (persisted on the account row).
	.put(
		'/account/me/displayname',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set display name',
			description: 'Persisted and broadcast via an AccountUpdate notification.',
			security: AUTHED,
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: {
					description: 'Empty, over 15 characters, non-alphanumeric, or profane (empty body)',
				},
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		// An EMPTY 400, which is what this route already answered for an empty name: it
		// acks with a bare SuccessResponse and has never sent the client a body on
		// failure, so enforcing the schema doesn't change what a refusal looks like.
		validator('form', DisplayNameRequest, (r, c) => (r.success ? undefined : c.body(null, 400))),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const { displayName } = c.req.valid('form')
			const account = await updateAccount(c.env.DB, id, { displayName })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// Change the caller's username. Rejects a name already taken by another account,
	// and requires the account to have username changes remaining. On success the
	// new name is persisted and the remaining-changes counter is decremented.
	.put(
		'/account/me/username',
		describeRoute({
			tags: ['Profile'],
			summary: 'Change username',
			description: [
				'Letters and digits only, at most 50 characters, and free of profanity (the same',
				'word list as `api`’s `POST /api/sanitize/v1/isPure`). Rejects a name taken by another',
				'account and requires a remaining change; on success the name is persisted and',
				'the counter decremented. Always HTTP 200 — failures carry a message in `error`',
				'(see the UsernameResult envelope).',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(UsernameResult, 'Result envelope (success or a validation error)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		// Shape is checked before the handler runs, so a rejected name costs no D1 read and
		// — the part that matters — can never spend one of the account's rationed changes.
		// The message is relayed rather than zod's issue array: `nameRejection` writes the
		// sentence the player reads, and nothing can render an array of issues.
		// `c` is annotated so the hook's context matches this app's bindings, and `error` is
		// Standard Schema's flat issue list rather than a zod error object.
		validator('form', UsernameRequest, (r, c: Context<App>) =>
			r.success
				? undefined
				: usernameResult(c, r.error[0]?.message ?? 'That username cannot be used.')
		),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const { username } = c.req.valid('form')

			// Duplicate check first (case-insensitive); keeping your own name is allowed.
			const existing = await getAccountByUsername(c.env.DB, username)
			if (existing && existing.accountId !== id) {
				return usernameResult(c, 'That username is already taken.')
			}

			const account = (await getAccount(c.env.DB, id)) ?? defaultAccount(id)
			// Re-choosing the name already on the account (website signup, then
			// the game prompts Choose username because playersettings were never
			// synced) is a no-op success: never burn a rationed change for it.
			if (account.username && username.toLowerCase() === account.username.toLowerCase()) {
				if (
					!accountSetup(account).credentials &&
					(await getPasswordHash(c.env.DB, id))
				) {
					const healed = await updateAccount(c.env.DB, id, {
						setup: { ...accountSetup(account), credentials: true },
					})
					return usernameResult(c, '', toAccountDto(healed))
				}
				return usernameResult(c, '', toAccountDto(account))
			}

			// Then require a remaining change.
			const remaining = account.availableUsernameChanges ?? DEFAULT_USERNAME_CHANGES
			if (remaining <= 0) {
				return usernameResult(c, 'You have no username changes remaining.')
			}

			// Account-creation credentials step: choosing a username completes
			// it once a password also exists (the game posts username and
			// password as separate calls, either order — changepassword flips
			// the same flag from its side). Without this, an in-game signup
			// (create_account with no username/password) kept
			// setup.credentials=false forever and needsSetup never cleared.
			const hasPassword = (await getPasswordHash(c.env.DB, id)) !== null
			const updated = await updateAccount(c.env.DB, id, {
				username,
				displayName: username,
				availableUsernameChanges: remaining - 1,
				...(hasPassword
					? { setup: { ...accountSetup(account), credentials: true } }
					: {}),
			})
			await pushAccountUpdate(c, updated)
			return usernameResult(c, '', toAccountDto(updated))
		}
	)

	// Set the player's email (persisted on the account row; surfaced by /account/me).
	.post(
		'/account/me/email',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set email',
			description: 'Persisted; surfaced only by `/account/me`. Not broadcast.',
			security: AUTHED,
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Not a syntactically valid address (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		validator('form', EmailRequest, (r, c) => (r.success ? undefined : c.body(null, 400))),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const { email } = c.req.valid('form')
			const account = await updateAccount(c.env.DB, id, { email })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// Set the player's phone (persisted on the account row).
	.post(
		'/account/me/phone',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set phone number',
			description: 'Persisted on the account row. Not broadcast.',
			security: AUTHED,
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Empty phone (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		validator('form', PhoneRequest, (r, c) => (r.success ? undefined : c.body(null, 400))),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const { phone } = c.req.valid('form')
			const account = await updateAccount(c.env.DB, id, { phone })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// Set the player's identityFlags bitmask (persisted; surfaced by /account/me).
	// `identityFlags` is part of the public account DTO, so the update has to be pushed
	// — see the note on personalpronouns below.
	.put(
		'/account/me/identityflags',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set identity flags',
			description: [
				'`identityFlags` bitmask. In the public DTO, so the update is broadcast via',
				'AccountUpdate.',
			].join(' '),
			security: AUTHED,
			requestBody: form(IdentityFlagsRequest, 'The identityFlags bitmask'),
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Non-numeric identityFlags (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const identityFlags = Number.parseInt((await formField(c, 'identityFlags')).trim(), 10)
			if (Number.isNaN(identityFlags)) return c.body(null, 400)
			const account = await updateAccount(c.env.DB, id, { identityFlags })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// Set the player's personalPronouns (posted as `pronounFlags`; persisted).
	// The response body carries no account, so the client only learns the new value from
	// the `SelfAccountUpdate`/`AccountUpdate` the hub pushes — without it the player's own
	// UI (and every other client, since personalPronouns is in the public DTO) keeps
	// showing the old pronouns until something else refetches the account.
	.put(
		'/account/me/personalpronouns',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set personal pronouns',
			description: [
				'Posted as `pronounFlags`. The response carries no account, so the client learns',
				'the new value only from the broadcast AccountUpdate.',
			].join(' '),
			security: AUTHED,
			requestBody: form(PronounsRequest, 'The pronounFlags bitmask'),
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Non-numeric pronounFlags (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const personalPronouns = Number.parseInt((await formField(c, 'pronounFlags')).trim(), 10)
			if (Number.isNaN(personalPronouns)) return c.body(null, 400)
			const account = await updateAccount(c.env.DB, id, { personalPronouns })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	.put(
		'/account/me/bio',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set bio',
			description: 'Free text up to 255 characters; empty is allowed. Persisted and broadcast.',
			security: AUTHED,
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Bio over 255 characters (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		// Refused rather than truncated: silently storing half a sentence reads as data loss.
		validator('form', BioRequest, (r, c) => (r.success ? undefined : c.body(null, 400))),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const { bio } = c.req.valid('form')
			const account = await updateAccount(c.env.DB, id, { bio })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// The emoji shown beside the player's display name. The body is a single field —
	// `displayEmoji=%F0%9F%A4%AA` — and the value is checked against the same list
	// `GET /emojiConfig/whitelistedEmojis` serves, then stored in that list's CANONICAL
	// form: `displayEmoji` is compared as a plain string, and the client highlights the
	// current pick by matching it against the picker list it fetched, so a stored value
	// that differs only by a variation selector highlights nothing.
	//
	// Broadcast like every other public-DTO mutation here — the emoji rides along in the
	// AccountUpdate payload, so it redraws beside the name without a refetch.
	.put(
		'/account/me/emoji',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set display emoji',
			description: [
				'Persists the emoji shown beside the display name and broadcasts it in the',
				'AccountUpdate payload. The value must be one the whitelist serves; an empty value',
				'clears the pick.',
			].join(' '),
			security: AUTHED,
			requestBody: form(EmojiRequest, 'A whitelisted emoji, or "" to clear'),
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Not a whitelisted emoji (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const submitted = (await formField(c, 'displayEmoji')).trim()
			// An empty value clears the pick; anything else has to be on the list.
			const displayEmoji = submitted === '' ? '' : resolveWhitelistedEmoji(submitted)
			if (displayEmoji === null) return c.body(null, 400)
			const account = await updateAccount(c.env.DB, id, { displayEmoji })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// The profile banner — the wide image behind the header on a player's profile. Same
	// shape as the avatar below: the body names an image the player has already uploaded
	// (the client posts one of their own photos, `sharecamera/<date>/<uuid>.jpg`), so this
	// stores a key and never bytes.
	//
	// Broadcasts the AccountUpdate like every other profile mutation here — the banner rides
	// along in the DTO payload, so anyone looking at the profile redraws it without a refetch.
	.put(
		'/account/me/bannerimage',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set profile banner image',
			description:
				'Persists the banner object key and broadcasts it in the AccountUpdate payload. The ' +
				'key names an image the player already uploaded — typically one of their own photos ' +
				'(`sharecamera/…`) — so nothing is uploaded here.',
			security: AUTHED,
			requestBody: form(BannerImageRequest, 'The banner object key'),
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Empty imageName (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const imageName = await formField(c, 'imageName')
			if (!imageName) return c.body(null, 400)
			const account = await updateAccount(c.env.DB, id, { bannerImage: imageName })
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	.put(
		'/account/me/profileimage',
		describeRoute({
			tags: ['Profile'],
			summary: 'Set profile image',
			description: 'Persists the avatar object key and broadcasts it in the AccountUpdate payload.',
			security: AUTHED,
			requestBody: form(ProfileImageRequest, 'The avatar object key'),
			responses: {
				200: json(SuccessResponse, 'Updated'),
				400: { description: 'Empty imageName (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const imageName = await formField(c, 'imageName')
			if (!imageName) return c.body(null, 400)
			// Persist the new avatar key on the account row and fire the AccountUpdate
			// websocket (the new profileImage rides along in the DTO payload).
			const current = (await getAccount(c.env.DB, id)) ?? defaultAccount(id)
			const account = await updateAccount(c.env.DB, id, {
				profileImage: imageName,
				setup: { ...accountSetup(current), avatar: true },
			})
			await pushAccountUpdate(c, account)
			// Ack carries the fresh self DTO: a response-driven profile toggle
			// previously got only {success} and kept the old value until re-entry.
			return c.json({ success: true, ...toSelfAccountDto(account) })
		}
	)

	// ---- Flux Social account linking -----------------------------------------
	// Real server-backed pairing between a Flux Rec game account and the Flux
	// Social website ("flux perring"). The in-game client mints a 6-digit
	// one-time code (`POST /account/me/fluxsocial/linkcode`); the player types it
	// into the website, which exchanges it for an opaque session token
	// (`POST /fluxsocial/exchange`). The token rides `Authorization: Bearer` on
	// later website calls. Unlinking deletes the session row — instant
	// revocation. Relinking (a fresh exchange) replaces it.
	//
	// Codes and tokens are stored as SHA-256 hashes only, mirroring the
	// refresh_tokens pattern. See apps/accounts/src/fluxsocial-db.ts and
	// apps/auth/migrations/0010_fluxsocial.sql.
	.post(
		'/account/me/fluxsocial/linkcode',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Mint a Flux Social pairing code',
			description: [
				'Generates a 6-digit one-time code the player types into the Flux Social',
				'website (Settings → Connect Flux account). The raw code is returned ONCE —',
				'only its hash is stored. Single-use, expires after 600 seconds, and minting',
				'a new code invalidates any previous unconsumed one.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(FluxSocialLinkCodeResponse, 'The raw pairing code, shown once'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const code = await issueLinkCode(c.env.DB, id)
			return c.json({ code, expiresIn: LINK_CODE_TTL_SECONDS })
		}
	)

	.post(
		'/fluxsocial/exchange',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Exchange a pairing code for a website session',
			description: [
				'The Flux Social website calls this with the 6-digit code the player generated',
				'in-game. The code is the credential — no auth header needed. Single-use: a',
				'code burns whether it succeeds or was expired. Success mints an opaque',
				'website session token (returned ONCE) bound to the account that generated the',
				'code. Throttled per IP against brute force.',
			].join(' '),
			requestBody: jsonBody(FluxSocialExchangeRequest, 'The 6-digit pairing code shown in-game'),
			responses: {
				200: json(FluxSocialExchangeResponse, 'Website session token, returned once'),
				400: { description: 'Unknown or malformed code (empty body)' },
				410: { description: 'Code expired (empty body)' },
				429: { description: 'Too many attempts from this IP (empty body)' },
			},
		}),
		async (c) => {
			const ip = clientIp(c)
			if (!(await checkExchangeThrottle(c.env.DB, ip))) return c.body(null, 429)
			const code = (await requestField(c, 'code')).trim()
			if (!/^\d{6}$/.test(code)) return c.body(null, 400)
			const result = await redeemLinkCode(c.env.DB, code)
			if (!result.ok) return c.body(null, result.reason === 'expired' ? 410 : 400)
			await clearExchangeThrottle(c.env.DB, ip)
			const token = await issueWebsiteSession(c.env.DB, result.accountId)
			const account = (await getAccount(c.env.DB, result.accountId)) ?? defaultAccount(result.accountId)
			return c.json({
				token,
				accountId: account.accountId,
				username: account.username,
				displayName: account.displayName,
				profileImage: account.profileImage,
				isJunior: account.isJunior === true,
				setup: accountSetup(account),
				linkedAt: new Date().toISOString(),
			})
		}
	)


	// Website signup: ONE account everywhere. Flux Social collects
	// username/display name/email/password only — NO birthday on the website.
	// Birthday is asked in the game only (junior/normal there). Same
	// credentials sign in to the game, where username/password fields are
	// skipped (setup flags); birthday + avatar + Orientation remain.
	// Rate-limited per IP via the exchange throttle; username uniqueness and
	// all field validation are server-side.
	.post('/fluxsocial/signup', async (c) => {
		const ip = clientIp(c)
		if (!(await checkExchangeThrottle(c.env.DB, ip))) {
			return c.json({ success: false, error: 'Too many attempts — wait a minute and try again.' }, 429)
		}
		const username = (await requestField(c, 'username')).trim()
		const displayName = (await requestField(c, 'displayName')).trim()
		const email = (await requestField(c, 'email')).trim()
		const password = await requestField(c, 'password')
		if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
			return c.json({ success: false, error: 'Username must be 3-20 characters of letters, numbers, or underscore.' }, 400)
		}
		if (!displayName || displayName.length > 32 || /[\u0000-\u001f\u007f]/.test(displayName)) {
			return c.json({ success: false, error: 'Enter a display name (max 32 characters).' }, 400)
		}
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			return c.json({ success: false, error: 'Enter a valid email address.' }, 400)
		}
		if (password.length < 6) {
			return c.json({ success: false, error: 'Password must be at least 6 characters.' }, 400)
		}
		if (await getAccountByUsername(c.env.DB, username)) {
			return c.json({ success: false, error: 'That username is already taken.' }, 409)
		}
		const isJunior = false
		const account = await createAccount(c.env.DB, {
			username,
			displayName,
			email,
			isJunior,
			profileImage: 'DefaultProfileImage.jpg',
			signupIp: ip === 'unknown' ? undefined : ip,
			lastLoginIp: ip === 'unknown' ? undefined : ip,
			setup: { credentials: true, birthday: false, avatar: false, orientationSeeded: false },
		})
		await setPasswordHash(c.env.DB, account.accountId, await hashPassword(password))
		// Orientation works from day one: seed presence like a game signup.
		try {
			await seedNewAccountInOrientation(c.env.DB, account.accountId, 0, 2, GAME_VERSION)
			await updateAccount(c.env.DB, account.accountId, {
				setup: { credentials: true, birthday: false, avatar: false, orientationSeeded: true },
			})
		} catch (err) {
			logger.error('failed to seed website signup in Orientation', {
				accountId: account.accountId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
		await clearExchangeThrottle(c.env.DB, ip)
		const token = await issueWebsiteSession(c.env.DB, account.accountId)
		return c.json({
			success: true,
			token,
			accountId: account.accountId,
			username: account.username,
			displayName: account.displayName,
			profileImage: account.profileImage,
			isJunior,
			setup: { credentials: true, birthday: false, avatar: false, orientationSeeded: true },
			linkedAt: new Date().toISOString(),
		})
	})

	// Birthday step IN THE GAME ONLY (game signups + website accounts on
	// first game sign-in). Never on the website. Set-once: a birthday can never be edited afterwards, so a junior
	// cannot age themselves up. Under 13 => junior (locked chat/DMs/uploads).
	.post('/account/me/birthday', async (c) => {
		const id = await authedId(c)
		if (id === null) return unauthorized(c)
		const raw =
			(await requestField(c, 'birthday')) ||
			(await requestField(c, 'date_of_birth')) ||
			(await requestField(c, 'dateOfBirth'))
		const birthday = parseBirthday(raw)
		if (!birthday) return c.json({ success: false, error: 'invalid birthday' }, 400)
		const account = (await getAccount(c.env.DB, id)) ?? defaultAccount(id)
		if (account.birthday) {
			return c.json({ success: false, error: 'birthday already set' }, 409)
		}
		const isJunior = isJuniorBirthday(birthday)
		const updated = await updateAccount(c.env.DB, id, {
			birthday,
			isJunior,
			setup: { ...accountSetup(account), birthday: true },
		})
		await pushAccountUpdate(c, updated)
		return c.json({ success: true, isJunior, value: toSelfAccountDto(updated) })
	})

	.post(
		'/fluxsocial/link-credentials',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Link by Flux Rec username + password',
			description: [
				'The Flux Social website calls this with the same username + password the',
				'player signs in to the game with, so one credential pair covers both and',
				'no pairing code is needed. Verified against the game account’s stored',
				'hash (never stored); success mints the same website session token as the',
				'pairing-code exchange. Throttled per IP against brute force, and a failure',
				'never says whether the username or the password was wrong.',
			].join(' '),
			requestBody: jsonBody(
				FluxSocialLinkCredentialsRequest,
				'Flux Rec username + password'
			),
			responses: {
				200: json(FluxSocialExchangeResponse, 'Website session token, returned once'),
				400: { description: 'Missing username or password (empty body)' },
				401: { description: 'Unknown username or wrong password (empty body)' },
				429: { description: 'Too many attempts from this IP (empty body)' },
			},
		}),
		async (c) => {
			const ip = clientIp(c)
			if (!(await checkExchangeThrottle(c.env.DB, ip))) return c.body(null, 429)
			const username = (await requestField(c, 'username')).trim()
			const password = await requestField(c, 'password')
			if (!username || !password) return c.body(null, 400)
			const account = await getAccountByUsername(c.env.DB, username)
			const storedHash = account ? await getPasswordHash(c.env.DB, account.accountId) : null
			if (!account || !storedHash || !(await verifyPassword(password, storedHash))) {
				return c.body(null, 401)
			}
			try {
				await clearExchangeThrottle(c.env.DB, ip)
				const token = await issueWebsiteSession(c.env.DB, account.accountId)
				return c.json({
					token,
					accountId: account.accountId,
					username: account.username,
					displayName: account.displayName,
					profileImage: account.profileImage,
					isJunior: account.isJunior === true,
					setup: accountSetup(account),
					linkedAt: new Date().toISOString(),
				})
			} catch (error) {
				console.error('link-credentials session issue failed', error)
				return c.json(
					{ success: false, error: `session issue failed: ${String(error).slice(0, 200)}` },
					500
				)
			}
		}
	)

	// Permanent connection: a signed-in Flux user is connected, full stop.
	// No pairing code, no Connect button, no waiting. The site presents its
	// Firebase ID token on sign-in / page load and gets a fresh website
	// session for the SAME game account, so a lost/expired local token, a
	// new browser, or a transient backend error can never strand a signed-in
	// user in a "not connected" state.
	//
	// Identity proof (never the client-writable profile field alone):
	//  - fluxrec-<id>@flux.sitey.my Firebase account (created only from the
	//    game password) + profile accountId/username matching the game
	//    account + a website session already exists for that account (it was
	//    legitimately connected once: signup, username sign-in, or pairing).
	//    The existing-session requirement blocks pre-creating that Firebase
	//    email for a game account that has never connected.
	//  - OR a verified Firebase email equal to the game account's email,
	//    with the profile naming that account (Google / email sign-in).
	.post('/fluxsocial/session-from-signin', async (c) => {
		const header = c.req.header('Authorization') ?? ''
		const idToken = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
		if (!idToken) return c.body(null, 401)
		const payload = await verifyFirebaseIdToken(idToken, c.env.FIREBASE_JWKS_JSON)
		if (payload === null || typeof payload.sub !== 'string') return c.body(null, 401)
		const uid = payload.sub
		const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : ''

		const firestoreBase =
			c.env.FIRESTORE_BASE_URL ??
			'https://firestore.googleapis.com/v1/projects/flux-544a6/databases/(default)/documents'
		let fields: Record<string, { integerValue?: string; stringValue?: string }> = {}
		try {
			const res = await fetch(`${firestoreBase}/users/${encodeURIComponent(uid)}`, {
				headers: { Authorization: `Bearer ${idToken}` },
			})
			if (res.ok) {
				const profile = (await res.json()) as { fields?: typeof fields }
				fields = profile.fields ?? {}
			}
		} catch {
			// Profile unreadable: only the fluxrec-email proof below can pass,
			// and it needs the profile too, so this ends as 403, not a crash.
		}
		const profileAccountId = Number(fields.fluxRecAccountId?.integerValue ?? 0)
		const profileUsername = String(fields.username?.stringValue ?? '').toLowerCase()
		const emailMatch = /^fluxrec-(\d+)@flux\.sitey\.my$/.exec(email)
		const accountId = emailMatch ? Number(emailMatch[1]) : profileAccountId
		if (!accountId) return c.json({ success: false, error: 'no Flux Rec account for this sign-in' }, 403)
		const account = await getAccount(c.env.DB, accountId)
		if (!account) return c.json({ success: false, error: 'no Flux Rec account for this sign-in' }, 403)

		let proven = false
		if (emailMatch) {
			proven =
				profileAccountId === accountId &&
				profileUsername !== '' &&
				profileUsername === account.username.toLowerCase() &&
				(await hasWebsiteSession(c.env.DB, accountId))
		} else if (payload.email_verified === true && email !== '') {
			proven =
				profileAccountId === accountId &&
				String(account.email ?? '').toLowerCase() === email
		}
		if (!proven) return c.json({ success: false, error: 'sign-in does not prove this Flux Rec account' }, 403)

		const token = await issueWebsiteSession(c.env.DB, accountId)
		return c.json({
			token,
			accountId: account.accountId,
			username: account.username,
			displayName: account.displayName,
			profileImage: account.profileImage,
			isJunior: account.isJunior === true,
			setup: accountSetup(account),
			linkedAt: new Date().toISOString(),
		})
	})

	.get(
		'/fluxsocial/me',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Who the website session belongs to',
			description: [
				'Validates the website session token the site keeps in storage (call on page',
				'load). A 401 means the session was revoked or expired — the site should show',
				'the "link again" state.',
			].join(' '),
			security: WEBSITE_AUTHED,
			responses: {
				200: json(FluxSocialMeResponse, 'The linked account and its privacy settings'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			try {
				const id = await websiteSessionId(c)
				if (id === null) return unauthorized(c)
				const [stored, privacy] = await Promise.all([
					getAccount(c.env.DB, id),
					getPrivacy(c.env.DB, id),
				])
				const account = stored ?? defaultAccount(id)
				return c.json({
					accountId: account.accountId,
					username: account.username,
					displayName: account.displayName,
					profileImage: account.profileImage,
					isJunior: account.isJunior === true,
					setup: accountSetup(account),
					isDeveloper: account.isDeveloper === true,
					isModerator: account.isModerator === true,
					isVolunteerModerator: account.isVolunteerModerator === true,
					isVerified: account.isVerified === true,
					privacy,
				})
			} catch (error) {
				console.error('fluxsocial/me failed', error)
				return c.json(
					{ success: false, error: `me failed: ${String(error).slice(0, 200)}` },
					500
				)
			}
		}
	)

	.get(
		'/fluxsocial/status',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Flux Social link status',
			description:
				'Whether the account has a live website session, plus its privacy settings. ' +
				'Accepts either the game JWT or the website session token.',
			security: WEBSITE_AUTHED,
			responses: {
				200: json(FluxSocialStatusResponse, 'Link status and privacy settings'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			const [linked, privacy] = await Promise.all([
				hasWebsiteSession(c.env.DB, id),
				getPrivacy(c.env.DB, id),
			])
			return c.json({ linked, privacy })
		}
	)

	.get(
		'/fluxsocial/rooms',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "Linked account's game rooms",
			description:
				'The rooms created by the linked game account, including private ones. ' +
				'Respects the show_rooms privacy toggle. For the Flux Social website to show ' +
				'"your rooms" on the Flux Rec page.',
			security: WEBSITE_AUTHED,
			responses: {
				200: json(JsonObject, 'Rooms owned by the linked account'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await websiteSessionId(c)
			if (id === null) return unauthorized(c)
			const privacy = await getPrivacy(c.env.DB, id)
			if (!privacy.showRooms) return c.json({ rooms: [] })
			return c.json({ rooms: await roomCards(c.env.DB, id, false) })
		}
	)

	.get(
		'/fluxsocial/photos',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "Linked account's in-game photos",
			description:
				'Photos taken in-game (ShareCamera) by the linked game account. ' +
				'Respects the show_photos privacy toggle. Image bytes served via the img worker. ' +
				'Each photo carries its `visibility` (public/private); no explicitly-set row means ' +
				'private — an in-game photo stays owner-only until the player posts it to the feed.',
			security: WEBSITE_AUTHED,
			responses: {
				200: json(JsonObject, 'Photos taken by the linked account'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await websiteSessionId(c)
			if (id === null) return unauthorized(c)
			const privacy = await getPrivacy(c.env.DB, id)
			if (!privacy.showPhotos) return c.json({ photos: [] })
			const [visibilities, rows] = await Promise.all([
				getPhotoVisibilities(c.env.DB, id).catch(
					() => new Map<number, 'public' | 'private'>()
				),
				photoRows(c.env.DB, id),
			])
			const parsed = rows
				.map((r) => {
					try {
						return JSON.parse(r.data) as Record<string, unknown>
					} catch {
						return null
					}
				})
				.filter((d): d is Record<string, unknown> => d !== null)
			const names = await roomNames(c.env.DB, parsed.map((d) => d.RoomId as number))
			const photos = parsed.map((d) =>
				photoCard(
					d,
					effectivePhotoVisibility(d, visibilities),
					names.get(Number(d.RoomId)) ?? null
				)
			)
			return c.json({ photos })
		}
	)

	// Lightweight creator cards for room listings: the website's Public Rooms
	// grid needs a name/avatar per room creator, and the full profile
	// aggregate (rooms + photos + a token-balance econ call) per creator is
	// far too heavy for that. One batched account read, public fields only;
	// ids with no account row (seeded template creators) are simply absent.
	.get(
		'/fluxsocial/stats',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Live players online + total accounts (public)',
			responses: { 200: json(JsonObject, 'Players online and account total') },
		}),
		async (c) => {
			const pdb = (c.env.DB as unknown as { withSession?: (s: string) => D1Database }).withSession?.('first-primary') ?? c.env.DB
			const now = Math.floor(Date.now() / 1000)
			const [presence, total] = await Promise.all([
				pdb.prepare('SELECT data FROM presence WHERE expires_at > ?1').bind(now)
					.all<{ data: string }>().catch(() => ({ results: [] as { data: string }[] })),
				pdb.prepare('SELECT COUNT(*) AS n FROM account').first<{ n: number }>().catch(() => null),
			])
			const onlineIds = new Set<number>()
			for (const r of presence.results ?? []) {
				try { const d = JSON.parse(r.data); if (typeof d.accountId === 'number') onlineIds.add(d.accountId) } catch {}
			}
			// Presence is near-live: short cache so "online now" moves within
			// seconds (was max-age=15 + stale-while-revalidate=60).
			c.header('Cache-Control', 'public, max-age=5, stale-while-revalidate=10')
			return c.json({ playersOnline: onlineIds.size, accounts: total?.n ?? 0 })
		}
	)

	.get(
		'/fluxsocial/creators/public',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Public creator cards by account id (batch)',
			description:
				'`?ids=121,135` — username, display name and profile image for each ' +
				'account that exists, for labelling room cards with their creator.',
			responses: {
				200: json(JsonObject, 'Creator cards for the ids that exist'),
			},
		}),
		async (c) => {
			const ids = [
				...new Set(
					(c.req.query('ids') ?? '')
						.split(',')
						.map((part) => Number.parseInt(part, 10))
						.filter((id) => Number.isInteger(id) && id > 0)
				),
			].slice(0, 50)
			const accounts = ids.length > 0 ? await getAccountsByIds(c.env.DB, ids) : []
			c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
			return c.json({
				creators: accounts.map((account) => ({
					accountId: account.accountId,
					username: account.username,
					displayName: account.displayName,
					profileImage: account.profileImage,
				})),
			})
		}
	)

	.get(
		'/fluxsocial/tokens/public/:accountId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "A game account's token balance (public)",
			description:
				'The in-game token balance for the Flux profile header — same tokens ' +
				'as in Flux Rec, synced live from econ.',
			responses: {
				200: json(JsonObject, 'Token balance'),
				502: { description: 'The econ worker could not be reached' },
			},
		}),
		async (c) => {
			const accountId = Number(c.req.param('accountId'))
			const tokens = await econTokenBalance(c, accountId)
			if (tokens === null) return c.json({ success: false, error: 'balance unavailable' }, 502)
			return c.json({ accountId, tokens })
		}
	)

	.get(
		'/fluxsocial/photos/room/:roomId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "A room's public in-game photos",
			description:
				'Public photos taken in one room, newest first, with caption and ' +
				'photographer. Effective visibility (in-game Public toggle or ' +
				'website row) decides; private photos never appear. Respects ' +
				"each photographer's show_photos privacy toggle.",
			responses: {
				200: json(JsonObject, "The room's public photos"),
			},
		}),
		async (c) => {
			const roomId = Number(c.req.param('roomId'))
			const rows = await c.env.DB.prepare(
				'SELECT data FROM image WHERE room_id = ?1 ORDER BY rowid DESC LIMIT 200'
			)
				.bind(roomId)
				.all<{ data: string }>()
				.catch(() =>
					c.env.DB.prepare(
						"SELECT data FROM image WHERE json_extract(data, '$.RoomId') = ?1 ORDER BY rowid DESC LIMIT 200"
					)
						.bind(roomId)
						.all<{ data: string }>()
				)
			const parsed = (rows.results ?? [])
				.map((r) => {
					try {
						return JSON.parse(r.data) as Record<string, unknown>
					} catch {
						return null
					}
				})
				.filter((d): d is Record<string, unknown> => d !== null && Number(d.Type ?? 1) === 1)
			// Explicit website rows can hide an Accessibility=1 photo;
			// check them per photographer (few distinct owners per room).
			const owners = [...new Set(parsed.map((d) => Number(d.PlayerId)).filter((n) => n > 0))]
			const visByOwner = new Map<number, Map<number, 'public' | 'private'>>()
			const hidden = new Set<number>()
			await Promise.all(
				owners.map(async (ownerId) => {
					const [vis, privacy] = await Promise.all([
						getPhotoVisibilities(c.env.DB, ownerId).catch(
							() => new Map<number, 'public' | 'private'>()
						),
						getPrivacy(c.env.DB, ownerId).catch(() => null),
					])
					visByOwner.set(ownerId, vis)
					if (privacy && !privacy.showPhotos) hidden.add(ownerId)
				})
			)
			const names = await roomNames(c.env.DB, [roomId])
			const photos = parsed
				.filter((d) => {
					const ownerId = Number(d.PlayerId)
					if (hidden.has(ownerId)) return false
					return (
						effectivePhotoVisibility(
							d,
							visByOwner.get(ownerId) ?? new Map()
						) === 'public'
					)
				})
				.slice(0, 60)
				.map((d) => ({
					...photoCard(d, 'public', names.get(roomId) ?? null),
					photographerId: Number(d.PlayerId) || null,
				}))
			return c.json({ photos })
		}
	)

	.get(
		'/fluxsocial/photos/public/:accountId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "A game account's public in-game photos",
			description:
				'Public-visibility photos for the profile Photos tab. Respects the ' +
				'show_photos privacy toggle; private photos never leave the owner session.',
			responses: {
				200: json(JsonObject, 'Public photos for the account'),
			},
		}),
		async (c) => {
			const accountId = Number(c.req.param('accountId'))
			const privacy = await getPrivacy(c.env.DB, accountId)
			if (!privacy.showPhotos) return c.json({ photos: [] })
			return c.json({ photos: await publicPhotoCards(c.env.DB, accountId) })
		}
	)

	.get(
		'/fluxsocial/profile/public/:accountId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Public profile aggregate by account id',
			description:
				'Account + bio + privacy + public rooms + public photos + token balance ' +
				'in one request, for the Flux profile page. Rooms/photos respect their ' +
				'privacy toggles; tokens is null when econ is unreachable.',
			responses: {
				200: json(JsonObject, 'The public profile aggregate'),
				404: { description: 'No such player' },
			},
		}),
		(c) => publicProfile(c, Number(c.req.param('accountId')))
	)

	// Username form: exact indexed lookup, so a profile URL needs no
	// prefix-search round trip (and no client-side exact-match filtering).
	.get(
		'/fluxsocial/profile/public/by-username/:username',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Public profile aggregate by username',
			description: 'Same aggregate as profile/public/:accountId, resolved by exact username.',
			responses: {
				200: json(JsonObject, 'The public profile aggregate'),
				404: { description: 'No such player' },
			},
		}),
		async (c) => {
			const account = await getAccountByUsername(c.env.DB, c.req.param('username'))
			if (!account) return c.json({ success: false, error: 'no such player' }, 404)
			return publicProfile(c, account.accountId, account)
		}
	)

	.get(
		'/fluxsocial/photo/:imageId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'One in-game photo (share-link landing)',
			description:
				'The photo behind a camera share link. Public photos are readable by ' +
				'anyone; private ones only with the owner website session.',
			responses: {
				200: json(JsonObject, 'The photo'),
				404: { description: 'No such photo, or not public' },
			},
		}),
		async (c) => {
			const imageId = Number.parseInt(c.req.param('imageId'), 10)
			const row = await c.env.DB.prepare('SELECT data FROM image WHERE id = ?1')
				.bind(imageId)
				.first<{ data: string }>()
				.catch(() =>
					c.env.DB.prepare(
						"SELECT data FROM image WHERE json_extract(data, '$.Id') = ?1"
					)
						.bind(imageId)
						.first<{ data: string }>()
				)
			if (!row) return c.json({ success: false, error: 'photo not found' }, 404)
			const d = JSON.parse(row.data)
			const ownerId = Number(d.PlayerId ?? 0)
			const visibilities = await getPhotoVisibilities(c.env.DB, ownerId).catch(
				() => new Map<number, 'public' | 'private'>()
			)
			const visibility = effectivePhotoVisibility(d, visibilities)
			if (visibility !== 'public') {
				const sessionId = await websiteSessionId(c)
				if (sessionId !== ownerId) {
					return c.json({ success: false, error: 'photo not found' }, 404)
				}
			}
			const account = ownerId ? await getAccount(c.env.DB, ownerId) : null
			const names = await roomNames(c.env.DB, [d.RoomId as number])
			return c.json({
				photo: {
					...photoCard(d, visibility, names.get(Number(d.RoomId)) ?? null),
					owner: account
						? {
								accountId: account.accountId,
								username: account.username,
								displayName: account.displayName,
								profileImage: account.profileImage,
							}
						: null,
				},
			})
		}
	)

	.patch(
		'/fluxsocial/photos/:imageId{[0-9]+}',
		describeRoute({
			tags: ['FluxSocial'],
			summary: "Set one in-game photo's visibility",
			description: [
				'Sets a single photo public (on the Flux feed) or private (owner-only).',
				'The Flux site calls this when the player posts a photo to the feed, so the',
				'visibility persists server-side instead of living only in the page state.',
				'Accepts either the game JWT or the website session token. The photo must',
				'belong to the caller, otherwise 404. Anything but public/private is 400.',
			].join(' '),
			security: WEBSITE_AUTHED,
			requestBody: jsonBody(
				FluxSocialPhotoVisibilityRequest,
				'The visibility to set'
			),
			responses: {
				200: json(FluxSocialPhotoVisibilityResponse, 'The photo’s new visibility'),
				400: { description: 'visibility was not public or private' },
				401: UNAUTHORIZED_RESPONSE,
				404: { description: 'No such photo for this account' },
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			const imageId = Number.parseInt(c.req.param('imageId'), 10)
			const body = await requestJson(c)
			const visibility = body?.visibility
			if (visibility !== 'public' && visibility !== 'private') {
				return c.json({ success: false, error: 'visibility must be public or private' }, 400)
			}
			// Ownership via the generated columns, with the json_extract
			// fallback photoRows uses (prod's image table may lack them —
			// without it this PATCH 404'd every website toggle).
			const owned =
				(await c.env.DB.prepare(
					'SELECT id FROM image WHERE id = ?1 AND player_id = ?2'
				)
					.bind(imageId, id)
					.first<{ id: number }>()
					.catch(() => null)) ??
				(await c.env.DB.prepare(
					"SELECT json_extract(data, '$.Id') AS id FROM image " +
						"WHERE json_extract(data, '$.Id') = ?1 AND json_extract(data, '$.PlayerId') = ?2"
				)
					.bind(imageId, id)
					.first<{ id: number }>()
					.catch(() => null))
			if (owned === null || owned === undefined) {
				return c.json({ success: false, error: 'photo not found' }, 404)
			}
			await setPhotoVisibility(c.env.DB, id, imageId, visibility)
			// Converge the game-side toggle: the in-game photo list and
			// room/feed queries read Accessibility, not the website row.
			await c.env.DB.prepare(
				"UPDATE image SET data = json_set(data, '$.Accessibility', CAST(?2 AS INTEGER)) " +
					"WHERE json_extract(data, '$.Id') = ?1"
			)
				.bind(imageId, visibility === 'public' ? 1 : 0)
				.run()
				.catch(() => undefined)
			return c.json({ imageId, visibility })
		}
	)

	// --- Flux-site shop: Flux Rec+ and room boosts for game tokens. ---
	// "Flux tokens" here are the GAME's token balance (econ RecCenterTokens,
	// CurrencyType 2). Flux Coins are the site's own currency and are never
	// spent or granted by these routes. Purchases go through econ's own
	// endpoints over the ECON service binding, so spend/grant logic lives in
	// exactly one place; on success the hub push below tells the game client
	// to refresh live (no room switch or restart).
	.get(
		'/fluxsocial/shop',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Flux-site shop state',
			description:
				'The linked account’s game-token balance, Flux Rec+ state, and what the ' +
				'Flux-site shop sells for tokens. Accepts either the game JWT or the ' +
				'website session token.',
			security: WEBSITE_AUTHED,
			responses: {
				200: json(FluxSocialShopResponse, 'Token balance, Plus state, and the catalog'),
				401: UNAUTHORIZED_RESPONSE,
				502: { description: 'The econ worker could not be reached' },
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			try {
				const [tokens, plusPrice, account] = await Promise.all([
					econTokenBalance(c, id),
					econPlusPrice(c, id),
					getAccount(c.env.DB, id),
				])
				if (tokens === null) throw new Error('econ balance unreadable')
				const accountOrDefault = account ?? defaultAccount(id)
				return c.json({
					tokens,
					hasPlus: isPlusActive(accountOrDefault),
					plusUntil: accountOrDefault.plusUntil ?? null,
					plusPrice,
					items: SHOP_CATALOG.map((item) => ({
						id: item.id,
						name: item.name,
						description: item.description,
						price: item.id === 'plus' ? (plusPrice ?? item.price) : item.price,
						...(item.boosts !== undefined ? { boosts: item.boosts } : {}),
					})),
				})
			} catch {
				return c.json({ success: false, error: 'shop unavailable' }, 502)
			}
		}
	)

	.post(
		'/fluxsocial/shop/purchase',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Buy a shop item for game tokens',
			description: [
				'Buys Flux Rec+ (1 month) or a room-boost pack for the linked game account,',
				'paid from its game-token balance. Plus goes through econ’s PurchaseWithTokens;',
				'boost packs go through econ’s buyItem (storefront 3, the packs’ catalog).',
				'On success the account update is pushed through the notifications hub so the',
				'game client refreshes live. Accepts either the game JWT or the website session',
				'token. A failure AFTER econ charged must never surface as an error — the',
				'response is 200 with tokens null so the site re-fetches the shop state.',
			].join(' '),
			security: WEBSITE_AUTHED,
			requestBody: jsonBody(FluxSocialShopPurchaseRequest, 'The shop item id to buy'),
			responses: {
				200: json(FluxSocialShopPurchaseResponse, 'What was bought and the new balance'),
				400: { description: 'Unknown item, already owned, or insufficient tokens' },
				401: UNAUTHORIZED_RESPONSE,
				409: { description: 'The price changed since the shop state was read' },
				502: { description: 'The econ worker could not be reached' },
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			const body = await requestJson(c)
			const item = SHOP_CATALOG.find((entry) => entry.id === body?.item)
			if (item === undefined) {
				return c.json({ success: false, error: 'unknown shop item' }, 400)
			}
			try {
				const res =
					item.id === 'plus'
						? await econFetch(c, id, '/api/CampusCard/v1/PurchaseWithTokens', {
								method: 'POST',
							})
						: await econFetch(c, id, '/api/storefronts/v2/buyItem', {
								method: 'POST',
								body: JSON.stringify({
									StorefrontType: SHOP_STOREFRONT_TYPE,
									PurchasableItemId: item.purchasableItemId,
									CurrencyType: SHOP_CURRENCY_TYPE,
									RequestedPrice: item.price,
								}),
							})
				if (res.status === 400) {
					const code = await econErrorCode(res)
					if (code === 'insufficient_funds' || code === 'already_owned') {
						return c.json({ success: false, error: code }, 400)
					}
					return c.json({ success: false, error: 'purchase failed' }, 400)
				}
				if (res.status === 409) {
					return c.json({ success: false, error: 'price changed' }, 409)
				}
				if (!res.ok) {
					return c.json({ success: false, error: 'purchase failed' }, 502)
				}
				// Charged. The account row now carries the new Plus state / boost
				// inventory; push it live, then report the fresh balance. If the
				// balance re-read fails, tokens is null (never an error — the
				// purchase already happened).
				const account = (await getAccount(c.env.DB, id)) ?? defaultAccount(id)
				await pushAccountUpdate(c, account)
				const tokens = await econTokenBalance(c, id).catch(() => null)
				return c.json({
					item: item.id,
					tokens,
					hasPlus: isPlusActive(account),
					plusUntil: account.plusUntil ?? null,
					...(item.boosts !== undefined ? { boostsGranted: item.boosts } : {}),
				})
			} catch {
				return c.json({ success: false, error: 'shop unavailable' }, 502)
			}
		}
	)

	.post(
		'/fluxsocial/shop/buy-token-pack',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Buy a token pack with Flux Coins',
			description: [
				'Auth is the caller’s Firebase ID token. The worker reads the Flux',
				'profile from Firestore with that token, debits the pack’s Flux Coins',
				'(updateTime precondition, so concurrent buys cannot double-spend),',
				'credits the game tokens through econ, and pushes the account update',
				'so the game balance refreshes live. If the credit fails after the',
				'debit, the coins are refunded.',
			].join(' '),
			security: WEBSITE_AUTHED,
			requestBody: jsonBody(FluxSocialBuyTokenPackRequest, 'The pack to buy'),
			responses: {
				200: json(FluxSocialBuyTokenPackResponse, 'New token and coin balances'),
				400: { description: 'Unknown pack, insufficient coins, or no linked game account' },
				401: { description: 'Missing or invalid Firebase ID token (empty body)' },
				502: { description: 'Firestore or econ could not be reached' },
			},
		}),
		async (c) => {
			const header = c.req.header('Authorization') ?? ''
			const idToken = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
			if (!idToken) return c.body(null, 401)
			const payload = await verifyFirebaseIdToken(idToken, c.env.FIREBASE_JWKS_JSON)
			if (payload === null || typeof payload.sub !== 'string') return c.body(null, 401)
			const uid = payload.sub
			const body = await requestJson(c)
			const pack = TOKEN_PACKS[String(body?.packId ?? '')]
			if (!pack) return c.json({ success: false, error: 'unknown token pack' }, 400)

			const firestoreBase =
				c.env.FIRESTORE_BASE_URL ??
				'https://firestore.googleapis.com/v1/projects/flux-544a6/databases/(default)/documents'
			const userDocUrl = `${firestoreBase}/users/${encodeURIComponent(uid)}`
			const firestoreHeaders = { Authorization: `Bearer ${idToken}` }

			let profile: { fields?: Record<string, { integerValue?: string }>; updateTime?: string }
			try {
				const res = await fetch(userDocUrl, { headers: firestoreHeaders })
				if (!res.ok) return c.json({ success: false, error: 'profile unreadable' }, 502)
				profile = (await res.json()) as typeof profile
			} catch {
				return c.json({ success: false, error: 'shop unavailable' }, 502)
			}
			const coins = Number(profile.fields?.coins?.integerValue ?? 0)
			const email = typeof payload.email === 'string' ? payload.email : ''
			const emailMatch = /^fluxrec-(\d+)@flux\.sitey\.my$/.exec(email)
			const accountId =
				Number(profile.fields?.fluxRecAccountId?.integerValue ?? 0) ||
				(emailMatch ? Number(emailMatch[1]) : 0)
			if (!accountId) {
				return c.json(
					{ success: false, error: 'Sign in with your Flux Rec account first so tokens land in the game.' },
					400
				)
			}
			if (coins < pack.coins) {
				return c.json(
					{ success: false, error: `Not enough Flux Coins: this pack costs ${pack.coins}, you have ${coins}.` },
					400
				)
			}

			// Daily cap per game account. Flux Coins are still client-credited
			// (Firestore rules are open), so conversion to game tokens is capped
			// until coin crediting moves server-side.
			const day = new Date().toISOString().slice(0, 10)
			await c.env.DB.prepare(
				`CREATE TABLE IF NOT EXISTS flux_token_pack_purchases (
					account_id INTEGER NOT NULL,
					day TEXT NOT NULL,
					packs INTEGER NOT NULL DEFAULT 0,
					PRIMARY KEY (account_id, day)
				)`
			).run()
			const bought = await c.env.DB.prepare(
				'SELECT packs FROM flux_token_pack_purchases WHERE account_id = ? AND day = ?'
			)
				.bind(accountId, day)
				.first<{ packs: number }>()
			if ((bought?.packs ?? 0) >= 3) {
				return c.json(
					{ success: false, error: 'Daily token pack limit reached — try again tomorrow.' },
					429
				)
			}

			const debit = async (newCoins: number, updateTime?: string): Promise<boolean> => {
				const params = new URLSearchParams({ 'updateMask.fieldPaths': 'coins' })
				if (updateTime) params.set('currentDocument.updateTime', updateTime)
				const res = await fetch(`${userDocUrl}?${params}`, {
					method: 'PATCH',
					headers: { ...firestoreHeaders, 'Content-Type': 'application/json' },
					body: JSON.stringify({ fields: { coins: { integerValue: String(newCoins) } } }),
				})
				return res.ok
			}

			try {
				if (!(await debit(coins - pack.coins, profile.updateTime))) {
					return c.json({ success: false, error: 'coin balance changed — try again' }, 409)
				}
				const credit = await econFetch(c, accountId, '/api/fluxsocial/credit-tokens', {
					method: 'POST',
					body: JSON.stringify({
						amount: pack.tokens,
						idempotencyKey: crypto.randomUUID(),
					}),
				})
				if (!credit.ok) {
					await debit(coins).catch(() => false)
					return c.json({ success: false, error: 'credit failed — coins refunded' }, 502)
				}
				const credited = (await credit.json()) as { tokens: number }
				await c.env.DB.prepare(
					`INSERT INTO flux_token_pack_purchases (account_id, day, packs) VALUES (?, ?, 1)
					 ON CONFLICT(account_id, day) DO UPDATE SET packs = packs + 1`
				)
					.bind(accountId, day)
					.run()
				const account = (await getAccount(c.env.DB, accountId)) ?? defaultAccount(accountId)
				await pushAccountUpdate(c, account)
				return c.json({ tokens: credited.tokens, coins: coins - pack.coins, packId: pack.id })
			} catch {
				return c.json({ success: false, error: 'shop unavailable' }, 502)
			}
		}
	)

	.post(
		'/fluxsocial/shop/credit-tokens',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Credit a token pack bought with Flux Coins',
			description: [
				'The site bought a token pack with Flux Coins: the buyTokenPack Cloud',
				'Function debited the coins and minted a Firebase ID token whose signed',
				'`fluxGrant` claims name the game account, token amount and idempotency',
				'key. This route verifies Google’s signature, credits through econ',
				'(idempotent per key, so retries never double-pay), and pushes the',
				'account update through the hub so the game balance refreshes live.',
			].join(' '),
			security: WEBSITE_AUTHED,
			responses: {
				200: json(FluxSocialCreditTokensResponse, 'Resulting token balance'),
				401: { description: 'Missing or invalid grant token (empty body)' },
				502: { description: 'The econ worker could not be reached' },
			},
		}),
		async (c) => {
			const header = c.req.header('Authorization') ?? ''
			const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
			if (!token) return c.body(null, 401)
			const grant = await verifyFluxGrantToken(token, c.env.FIREBASE_JWKS_JSON)
			if (grant === null) return c.body(null, 401)
			try {
				const res = await econFetch(c, grant.accountId, '/api/fluxsocial/credit-tokens', {
					method: 'POST',
					body: JSON.stringify({
						amount: grant.tokens,
						idempotencyKey: grant.idempotencyKey,
					}),
				})
				if (!res.ok) {
					return c.json({ success: false, error: 'credit failed' }, 502)
				}
				const body = (await res.json()) as { tokens: number; applied: boolean }
				const account =
					(await getAccount(c.env.DB, grant.accountId)) ?? defaultAccount(grant.accountId)
				await pushAccountUpdate(c, account)
				return c.json({ tokens: body.tokens, applied: body.applied })
			} catch {
				return c.json({ success: false, error: 'shop unavailable' }, 502)
			}
		}
	)

	.post(
		'/fluxsocial/unlink',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Unlink the Flux Social website session',
			description: [
				'Revokes the website session instantly by deleting it — the stored token',
				'stops working on the next call. Idempotent. Accepts either the game JWT',
				'(unlink from in-game) or the website session token itself (unlink from the',
				'site). Relinking is just a fresh pairing-code exchange.',
			].join(' '),
			security: WEBSITE_AUTHED,
			responses: {
				200: json(SuccessResponse, 'Unlinked'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			await revokeWebsiteSession(c.env.DB, id)
			return c.json({ success: true })
		}
	)

	.get(
		'/fluxsocial/privacy',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Read Flux Social visibility settings',
			description:
				'The visibility toggles the Flux Social website honors. Accepts either the ' +
				'game JWT or the website session token. All default to visible.',
			security: WEBSITE_AUTHED,
			responses: {
				200: json(FluxSocialPrivacySettings, 'The visibility toggles'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			return c.json(await getPrivacy(c.env.DB, id))
		}
	)

	.post(
		'/fluxsocial/privacy',
		describeRoute({
			tags: ['FluxSocial'],
			summary: 'Update Flux Social visibility settings',
			description: [
				'Sets the visibility toggles the Flux Social website honors (profile, rooms,',
				'photos, inventions). Accepts a partial object — omitted toggles keep their',
				'current value. Accepts either the game JWT or the website session token.',
			].join(' '),
			security: WEBSITE_AUTHED,
			requestBody: jsonBody(
				FluxSocialPrivacySettings,
				'The toggles to set; omitted ones are unchanged'
			),
			responses: {
				200: json(FluxSocialPrivacySettings, 'The updated toggles'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await fluxAccountId(c)
			if (id === null) return unauthorized(c)
			const body = await requestJson(c)
			const current = await getPrivacy(c.env.DB, id)
			const next: FluxSocialPrivacy = {
				showProfile: typeof body?.showProfile === 'boolean' ? body.showProfile : current.showProfile,
				showRooms: typeof body?.showRooms === 'boolean' ? body.showRooms : current.showRooms,
				showPhotos: typeof body?.showPhotos === 'boolean' ? body.showPhotos : current.showPhotos,
				showInventions:
					typeof body?.showInventions === 'boolean' ? body.showInventions : current.showInventions,
			}
			await setPrivacy(c.env.DB, id, next)
			return c.json(next)
		}
	)

// Website Messages = the in-game inbox (same D1 thread/message tables the chat
// worker serves), behind the Flux Social session. See fluxsocial-messages.ts.
registerFluxSocialMessages(app)

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare accounts',
					version: '1.0.0',
					description: [
						'Account reads, profile mutations and lookups for recflare, a private-server',
						'reimplementation of the Rec Room backend. Accounts live in the shared `recflare`',
						'D1 database, whose `account` schema is owned by the `auth` worker.',
					].join('\n'),
				},
				servers: [{ url: 'https://accounts.recflare.net', description: 'Production' }],
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'An `access_token` from the auth worker’s `POST /connect/token`.',
						},
						fluxSocialAuth: {
							type: 'http',
							scheme: 'bearer',
							description:
								'A Flux Social website session token from `POST /fluxsocial/exchange` (opaque, not a JWT).',
						},
					},
				},
			},
		})
	)
)

export default app
