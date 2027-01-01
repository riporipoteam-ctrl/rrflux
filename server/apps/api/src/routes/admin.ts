import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'
import { z } from 'zod'

import { deleteBlobs, putBlob } from '@repo/blob-store'
import {
	createGift,
	deletePresence,
	getAccountByUsername,
	getAccountsByIds,
	getGift,
	getPresence,
	getProgression,
	getProgressions,
	getRoomById,
	MAX_LEVEL,
	searchAccounts,
	updateAccount,
} from '@repo/domain'
import { intVar, logger } from '@repo/hono-helpers'

import {
	type AnnouncementPayload,
	type BalanceResponsePayload,
	KickReportCategory,
	type ModerationKickPayload,
} from '../../../notify/src/notification-payloads'
import { NotificationType } from '../../../notify/src/notification-types'

// Token balances live in econ's balance table (shared `recflare` D1). Imported
// cross-worker the same way moderation.ts imports chat/notify modules.
import {
	ALL_PLATFORMS,
	creditCurrency,
	CurrencyType,
	DEFAULT_STARTING_TOKENS,
} from '../../../econ/src/balance-db'
import { grantConsumable, ROOM_BOOST_DESC } from '../../../econ/src/consumables-db'
import {
	clearStoreDiscount,
	discountCoversItem,
	getStoreDiscount,
	isStoreDiscountActive,
	listStoreDiscountAudit,
	parseStoreDiscountInput,
	setStoreDiscount,
	STORE_DISCOUNT_CATEGORIES,
} from '../../../econ/src/store-discount'
import type { StoreDiscount } from '../../../econ/src/store-discount'
import { json, jsonBody } from '../openapi'
import {
	createLoadingScreen,
	deleteLoadingScreen,
	listLoadingScreens,
	setLoadingScreenActive,
} from '../loading-screens-db'
import {
	clientAnnouncementId,
	deleteAnnouncement,
	ensureAnnouncementTable,
	listAnnouncements,
	parseTargetAccountIds,
} from '../announcements-db'
import {
	enqueueClientCommand,
	getClientScreenshot,
	MAX_SCREENSHOT_BASE64_CHARS,
	pollClientCommands,
	storeClientScreenshot,
	type ClientCommand,
} from '../client-commands-db'
import {
	ADMIN_BAN_DETAILS_PREFIX,
	adminBanReason,
	banFromReport,
	createReport,
	ensureReportColumns,
	getActiveBan,
	getBansInForce,
} from '../reports-db'

import type { Context } from 'hono'
import type { App } from '../context'
import { authedId } from '../http'

// Device/platform labels for admin. signup* stamped at creation (auth
// create_account); last* refreshed every login (setLoginContext). Older
// accounts fall back to verified platform / last-seen deviceId.
const PLATFORM_LABELS: Record<number,string>={0:'Steam',1:'Oculus/Quest',2:'PlayStation',3:'Xbox',4:'RecNet',5:'iOS',6:'Android',7:'PC (Standalone)',8:'Pico',101:'Discord'}
const DEVICE_CLASS_LABELS: Record<number,string>={0:'Unknown',1:'VR headset',2:'PC',3:'Mobile',4:'Console'}
function platformLabel(v:unknown):string|null{ if(typeof v==='string'&&v) return v; if(typeof v==='number'&&PLATFORM_LABELS[v]) return PLATFORM_LABELS[v]; return null }
function deviceFields(a:Record<string,unknown>){
 const str=(v:unknown)=>typeof v==='string'&&v?v:null
 const num=(v:unknown)=>typeof v==='number'?v:null
 const source=str(a.signupSource)
 const signupPlatform=platformLabel(a.signupPlatform)??platformLabel(a.platform)??(source==='www'||source==='fluxsocial'?'Website':source==='launcher'?'PC (Ripo Team Launcher)':null)
 const lastPlatform=platformLabel(a.lastPlatform)??platformLabel(a.platform)
 return {
  signupDevice:str(a.signupDevice), signupDeviceClass:num(a.signupDeviceClass),
  signupDeviceLabel:signupPlatform??(num(a.signupDeviceClass)!==null?DEVICE_CLASS_LABELS[num(a.signupDeviceClass)!]??null:null),
  signupPlatform, signupSource:source, signupUserAgent:str(a.signupUserAgent),
  lastDevice:str(a.lastDevice)??str(a.deviceId), lastDeviceClass:num(a.deviceClass),
  lastDeviceLabel:lastPlatform??(num(a.deviceClass)!==null?DEVICE_CLASS_LABELS[num(a.deviceClass)!]??null:null),
  lastPlatform,
  // Currently-playing device = last login device while presence is live;
  // callers null it when offline (online endpoint is live by definition).
  currentDevice:str(a.lastDevice)??str(a.deviceId), currentPlatform:lastPlatform,
 }
}


/**
 * Operator admin API for the RipoBot Discord bot (Owner / Co-Owner commands).
 *
 * Auth is a shared admin key, NOT a player JWT: the caller sends it as the
 * `X-Admin-Key` header, and it must equal the `ADMIN_API_KEY` env var. The key
 * is never logged and never appears in a response body. Every endpoint answers
 * 401 `{ success: false, error: 'unauthorized' }` when the key is missing,
 * wrong, or not configured — deliberately the same answer in all three cases,
 * so a prober learns nothing.
 *
 * All bodies are JSON. Usernames are matched case-insensitively and must belong
 * to an account that already exists — there is no account creation here.
 */

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Constant-time string compare (avoids leaking the key via timing). */
function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false
	let diff = 0
	for (let i = 0; i < a.length; i++) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
	}
	return diff === 0
}

// RipoBot Discord bot admin key: only its SHA-256 hash lives in code.
// The key itself is stored solely in the bot host env (FLUXREC_ADMIN_KEY).
const RIPOBOT_ADMIN_KEY_SHA256 =
	'12c6c40736533af74226c4122b636770b280ccdcacf8f0677008cf66a6ecebe8'

/**
 * Returns null when the request is authorized, otherwise the 401 response to
 * send. Never says WHY it failed.
 */
async function requireAdminKey(c: Context<App>): Promise<Response | null> {
	const configured = c.env.ADMIN_API_KEY
	const presented = c.req.header('X-Admin-Key') ?? ''
	if (configured && presented && timingSafeEqual(presented, configured)) return null
	if (presented) {
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(presented))
		const presentedHash = [...new Uint8Array(digest)]
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('')
		if (timingSafeEqual(presentedHash, RIPOBOT_ADMIN_KEY_SHA256)) return null
	}
	// The in-game Dev Only tools call these with the player's own token. Only the
	// owner accounts are let through, matched by username on the live account row.
	const id = await authedId(c).catch(() => null)
	if (id !== null) {
		const [account] = await getAccountsByIds(c.env.DB, [id]).catch(() => [])
		if (account && OWNER_USERNAMES.has(account.username.toLowerCase())) return null
	}
	// The Flux website admin page calls with the website session token minted by
	// link-credentials (flux_social_links). Same owner-username gate.
	const authHeader = c.req.header('Authorization') ?? ''
	if (authHeader.toLowerCase().startsWith('bearer ')) {
		const token = authHeader.slice('bearer '.length).trim()
		if (token) {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
			const hash = [...new Uint8Array(digest)]
				.map((b) => b.toString(16).padStart(2, '0'))
				.join('')
			const row = await c.env.DB.prepare(
				'SELECT account_id FROM flux_social_links WHERE session_hash = ?1'
			)
				.bind(hash)
				.first<{ account_id: number }>()
				.catch(() => null)
			if (row) {
				const [account] = await getAccountsByIds(c.env.DB, [row.account_id]).catch(() => [])
				if (account && OWNER_USERNAMES.has(account.username.toLowerCase())) return null
			}
		}
	}
	return c.json({ success: false, error: 'unauthorized' }, 401)
}

/** Caller account via game token or website session, or null. */
async function callerAccount(c: Context<App>) {
	const id = await authedId(c).catch(() => null)
	if (id !== null) {
		const [a] = await getAccountsByIds(c.env.DB, [id]).catch(() => [])
		if (a) return a
	}
	const authHeader = c.req.header('Authorization') ?? ''
	if (authHeader.toLowerCase().startsWith('bearer ')) {
		const token = authHeader.slice('bearer '.length).trim()
		if (token) {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
			const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
			const row = await c.env.DB.prepare('SELECT account_id FROM flux_social_links WHERE session_hash = ?1')
				.bind(hash).first<{ account_id: number }>().catch(() => null)
			if (row) {
				const [a] = await getAccountsByIds(c.env.DB, [row.account_id]).catch(() => [])
				if (a) return a
			}
		}
	}
	return null
}
async function requireVolunteerMod(c: Context<App>) {
	const a = await callerAccount(c)
	if (a && (a.isVolunteerModerator === true || OWNER_USERNAMES.has(a.username.toLowerCase()))) return a
	return null
}
// Memoized per isolate: this CREATE ran on every ban-proposal route hit.
let banProposalsEnsured: Promise<void> | null = null
function ensureBanProposals(db: D1Database): Promise<void> {
	if (!banProposalsEnsured) {
		banProposalsEnsured = createBanProposalsTable(db).catch((e) => {
			banProposalsEnsured = null
			throw e
		})
	}
	return banProposalsEnsured
}
async function createBanProposalsTable(db: D1Database) {
	await db.prepare(`CREATE TABLE IF NOT EXISTS ban_proposals (
		id INTEGER PRIMARY KEY AUTOINCREMENT, proposer_id INTEGER NOT NULL,
		target_id INTEGER NOT NULL, target_username TEXT NOT NULL, reason TEXT NOT NULL,
		duration_minutes INTEGER NOT NULL DEFAULT 0, voice_ban INTEGER NOT NULL DEFAULT 0,
		status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, reviewed_at TEXT)`).run()
}


// ---- Gift-everyone batches (tokens / Flux Rec+ for every account) --------
// One row per real (non-dry-run) batch, keyed by the caller's idempotency
// key. The audit INSERT and the grant statements run in ONE D1 batch, so a
// retried request (double tap, network retry, CMO fallback replay) hits the
// primary key, the whole batch rolls back, and the stored result is returned
// instead of granting twice. Dry runs never write a row.
let giftBatchesEnsured: Promise<void> | null = null
function ensureGiftBatches(db: D1Database): Promise<void> {
	if (!giftBatchesEnsured) {
		giftBatchesEnsured = db
			.prepare(
				`CREATE TABLE IF NOT EXISTS admin_gift_batches (
					idempotency_key TEXT PRIMARY KEY,
					kind TEXT NOT NULL,
					amount INTEGER,
					duration_days INTEGER,
					accounts INTEGER NOT NULL,
					actor TEXT NOT NULL,
					created_at TEXT NOT NULL,
					result_json TEXT NOT NULL
				)`
			)
			.run()
			.then(() => undefined)
			.catch((e) => {
				giftBatchesEnsured = null
				throw e
			})
	}
	return giftBatchesEnsured
}

interface GiftBatchRow {
	idempotency_key: string
	kind: string
	amount: number | null
	duration_days: number | null
	accounts: number
	actor: string
	created_at: string
	result_json: string
}

// ---- Admin level sets (audit) --------------------------------------------
// One row per real level change from POST /progression/set. The audit INSERT
// and the progression upsert run in ONE D1 batch, so a set is never applied
// without its audit row (or audited without applying).
let levelSetsEnsured: Promise<void> | null = null
function ensureLevelSets(db: D1Database): Promise<void> {
	if (!levelSetsEnsured) {
		levelSetsEnsured = db
			.prepare(
				`CREATE TABLE IF NOT EXISTS admin_level_sets (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					account_id INTEGER NOT NULL,
					username TEXT NOT NULL,
					previous_level INTEGER NOT NULL,
					previous_xp INTEGER NOT NULL,
					level INTEGER NOT NULL,
					actor TEXT NOT NULL,
					created_at TEXT NOT NULL
				)`
			)
			.run()
			.then(() => undefined)
			.catch((e) => {
				levelSetsEnsured = null
				throw e
			})
	}
	return levelSetsEnsured
}

const GIFT_CONFIRM_PHRASE = 'GIFT EVERYONE'
const MAX_PLUS_MONTHS = 120
const MAX_PLUS_DAYS = 3650

/** Accounts allowed to use the admin tools from inside the game. */
const OWNER_USERNAMES = new Set(['ripo6000', 'fluxrec'])

/**
 * CMO image URL for a stored object key. CMO /img/<key> serves cached
 * bytes when Cloudflare is down and fills from the CF img worker when
 * it is up, so admin pictures keep working in both states; the raw
 * profileImage key is still returned alongside for exactness.
 * Default/blank pictures return null (site renders its initial tile).
 */
export function cmoImageUrl(key: string | null | undefined): string | null {
	const k = (key ?? '').trim()
	if (!k || k === 'DefaultProfileImage.jpg' || /^rec[a-z]+$/i.test(k)) return null
	if (/^https?:\/\//i.test(k)) return k
	return `https://vm-server.madebycmo.com/img/${k.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`
}

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

const UsernameBody = z.object({
	username: z.string().describe('Player username (case-insensitive); must already have a Flux Rec account'),
})

const AdminError = z.object({
	success: z.literal(false),
	error: z.string(),
})

const RankName = z.enum(['volunteer_mod', 'community_mod', 'developer', 'none']).describe(
	"The rank to set: 'community_mod' (moderator tools), 'developer' (dev tools), or 'none' (remove all ranks)"
)

/** Far-future instant used for "never expires" grants. */
const NEVER_EXPIRES_ISO = '9999-12-31T23:59:59.000Z'

/** The system owner account (@FluxRec) — recorded as the issuer of admin bans. */
const OPERATOR_ACCOUNT_ID = 1

/** Upper bound on a single token grant, against fat-finger accidents. */
const MAX_TOKEN_GRANT = 1_000_000
const MAX_ANNOUNCEMENT_IMAGE_BYTES = 4 * 1024 * 1024

const HUB_INSTANCE = 'global'

// ---- Flux Rec+ helpers ------------------------------------------------------

/** Active = flag set and not past its expiry. No plusUntil = legacy
 *  never-expiring grant (Discord claim / manual flag). The ONE definition the
 *  admin surface reports, so search/detail/set can never disagree. */
function isPlusActive(
	account: { hasPlus?: boolean; plusUntil?: string } | null | undefined,
	now = new Date()
): boolean {
	if (account?.hasPlus !== true) return false
	if (!account.plusUntil) return true
	const until = Date.parse(account.plusUntil)
	return Number.isFinite(until) && until > now.getTime()
}

/**
 * Exact-expiry input for a Plus grant: `expires_at` (ISO-8601 datetime) or
 * `expiry_date` (`YYYY-MM-DD`, taken as the END of that day UTC so "expires
 * Jan 31" keeps Plus through Jan 31). Returns the ISO instant, `null` when
 * neither field was sent, or `'invalid'` when sent but unusable / not future.
 */
function parsePlusExpiry(body: Record<string, unknown>, now = new Date()): string | null | 'invalid' {
	const rawAt = typeof body.expires_at === 'string' ? body.expires_at.trim() : ''
	const rawDate = typeof body.expiry_date === 'string' ? body.expiry_date.trim() : ''
	if (!rawAt && !rawDate) return null
	let ms: number
	if (rawDate) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return 'invalid'
		ms = Date.parse(`${rawDate}T23:59:59.000Z`)
	} else {
		ms = Date.parse(rawAt)
	}
	if (!Number.isFinite(ms) || ms <= now.getTime()) return 'invalid'
	// Cap at ~10 years out; forever is duration 0, not a far-future date.
	if (ms > now.getTime() + MAX_PLUS_DAYS * 24 * 60 * 60 * 1000) return 'invalid'
	return new Date(ms).toISOString()
}

/**
 * Instant in-game delivery for an admin token grant: the same
 * StorefrontBalanceUpdate (61) absolute-set frame econ pushes after its own
 * balance changes, so an online player's Watch/store balance updates in
 * place — no reopen, no relog. Ephemeral on purpose: an offline player reads
 * the fresh balance on login, and a queued stale absolute total must never
 * land after a newer one. Best-effort; the grant already committed.
 */
async function pushAdminBalance(c: Context<App>, accountId: number, balance: number): Promise<void> {
	const payload = {
		Balance: balance,
		CurrencyType: CurrencyType.RecCenterTokens,
		Platform: ALL_PLATFORMS,
	} satisfies BalanceResponsePayload
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayerEphemeral(
			accountId,
			NotificationType.StorefrontBalanceUpdate,
			{ ...payload }
		)
	} catch (err) {
		logger.error('failed to push admin balance update', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Instant in-game delivery for an admin Plus grant/removal. Two frames the
 * client already subscribes to, ephemeral (online only):
 *  - CommerceSubscriptionUpdate: the client refetches its subscription;
 *    econ now answers from the account row, so the new Plus (or its removal)
 *    shows in place without reopening Watch or relogging.
 *  - RefreshLogin (PlayerPrivileges.Refresh): the client refreshes its
 *    login, re-stamping the token's `rn.plus` claim for claim-only surfaces.
 */
async function pushAdminPlus(c: Context<App>, accountIds: number[]): Promise<void> {
	if (accountIds.length === 0) return
	const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
	try {
		await hub.notifyPlayersEphemeral(accountIds, NotificationType.CommerceSubscriptionUpdate, {})
		await hub.notifyPlayersEphemeral(accountIds, NotificationType.RefreshLogin, {})
	} catch (err) {
		logger.error('failed to push admin Plus update', {
			accounts: accountIds.length,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/** Account ids with live presence — the online set a bulk gift pushes to. */
async function onlineAccountIds(c: Context<App>): Promise<number[]> {
	const now = Math.floor(Date.now() / 1000)
	const { results } = await c.env.DB.prepare(
		'SELECT data FROM presence WHERE expires_at > ?1'
	)
		.bind(now)
		.all<{ data: string }>()
		.catch(() => ({ results: [] as { data: string }[] }))
	const ids = new Set<number>()
	for (const r of results ?? []) {
		try {
			const parsed = JSON.parse(r.data) as { accountId?: unknown }
			if (typeof parsed.accountId === 'number') ids.add(parsed.accountId)
		} catch {
			/* skip unreadable presence row */
		}
	}
	return [...ids]
}

/** Push fresh balances to every online player after a bulk token gift. */
async function pushOnlineBalances(c: Context<App>): Promise<void> {
	const ids = await onlineAccountIds(c)
	if (ids.length === 0) return
	const marks = ids.map((_, i) => `?${i + 2}`).join(',')
	const { results } = await c.env.DB.prepare(
		`SELECT account_id, amount FROM balance WHERE currency_type = ?1 AND account_id IN (${marks})`
	)
		.bind(CurrencyType.RecCenterTokens, ...ids)
		.all<{ account_id: number; amount: number }>()
		.catch(() => ({ results: [] as { account_id: number; amount: number }[] }))
	await Promise.all((results ?? []).map((r) => pushAdminBalance(c, r.account_id, r.amount)))
}

// /players/online isolate cache (15s). RipoBot's status updater samples this
// endpoint 12 times per 30s cycle (a Dec 20 D1-replica-flap workaround); the
// handler reads first-primary now, so repeat samples inside a cycle only
// re-scan presence/accounts/rooms. Serving the same body for 15s collapses
// that to ~2 scans per isolate per cycle. Skipped under vitest, where tests
// mutate presence between identical calls (same guard as api.app's cache).
const ONLINE_CACHE_MS = 15_000
let onlineCache: { at: number; body: string } | null = null

/** Tell an online player their ban was lifted so the client clears the ban
 *  screen/state immediately — no game restart needed. Mirror of pushAdminBan
 *  with the ModerationUnkick frame (IsBan false, zero duration). */
async function pushAdminUnban(c: Context<App>, accountId: number): Promise<boolean> {
	const frame: ModerationKickPayload = {
		ReportCategory: KickReportCategory.Moderator,
		Duration: 0,
		GameSessionId: 0,
		IsHostKick: false,
		Message: 'Your ban has been lifted. Welcome back to Flux Rec!',
		PlayerIdReporter: OPERATOR_ACCOUNT_ID,
		IsBan: false,
		IsVoiceModAutoban: false,
		IsWarning: false,
		VoteKickReason: '',
		TimeoutStartedAt: null,
	}
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayerEphemeral(
			accountId,
			NotificationType.ModerationUnkick,
			{ ...frame }
		)
		return true
	} catch (err) {
		logger.error('failed to push admin unban', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
		return false
	}
}

/** Immediately remove an online admin-banned player and show the native ban message. */
async function pushAdminBan(
	c: Context<App>,
	accountId: number,
	reason: string,
	durationMinutes: number
): Promise<boolean> {
	const presence = await getPresence<{ roomInstanceId?: number }>(c.env.DB, accountId)
	if (!presence) return false
	const now = new Date().toISOString()
	const durationSeconds = durationMinutes > 0 ? durationMinutes * 60 : 0
	const durationText = durationMinutes > 0 ? ` for ${durationMinutes} minutes` : ' permanently'
	const frame: ModerationKickPayload = {
		ReportCategory: KickReportCategory.Moderator,
		Duration: durationSeconds,
		GameSessionId: presence.roomInstance?.roomInstanceId ?? 0,
		IsHostKick: false,
		Message: `You have been banned${durationText}. Reason: ${reason}`,
		PlayerIdReporter: OPERATOR_ACCOUNT_ID,
		IsBan: true,
		IsVoiceModAutoban: false,
		IsWarning: false,
		VoteKickReason: reason,
		TimeoutStartedAt: now,
	}
	await deletePresence(c.env.DB, accountId)
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayerEphemeral(
			accountId,
			NotificationType.ModerationKick,
			{ ...frame }
		)
		return true
	} catch (err) {
		logger.error('failed to push immediate admin ban', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
		return false
	}
}

/**
 * The roomInstance a presence row carries is the match worker's full instance
 * object (with `roomId`) or, from other writers, just the numeric id. Either
 * way this resolves the room id, or null when the player is in no room (lobby).
 */
function presenceRoomId(roomInstance: unknown): number | null {
	if (typeof roomInstance === 'number') return roomInstance > 0 ? roomInstance : null
	if (roomInstance !== null && typeof roomInstance === 'object') {
		const id = (roomInstance as { roomId?: unknown }).roomId
		return typeof id === 'number' && id > 0 ? id : null
	}
	return null
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const adminRoutes = new Hono<App>({ strict: false })
	// ---- Ranks -----------------------------------------------------------
	// community_mod -> isModerator (backs GET /role/moderator/:id and the token's
	// `moderator` role claim); developer -> isDeveloper (backs /role/developer/:id
	// and the `developer` role claim). The auth worker stamps both claims at
	// sign-in, so the tools unlock on the player's NEXT login, not instantly.
	.post(
		'/api/admin/v1/ranks/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Set a player’s staff rank',
			description: [
				'Grant or remove a Flux Rec staff rank. `community_mod` sets the moderator flag,',
				'`developer` sets the developer flag, `none` clears both. The rank is stored on the',
				'account — the same flags the native `/role/*` lookups and the token `role` claim',
				'read — so the in-game moderator/developer tools unlock for real, not as a label.',
				'Ranks take effect on the player’s next login (roles are stamped into the token at',
				'sign-in). Admin-key only.',
			].join(' '),
			requestBody: jsonBody(
				UsernameBody.extend({ rank: RankName }),
				'Who gets the rank and which rank'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						isModerator: z.boolean(),
						isDeveloper: z.boolean(),
						note: z.string(),
					}),
					'The rank that is now in force'
				),
				400: json(AdminError, 'Bad username or rank'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			const rank = body.rank
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (rank !== 'volunteer_mod' && rank !== 'community_mod' && rank !== 'developer' && rank !== 'none') {
				return c.json(
					{
						success: false as const,
						error: "rank must be 'community_mod', 'developer', or 'none'",
					},
					400
				)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const updated = await updateAccount(c.env.DB, account.accountId, {
				isModerator: rank === 'community_mod' || rank === 'volunteer_mod',
				isDeveloper: rank === 'developer',
				isVolunteerModerator: rank === 'volunteer_mod',
			})
			logger.info('admin rank set', {
				targetAccountId: account.accountId,
				rank,
			})
			return c.json({
				success: true as const,
				username: updated.username,
				accountId: updated.accountId,
				isModerator: updated.isModerator === true,
				isDeveloper: updated.isDeveloper === true,
				note: 'Takes effect on the player’s next login (roles are stamped into the token at sign-in).',
			})
		}
	)
	// ---- Progression -----------------------------------------------------
	.post(
		'/api/admin/v1/progression/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Set a player’s Flux Rec level',
			description:
				'Sets an existing player to a level from 1 through 50 (the progression cap), resets XP within that level to zero, records the change in the admin_level_sets audit table, and pushes the updated progression to the player so their in-game level bar moves immediately. Level is stored with XP-in-level (not lifetime XP), so level L / 0 XP is exactly the threshold for L. Does not write xp_history, so XP-earned-today and progression-event records are untouched, and does not mint or open a level reward box. Admin/owner only.',
			requestBody: jsonBody(
				UsernameBody.extend({
					level: z.number().int().min(1).max(MAX_LEVEL),
				}),
				'Player username and target level'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						previousLevel: z.number(),
						previousXp: z.number(),
						level: z.number(),
						xp: z.number(),
					}),
					'The level now stored for the player'
				),
				400: json(AdminError, 'Bad username or level'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			let level = body.level
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			// In-game owner tools send add_levels (relative) instead of an absolute level.
			if (level === undefined && typeof body.add_levels === 'number' && Number.isInteger(body.add_levels)) {
				const target = await getAccountByUsername(c.env.DB, username)
				if (!target) return c.json({ success: false as const, error: 'no such player' }, 404)
				const cur = await getProgression(c.env.DB, target.accountId)
				const curLevel = cur.Level
				level = Math.max(1, Math.min(MAX_LEVEL, curLevel + body.add_levels))
			}
			if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > MAX_LEVEL) {
				return c.json({ success: false as const, error: `level must be an integer from 1 to ${MAX_LEVEL}` }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const before = await getProgression(c.env.DB, account.accountId)
			const caller = await callerAccount(c).catch(() => null)
			const actor = caller?.username ?? 'admin-key'
			await ensureLevelSets(c.env.DB)
			// Progression upsert + audit row in ONE batch: never applied unaudited.
			// Deliberately NO xp_history row — an admin set is not earned XP, so
			// xpEarnedToday and the progression-event record stay coherent.
			await c.env.DB.batch([
				c.env.DB
					.prepare(
						`INSERT INTO progression (account_id, level, xp) VALUES (?1, ?2, 0)
						 ON CONFLICT (account_id) DO UPDATE SET level = excluded.level, xp = 0`
					)
					.bind(account.accountId, level),
				c.env.DB
					.prepare(
						'INSERT INTO admin_level_sets (account_id, username, previous_level, previous_xp, level, actor, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
					)
					.bind(
							account.accountId,
							account.username,
							before.Level,
							before.XP,
							level,
							actor,
							new Date().toISOString()
						),
			])
			try {
				await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
					account.accountId,
					NotificationType.PlayerProgressionLevelUpdate,
					{ PlayerId: account.accountId, Level: level, XP: 0 }
				)
			} catch (error) {
				logger.error('failed to push admin progression update', {
					accountId: account.accountId,
					error: error instanceof Error ? error.message : String(error),
				})
			}
			logger.info('admin progression level set', {
				targetAccountId: account.accountId,
				previousLevel: before.Level,
				level,
				actor,
			})
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				previousLevel: before.Level,
				previousXp: before.XP,
				level,
				xp: 0,
			})
		}
	)

	.get(
		'/api/admin/v1/progression',
		describeRoute({
			tags: ['Admin'],
			summary: 'A player’s current level (admin)',
			description:
				'The level and XP-in-level currently stored for a player, for the admin Levels control. Admin/owner only.',
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						level: z.number(),
						xp: z.number(),
						maxLevel: z.number(),
					}),
					'The player’s current progression'
				),
				400: json(AdminError, 'Bad username'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const username = (c.req.query('username') ?? '').trim()
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const progression = await getProgression(c.env.DB, account.accountId)
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				level: progression.Level,
				xp: progression.XP,
				maxLevel: MAX_LEVEL,
			})
		}
	)
	.get(
		'/api/admin/v1/progression/history',
		describeRoute({
			tags: ['Admin'],
			summary: 'Recent admin level sets',
			description: 'The last 20 level changes from the admin_level_sets audit table. Admin/owner only.',
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						sets: z.array(
							z.object({
								username: z.string(),
								accountId: z.number(),
								previousLevel: z.number(),
								level: z.number(),
								actor: z.string(),
								createdAt: z.string(),
							})
						),
					}),
					'Recent level sets, newest first'
				),
				401: json(AdminError, 'Missing or wrong admin key'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			await ensureLevelSets(c.env.DB)
			const { results } = await c.env.DB.prepare(
				'SELECT account_id, username, previous_level, level, actor, created_at FROM admin_level_sets ORDER BY id DESC LIMIT 20'
			).all<{
				account_id: number
				username: string
				previous_level: number
				level: number
				actor: string
				created_at: string
			}>()
			return c.json({
				success: true as const,
				sets: results.map((r) => ({
					username: r.username,
					accountId: r.account_id,
					previousLevel: r.previous_level,
					level: r.level,
					actor: r.actor,
					createdAt: r.created_at,
				})),
			})
		}
	)

	// ---- Screen sharing --------------------------------------------------
	.post(
		'/api/admin/v1/screenshare/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Allow or deny a player screen sharing',
			description:
				'Sets the account flag that auth converts into the native `screenshare` token role. Takes effect on the next login. Admin-key only.',
			requestBody: jsonBody(
				UsernameBody.extend({ allowed: z.boolean() }),
				'Player and desired screen-sharing access'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						allowed: z.boolean(),
						note: z.string(),
					}),
					'The screen-sharing permission now stored'
				),
				400: json(AdminError, 'Bad username or allowed value'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (typeof body.allowed !== 'boolean') {
				return c.json({ success: false as const, error: 'allowed must be a boolean' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const updated = await updateAccount(c.env.DB, account.accountId, {
				canScreenshare: body.allowed,
			})
			logger.info('admin screenshare permission set', {
				targetAccountId: account.accountId,
				allowed: body.allowed,
			})
			return c.json({
				success: true as const,
				username: updated.username,
				accountId: updated.accountId,
				allowed: updated.canScreenshare === true,
				note: 'Takes effect on the player’s next login.',
			})
		}
	)

	// ---- Verification badge ------------------------------------------------
	// Sets `isVerified` on the account blob. In game the badge is the
	// influencer partner badge: econ's /api/influencerpartnerprogram/*
	// endpoints read this flag live (verified ids list, tier 1 vs 0), and
	// the account DTO carries it as `isVerified`. Admin-key only.
	.post(
		'/api/admin/v1/verified/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Grant or remove a player’s verification badge',
			description:
				'Sets the account `isVerified` flag — the verification badge, shown in game as the influencer partner badge (econ influencer tier 1). Econ reads the flag live, so the badge applies on the client’s next influencer-list refresh. Admin-key only.',
			requestBody: jsonBody(
				UsernameBody.extend({ isVerified: z.boolean() }),
				'Player and desired verification state'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						isVerified: z.boolean(),
						note: z.string(),
					}),
					'The verification state now stored'
				),
				400: json(AdminError, 'Bad username or isVerified value'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (typeof body.isVerified !== 'boolean') {
				return c.json({ success: false as const, error: 'isVerified must be a boolean' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const updated = await updateAccount(c.env.DB, account.accountId, {
				isVerified: body.isVerified,
			})
			logger.info('admin verified badge set', {
				targetAccountId: account.accountId,
				isVerified: body.isVerified,
			})
			return c.json({
				success: true as const,
				username: updated.username,
				accountId: updated.accountId,
				isVerified: updated.isVerified === true,
				note: 'Econ serves the badge live; clients pick it up on their next influencer-list refresh.',
			})
		}
	)

	// ---- Global room loading screen ---------------------------------------
	.post('/api/admin/v1/loading-screen/set', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied

		let form: FormData
		try {
			form = await c.req.formData()
		} catch {
			return c.json({ success: false as const, error: 'multipart_form_required' }, 400)
		}
		const title = String(form.get('title') ?? '').trim()
		const subtitle = String(form.get('subtitle') ?? '').trim()
		if (title.length === 0 || title.length > 120 || subtitle.length === 0 || subtitle.length > 240) {
			return c.json({ success: false as const, error: 'title_or_subtitle_invalid' }, 400)
		}
		const image = form.get('image')
		if (!(image instanceof File)) {
			return c.json({ success: false as const, error: 'image_must_be_a_file' }, 400)
		}
		if (image.size === 0 || image.size > MAX_ANNOUNCEMENT_IMAGE_BYTES) {
			return c.json({ success: false as const, error: 'image_size_invalid' }, 413)
		}
		const mime = image.type.toLowerCase()
		const ext = mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : null
		if (ext === null) {
			return c.json({ success: false as const, error: 'image_must_be_png_or_jpeg' }, 415)
		}

		const imageBytes = await image.arrayBuffer()
		const signature = new Uint8Array(imageBytes.slice(0, 8))
		const isPng =
			ext === '.png' &&
			signature.length === 8 &&
			[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
				(byte, index) => signature[index] === byte
			)
		const isJpeg =
			ext === '.jpg' && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
		if (!isPng && !isJpeg) {
			return c.json({ success: false as const, error: 'image_content_invalid' }, 415)
		}

		const previous = await c.env.DB.prepare(
			'SELECT data FROM global_loading_screen WHERE id = 1'
		).first<{ data: string }>()
		const imageName = `loading-screens/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`
		try {
			await putBlob(c.env, 'IMAGES', imageName, imageBytes, { contentType: mime })
		} catch (error) {
			logger.error('failed to store global loading screen image', {
				error: error instanceof Error ? error.message : String(error),
			})
			return c.json({ success: false as const, error: 'image_storage_failed' }, 503)
		}

		const updatedAt = new Date().toISOString()
		const data = JSON.stringify({
			ImageName: imageName,
			Title: title,
			Subtitle: subtitle,
			UpdatedAt: updatedAt,
		})
		try {
			await c.env.DB.prepare(
				`INSERT INTO global_loading_screen (id, data) VALUES (1, ?1)
				 ON CONFLICT(id) DO UPDATE SET data = excluded.data`
			)
				.bind(data)
				.run()
		} catch (error) {
			await deleteBlobs(c.env, 'IMAGES', imageName).catch(() => {})
			logger.error('failed to save global loading screen', {
				error: error instanceof Error ? error.message : String(error),
			})
			return c.json({ success: false as const, error: 'loading_screen_storage_failed' }, 503)
		}

		if (previous) {
			try {
				const oldName = (JSON.parse(previous.data) as { ImageName?: unknown }).ImageName
				if (typeof oldName === 'string' && oldName.startsWith('loading-screens/')) {
					await deleteBlobs(c.env, 'IMAGES', oldName)
				}
			} catch (error) {
				logger.warn('failed to remove replaced global loading screen image', {
					error: error instanceof Error ? error.message : String(error),
				})
			}
		}
		return c.json({ success: true as const, imageName, title, subtitle, updatedAt })
	})
	.post('/api/admin/v1/loading-screen/clear', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied

		const previous = await c.env.DB.prepare(
			'SELECT data FROM global_loading_screen WHERE id = 1'
		).first<{ data: string }>()
		await c.env.DB.prepare('DELETE FROM global_loading_screen WHERE id = 1').run()
		if (previous) {
			try {
				const imageName = (JSON.parse(previous.data) as { ImageName?: unknown }).ImageName
				if (typeof imageName === 'string' && imageName.startsWith('loading-screens/')) {
					await deleteBlobs(c.env, 'IMAGES', imageName)
				}
			} catch (error) {
				logger.warn('failed to remove cleared global loading screen image', {
					error: error instanceof Error ? error.message : String(error),
				})
			}
		}
		return c.json({ success: true as const, cleared: true as const })
	})
	// ---- Loading screens (multiple, rotating) ------------------------------
	// Published promos shown while switching rooms. The rooms worker serves
	// every active screen in the room's LoadScreens array; the client rotates.
	.post('/api/admin/v1/loading-screens/create', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		let form: FormData
		try {
			form = await c.req.formData()
		} catch {
			return c.json({ success: false as const, error: 'multipart_form_required' }, 400)
		}
		const title = String(form.get('title') ?? '').trim()
		const description = String(form.get('description') ?? form.get('subtitle') ?? '').trim()
		if (title.length === 0 || title.length > 120 || description.length > 240) {
			return c.json({ success: false as const, error: 'title_or_description_invalid' }, 400)
		}
		// Duration: preset pill or custom months+days. Missing = permanent
		// (backward compatible with the original publish form).
		const duration = String(form.get('duration') ?? 'permanent').trim().toLowerCase()
		const presetMs: Record<string, number> = {
			'1h': 60 * 60 * 1000,
			'1d': 24 * 60 * 60 * 1000,
			'7d': 7 * 24 * 60 * 60 * 1000,
			'30d': 30 * 24 * 60 * 60 * 1000,
		}
		let expiresAt: string | null = null
		if (duration === 'permanent' || duration === '') {
			expiresAt = null
		} else if (duration in presetMs) {
			expiresAt = new Date(Date.now() + presetMs[duration]).toISOString()
		} else if (duration === 'custom') {
			const months = Number(form.get('custom_months') ?? 0)
			const days = Number(form.get('custom_days') ?? 0)
			if (
				!Number.isInteger(months) ||
				!Number.isInteger(days) ||
				months < 0 ||
				days < 0 ||
				months > 120 ||
				days > 3650 ||
				months + days === 0
			) {
				return c.json({ success: false as const, error: 'duration_invalid' }, 400)
			}
			const expiry = new Date()
			expiry.setMonth(expiry.getMonth() + months)
			expiry.setDate(expiry.getDate() + days)
			expiresAt = expiry.toISOString()
		} else {
			return c.json({ success: false as const, error: 'duration_invalid' }, 400)
		}
		const image = form.get('image')
		if (!(image instanceof File)) {
			return c.json({ success: false as const, error: 'image_must_be_a_file' }, 400)
		}
		if (image.size === 0 || image.size > MAX_ANNOUNCEMENT_IMAGE_BYTES) {
			return c.json({ success: false as const, error: 'image_size_invalid' }, 413)
		}
		const mime = image.type.toLowerCase()
		const ext = mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : null
		if (ext === null) {
			return c.json({ success: false as const, error: 'image_must_be_png_or_jpeg' }, 415)
		}
		const imageBytes = await image.arrayBuffer()
		const signature = new Uint8Array(imageBytes.slice(0, 8))
		const isPng =
			ext === '.png' &&
			signature.length === 8 &&
			[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
				(byte, index) => signature[index] === byte
			)
		const isJpeg =
			ext === '.jpg' && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
		if (!isPng && !isJpeg) {
			return c.json({ success: false as const, error: 'image_content_invalid' }, 415)
		}
		const imageName = `loading-screens/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`
		try {
			await putBlob(c.env, 'IMAGES', imageName, imageBytes, { contentType: mime })
		} catch (error) {
			logger.error('failed to store loading screen image', {
				error: error instanceof Error ? error.message : String(error),
			})
			return c.json({ success: false as const, error: 'image_storage_failed' }, 503)
		}
		try {
			const screen = await createLoadingScreen(c.env.DB, { title, description, imageName, expiresAt })
			return c.json({ success: true as const, screen })
		} catch (error) {
			await deleteBlobs(c.env, 'IMAGES', imageName).catch(() => {})
			logger.error('failed to save loading screen', {
				error: error instanceof Error ? error.message : String(error),
			})
			return c.json({ success: false as const, error: 'loading_screen_storage_failed' }, 503)
		}
	})
	.get('/api/admin/v1/loading-screens/list', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const screens = await listLoadingScreens(c.env.DB)
		const now = Date.now()
		return c.json({
			success: true as const,
			screens: screens.map((s) => {
				const expiry = s.expiresAt ? Date.parse(s.expiresAt) : NaN
				return {
					...s,
					imageUrl: cmoImageUrl(s.imageName) ?? '',
					expired: Number.isFinite(expiry) && expiry <= now,
					remainingMs: Number.isFinite(expiry) ? Math.max(0, expiry - now) : null,
				}
			}),
		})
	})
	.post('/api/admin/v1/loading-screens/delete', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const id = typeof body.id === 'string' ? body.id : ''
		if (!id) return c.json({ success: false as const, error: 'id is required' }, 400)
		const removed = await deleteLoadingScreen(c.env.DB, id)
		if (!removed) return c.json({ success: false as const, error: 'no such loading screen' }, 404)
		if (removed.imageName.startsWith('loading-screens/')) {
			await deleteBlobs(c.env, 'IMAGES', removed.imageName).catch(() => {})
		}
		return c.json({ success: true as const, deleted: removed.id })
	})
	.post('/api/admin/v1/loading-screens/toggle', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const id = typeof body.id === 'string' ? body.id : ''
		if (!id || typeof body.active !== 'boolean') {
			return c.json({ success: false as const, error: 'id and active are required' }, 400)
		}
		const screen = await setLoadingScreenActive(c.env.DB, id, body.active)
		if (!screen) return c.json({ success: false as const, error: 'no such loading screen' }, 404)
		return c.json({ success: true as const, screen })
	})
	// ---- Flux Rec+ membership ---------------------------------------------
	// Plus is account.hasPlus + plusSince/plusUntil. Econ answers the
	// subscription from that row (not only the login token's rn.plus claim),
	// and a grant pushes CommerceSubscriptionUpdate + RefreshLogin, so an
	// online player gets Plus in place — no relog, no Watch reopen. (Before:
	// claim-only, so a grant to an online player silently did nothing until
	// their next login — "sometimes doesn't give".)
	.post(
		'/api/admin/v1/membership/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Grant or remove Flux Rec+ membership',
			description: [
				'Give a player Flux Rec+ by exact expiry (`expires_at` ISO datetime or',
				'`expiry_date` YYYY-MM-DD, end of that day UTC), by `duration_days`, or by',
				'`duration_months` (30 days each; 0 = never expires; -1 or `remove:true`',
				'removes it). Durations EXTEND an active membership from its current expiry',
				'and never shorten it; an exact expiry sets that date as given. Online',
				'players are pushed the update instantly. Admin-key only.',
			].join(' '),
			requestBody: jsonBody(
				UsernameBody.extend({
					duration_months: z
						.number()
						.int()
						.optional()
						.describe('Months of membership (1, 2, 12, …), 0 = never expires, -1 = remove'),
					duration_days: z
						.number()
						.int()
						.positive()
						.max(MAX_PLUS_DAYS)
						.optional()
						.describe('Days of membership instead of months'),
					expires_at: z
						.string()
						.optional()
						.describe('Exact expiry instant, ISO-8601 (must be in the future)'),
					expiry_date: z
						.string()
						.optional()
						.describe('Exact expiry date YYYY-MM-DD; Plus runs through the end of that day UTC'),
					remove: z.boolean().optional().describe('Remove membership'),
				}),
				'Who gets Flux Rec+ and until when'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						hasPlus: z.boolean(),
						plusSince: z.string().nullable(),
						plusUntil: z.string().nullable(),
						note: z.string(),
					}),
					'The membership that is now in force'
				),
				400: json(AdminError, 'Bad username, duration, or expiry date'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			const now = new Date()
			const expiry = parsePlusExpiry(body, now)
			if (expiry === 'invalid') {
				return c.json(
					{
						success: false as const,
						error: 'expires_at/expiry_date must be a valid future date (within 10 years); use duration_months 0 for forever',
					},
					400
				)
			}
			const durationMonths = body.duration_months
			const durationDays = body.duration_days
			const remove = body.remove === true || durationMonths === -1
			const given = [
				remove,
				expiry !== null,
				durationDays !== undefined,
				durationMonths !== undefined && durationMonths !== -1,
			].filter(Boolean).length
			if (given !== 1) {
				return c.json(
					{
						success: false as const,
						error: 'give exactly one of expires_at/expiry_date, duration_days, duration_months (0 = forever), or remove',
					},
					400
				)
			}
			if (
				durationMonths !== undefined &&
				(typeof durationMonths !== 'number' ||
					!Number.isInteger(durationMonths) ||
					durationMonths < -1 ||
					durationMonths > MAX_PLUS_MONTHS)
			) {
				return c.json(
					{ success: false as const, error: `duration_months must be an integer -1 to ${MAX_PLUS_MONTHS}` },
					400
				)
			}
			if (
				durationDays !== undefined &&
				(typeof durationDays !== 'number' ||
					!Number.isInteger(durationDays) ||
					durationDays <= 0 ||
					durationDays > MAX_PLUS_DAYS)
			) {
				return c.json(
					{ success: false as const, error: `duration_days must be an integer 1-${MAX_PLUS_DAYS}` },
					400
				)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			if (remove) {
				await c.env.DB.prepare(
					`UPDATE account SET data = json_set(json_remove(data, '$.plusSince', '$.plusUntil'), '$.hasPlus', json('false')) WHERE account_id = ?1`
				)
					.bind(account.accountId)
					.run()
			} else {
				const active = isPlusActive(account, now)
				// Keep the original start while a membership is running.
				const plusSince = active && account.plusSince ? account.plusSince : now.toISOString()
				let plusUntil: string
				if (expiry !== null) {
					plusUntil = expiry
				} else if (durationMonths === 0) {
					plusUntil = NEVER_EXPIRES_ISO
				} else {
					const days =
						durationDays !== undefined ? (durationDays as number) : (durationMonths as number) * 30
					// Extend from the current expiry when still active (never
					// shorten, forever stays forever); otherwise from now.
					const currentUntil =
						active && account.plusUntil ? Date.parse(account.plusUntil) : Number.NaN
					const base = Number.isFinite(currentUntil) && currentUntil > now.getTime() ? currentUntil : now.getTime()
					plusUntil =
						base >= Date.parse(NEVER_EXPIRES_ISO)
							? NEVER_EXPIRES_ISO
							: new Date(base + days * 24 * 60 * 60 * 1000).toISOString()
				}
				await c.env.DB.prepare(
					`UPDATE account SET data = json_set(data, '$.hasPlus', json('true'), '$.plusSince', ?2, '$.plusUntil', ?3) WHERE account_id = ?1`
				)
					.bind(account.accountId, plusSince, plusUntil)
					.run()
			}
			const fresh = await getAccountByUsername(c.env.DB, username)
			await pushAdminPlus(c, [account.accountId])
			logger.info('admin membership set', {
				targetAccountId: account.accountId,
				remove,
				plusUntil: fresh?.plusUntil ?? null,
			})
			return c.json({
				success: true as const,
				username: fresh?.username ?? account.username,
				accountId: account.accountId,
				hasPlus: isPlusActive(fresh),
				plusSince: fresh?.plusSince ?? null,
				plusUntil: fresh?.plusUntil ?? null,
				note: remove
					? 'Plus removed; pushed to the player instantly if they are online.'
					: 'Plus is live now — pushed to the player instantly if they are online, no relog needed.',
			})
		}
	)

	// ---- Bans ---------------------------------------------------------------
	// An account-wide ban, enforced by `match` (every matchmake is refused except the
	// dorm) and described to the player by `moderationBlockDetails`. The row is a
	// `report` with `banned` set — the ban carries its evidence — filed by the system
	// owner account with the operator's reason, which the block screen shows via
	// TopMessageOverride (see reports-db). Timed bans lift themselves when
	// `ban_expires` passes; permanent bans carry no expiry.
	.post(
		'/api/admin/v1/bans/create',
		describeRoute({
			tags: ['Admin'],
			summary: 'Ban a player (optionally also voice-ban)',
			description: [
				'Hand down an account-wide ban with a reason the player sees in-game on the ban',
				'screen. `duration_minutes` 0 is permanent; a positive number is a timed ban /',
				'timeout that lifts itself on expiry. `voice_ban: true` additionally mutes the',
				'player’s voice for the same span (permanent when the ban is) — a voice-banned',
				'player gets no voice server from connection-info, so they can play but not speak.',
				'Enforced immediately by matchmaking. Admin-key only.',
			].join(' '),
			requestBody: jsonBody(
				UsernameBody.extend({
					reason: z.string().describe('Why they are banned — shown to the player in-game'),
					duration_minutes: z
						.number()
						.int()
						.min(0)
						.describe('0 = permanent, otherwise the ban lifts after this many minutes'),
					voice_ban: z
						.boolean()
						.optional()
						.describe('Also voice-ban for the same duration (default false)'),
				}),
				'Who is banned, why, and for how long'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						permanent: z.boolean(),
						banExpires: z.string().nullable(),
						voiceBanned: z.boolean(),
						voiceBanUntil: z.string().nullable(),
						ejectedImmediately: z.boolean(),
					}),
					'The ban that is now in force'
				),
				400: json(AdminError, 'Bad username, reason, or duration'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
			const durationMinutes = body.duration_minutes
			const voiceBan = body.voice_ban === true
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (reason === '') {
				return c.json({ success: false as const, error: 'reason is required' }, 400)
			}
			if (reason.length > 500) {
				return c.json(
					{ success: false as const, error: 'reason must be 500 characters or fewer' },
					400
				)
			}
			if (
				typeof durationMinutes !== 'number' ||
				!Number.isInteger(durationMinutes) ||
				durationMinutes < 0
			) {
				return c.json(
					{ success: false as const, error: 'duration_minutes must be 0 or a positive integer' },
					400
				)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			if (account.accountId === OPERATOR_ACCOUNT_ID) {
				return c.json(
					{ success: false as const, error: 'the owner account cannot be banned' },
					400
				)
			}
			// The ban lives on a report row filed by the system owner: the reporter IS the
			// operator here, so the reason is safe to show the player (see banBlockDetails).
			const report = await createReport(c.env.DB, {
				reporterPlayerId: OPERATOR_ACCOUNT_ID,
				reportedPlayerId: account.accountId,
				reportCategory: 6,
				details: `${ADMIN_BAN_DETAILS_PREFIX}${reason}`,
			})
			const banExpires =
				durationMinutes === 0
					? null
					: new Date(Date.now() + durationMinutes * 60_000).toISOString()
			await banFromReport(c.env.DB, report.id, {
				banned: true,
				banExpires,
				bannedBy: OPERATOR_ACCOUNT_ID,
			})
			let voiceBanUntil: string | null = null
			if (voiceBan) {
				voiceBanUntil =
					durationMinutes === 0 ? NEVER_EXPIRES_ISO : (banExpires as string)
				await updateAccount(c.env.DB, account.accountId, { voiceBanUntil })
			}
			const ejectedImmediately = await pushAdminBan(
				c,
				account.accountId,
				reason,
				durationMinutes
			)
			logger.info('admin ban created', {
				targetAccountId: account.accountId,
				reportId: report.id,
				permanent: durationMinutes === 0,
				voiceBan,
			})
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				permanent: durationMinutes === 0,
				banExpires,
				voiceBanned: voiceBan,
				voiceBanUntil,
				ejectedImmediately,
			})
		}
	)

	// ---- Ban lift -------------------------------------------------------------
	.post(
		'/api/admin/v1/bans/lift',
		describeRoute({
			tags: ['Admin'],
			summary: 'Lift a player’s active ban (and voice ban)',
			description: [
				'Lifts the account-wide ban currently in force for the player, and clears any',
				'voice ban with it. Answers success with lifted:false when there is no active ban.',
				'Admin-key only.',
			].join(' '),
			requestBody: jsonBody(UsernameBody, 'Whose ban to lift'),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						lifted: z.boolean(),
					}),
					'Whether a ban was lifted'
				),
				400: json(AdminError, 'Bad username'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const ban = await getActiveBan(c.env.DB, account.accountId)
			let lifted = false
			if (ban) {
				await banFromReport(c.env.DB, ban.id, { banned: false })
				lifted = true
			}
			await c.env.DB.prepare(
				`UPDATE account SET data = json_remove(data, '$.voiceBanUntil') WHERE account_id = ?1`
			)
				.bind(account.accountId)
				.run()
			// Live lift: push ModerationUnkick so an online player's client clears
			// the ban screen/state now instead of on next game restart. Matchmake
			// and moderationBlockDetails already read the report row live.
			const notified = lifted ? await pushAdminUnban(c, account.accountId) : false
			logger.info('admin ban lifted', { targetAccountId: account.accountId, lifted, notified })
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				lifted,
			})
		}
	)

	// ---- Tokens ---------------------------------------------------------------
	// Credits RecCenterTokens (currency 2 — the general-purpose token balance the
	// client shows) via econ's balance table. Single-player grants go through
	// creditCurrency (which also applies the signup grant first); the everyone-grant
	// does the same two steps as one batched statement pair so nobody loses their
	// signup tokens to the upsert.
	.post(
		'/api/admin/v1/tokens/grant',
		describeRoute({
			tags: ['Admin'],
			summary: 'Grant tokens to a player, or to everyone',
			description: [
				'Credit Flux Rec tokens (RecCenterTokens) to one player (`username`) or to every',
				'account (`grant_to: "everyone"`). The grant lands in the same balance the storefront',
				'and the client balance read use, and online players are pushed a',
				'StorefrontBalanceUpdate frame so it shows in-game instantly. Admin-key only.',
			].join(' '),
			requestBody: jsonBody(
				z
					.object({
						username: z.string().optional().describe('Player username (case-insensitive)'),
						grant_to: z
							.enum(['everyone'])
							.optional()
							.describe('Set to "everyone" to grant to all accounts'),
						amount: z
							.number()
							.int()
							.positive()
							.max(MAX_TOKEN_GRANT)
							.describe('Tokens to grant (positive integer)'),
					})
					.describe('Either username or grant_to:"everyone", plus the amount'),
				'Who gets tokens and how many'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						grantedTo: z.string(),
						accounts: z.number(),
						amount: z.number(),
						newBalance: z.number().nullable(),
					}),
					'The grant that was applied'
				),
				400: json(AdminError, 'Bad target or amount'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const amount = body.amount
			const grantTo = body.grant_to
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
				return c.json(
					{ success: false as const, error: 'amount must be a positive integer' },
					400
				)
			}
			if (amount > MAX_TOKEN_GRANT) {
				return c.json(
					{
						success: false as const,
						error: `amount must not exceed ${MAX_TOKEN_GRANT}`,
					},
					400
				)
			}
			const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
			if (grantTo === 'everyone') {
				// Two steps: first the signup grant for accounts that never had a balance
				// row (INSERT OR IGNORE), then a plain UPDATE crediting every row. The order
				// matters — without the first step, a fresh account's row would be created
				// holding only the grant, swallowing its signup tokens. Plain statements
				// rather than an upsert, so the logic stays obvious.
				await c.env.DB.prepare(
					'INSERT OR IGNORE INTO balance (account_id, currency_type, amount) SELECT account_id, ?1, ?2 FROM account'
				)
					.bind(CurrencyType.RecCenterTokens, startingTokens)
					.run()
				await c.env.DB.prepare(
					'UPDATE balance SET amount = amount + ?1 WHERE currency_type = ?2'
				)
					.bind(amount, CurrencyType.RecCenterTokens)
					.run()
				const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM account').first<{
					n: number
				}>()
				await pushOnlineBalances(c)
				logger.info('admin tokens granted to everyone', {
					amount,
					accounts: count?.n ?? 0,
				})
				return c.json({
					success: true as const,
					grantedTo: 'everyone',
					accounts: count?.n ?? 0,
					amount,
					newBalance: null,
				})
			}
			if (username === '') {
				return c.json(
					{ success: false as const, error: 'username is required (or grant_to: "everyone")' },
					400
				)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			const newBalance = await creditCurrency(
				c.env.DB,
				account.accountId,
				CurrencyType.RecCenterTokens,
				amount,
				startingTokens
			)
			await pushAdminBalance(c, account.accountId, newBalance)
			logger.info('admin tokens granted', {
				targetAccountId: account.accountId,
				amount,
				newBalance,
			})
			return c.json({
				success: true as const,
				grantedTo: account.username,
				accounts: 1,
				amount,
				newBalance,
			})
		}
	)


	// ---- Gift everyone (tokens or Flux Rec+ for every account) -------------
	// The safe bulk path behind the Flux social admin "Gift everyone" panel.
	// Owner/admin gated exactly like every other admin route (admin key, owner
	// game token, or owner website session). A real run requires the typed
	// confirm phrase AND a caller idempotency key; dry_run only counts.
	// Plus extends from a still-active expiry (never shortens anyone) and
	// keeps an active member's original plusSince.
	.post(
		'/api/admin/v1/gift/everyone',
		describeRoute({
			tags: ['Admin'],
			summary: 'Gift tokens or Flux Rec+ to every account',
			description: [
				'Bulk gift to EVERY account: `kind:"tokens"` with `amount`, or `kind:"plus"`',
				'with `duration_months` (30 days each, 0 = never expires) or `duration_days`.',
				'`dry_run:true` returns the account count and totals without writing anything.',
				'A real run requires `confirm:"GIFT EVERYONE"` and an `idempotency_key`; replaying',
				'the same key returns the stored batch result and grants nothing twice. Every real',
				'batch is recorded in the admin_gift_batches audit table. Admin/owner only.',
			].join(' '),
			requestBody: jsonBody(
				z
					.object({
						kind: z.enum(['tokens', 'plus']).describe('What to gift everyone'),
						amount: z.number().int().positive().max(MAX_TOKEN_GRANT).optional().describe('Tokens per account (kind=tokens)'),
						duration_months: z.number().int().min(0).max(MAX_PLUS_MONTHS).optional().describe('Months of Plus per account, 0 = never expires (kind=plus)'),
						duration_days: z.number().int().positive().max(MAX_PLUS_DAYS).optional().describe('Days of Plus per account instead of months (kind=plus)'),
					expires_at: z.string().optional().describe('Exact Plus expiry instant, ISO-8601 (kind=plus; never shortens a longer active membership)'),
					expiry_date: z.string().optional().describe('Exact Plus expiry date YYYY-MM-DD, end of that day UTC (kind=plus)'),
						dry_run: z.boolean().optional().describe('Count only, write nothing'),
						confirm: z.string().optional().describe('Must be "GIFT EVERYONE" for a real run'),
						idempotency_key: z.string().optional().describe('Unique key per batch; required for a real run, replay-safe'),
					})
					.describe('The bulk gift to preview or apply'),
				'Gift kind, size, and safety gates'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						dryRun: z.boolean(),
						duplicate: z.boolean(),
						kind: z.enum(['tokens', 'plus']),
						accounts: z.number(),
						amount: z.number().nullable(),
						durationDays: z.number().nullable(),
						expiresAt: z.string().nullable(),
						totalTokens: z.number().nullable(),
						alreadyPlus: z.number().nullable(),
						idempotencyKey: z.string().nullable(),
						actor: z.string(),
						createdAt: z.string(),
						note: z.string(),
					}),
					'The previewed or applied batch'
				),
				400: json(AdminError, 'Bad kind, size, confirm phrase, or idempotency key'),
				401: json(AdminError, 'Missing or wrong admin key'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const kind = body.kind
			const dryRun = body.dry_run === true
			if (kind !== 'tokens' && kind !== 'plus') {
				return c.json({ success: false as const, error: 'kind must be "tokens" or "plus"' }, 400)
			}
			let amount: number | null = null
			let durationDays: number | null = null
			let expiresAt: string | null = null
			if (kind === 'tokens') {
				if (typeof body.amount !== 'number' || !Number.isInteger(body.amount) || body.amount <= 0 || body.amount > MAX_TOKEN_GRANT) {
					return c.json({ success: false as const, error: `amount must be a positive integer up to ${MAX_TOKEN_GRANT}` }, 400)
				}
				amount = body.amount
			} else {
				const hasMonths = body.duration_months !== undefined
				const hasDays = body.duration_days !== undefined
				const expiry = parsePlusExpiry(body)
				if (expiry === 'invalid') {
					return c.json({ success: false as const, error: 'expires_at/expiry_date must be a valid future date (within 10 years); use duration_months 0 for forever' }, 400)
				}
				if ([hasMonths, hasDays, expiry !== null].filter(Boolean).length !== 1) {
					return c.json({ success: false as const, error: 'give exactly one of duration_months, duration_days, or expires_at/expiry_date' }, 400)
				}
				if (expiry !== null) {
					expiresAt = expiry
				} else if (hasMonths) {
					if (typeof body.duration_months !== 'number' || !Number.isInteger(body.duration_months) || body.duration_months < 0 || body.duration_months > MAX_PLUS_MONTHS) {
						return c.json({ success: false as const, error: `duration_months must be an integer 0-${MAX_PLUS_MONTHS} (0 = never expires)` }, 400)
					}
					durationDays = body.duration_months * 30
				} else {
					if (typeof body.duration_days !== 'number' || !Number.isInteger(body.duration_days) || body.duration_days <= 0 || body.duration_days > MAX_PLUS_DAYS) {
						return c.json({ success: false as const, error: `duration_days must be an integer 1-${MAX_PLUS_DAYS}` }, 400)
					}
					durationDays = body.duration_days
				}
			}
			const idempotencyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : ''
			if (!dryRun) {
				if (body.confirm !== GIFT_CONFIRM_PHRASE) {
					return c.json({ success: false as const, error: `confirm must be "${GIFT_CONFIRM_PHRASE}" for a real gift run` }, 400)
				}
				if (!/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) {
					return c.json({ success: false as const, error: 'idempotency_key is required (8-128 chars: letters, digits, - or _)' }, 400)
				}
			}
			const now = new Date()
			const nowIso = now.toISOString()
			const counts = await c.env.DB.prepare(
				`SELECT COUNT(*) AS n,
					SUM(CASE WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?1 THEN 1 ELSE 0 END) AS plus_active
				 FROM account`
			)
				.bind(nowIso)
				.first<{ n: number; plus_active: number | null }>()
			const accounts = counts?.n ?? 0
			const alreadyPlus = kind === 'plus' ? (counts?.plus_active ?? 0) : null
			const caller = await callerAccount(c).catch(() => null)
			const actor = caller?.username ?? 'admin-key'
			const result = {
				success: true as const,
				dryRun,
				duplicate: false,
				kind,
				accounts,
				amount,
				durationDays,
				expiresAt,
				totalTokens: kind === 'tokens' && amount !== null ? amount * accounts : null,
				alreadyPlus,
				idempotencyKey: dryRun ? null : idempotencyKey,
				actor,
				createdAt: nowIso,
				note:
					kind === 'plus'
						? 'Plus is live immediately and pushed to online players; active members are extended, never shortened.'
						: 'Tokens land instantly and are pushed to online players in-game.',
			}
			if (dryRun) return c.json(result)

			await ensureGiftBatches(c.env.DB)
			const existing = await c.env.DB.prepare(
				'SELECT * FROM admin_gift_batches WHERE idempotency_key = ?1'
			)
				.bind(idempotencyKey)
				.first<GiftBatchRow>()
				.catch(() => null)
			if (existing) {
				return c.json({ ...JSON.parse(existing.result_json), dryRun: false, duplicate: true })
			}
			const statements: D1PreparedStatement[] = [
				c.env.DB.prepare(
					'INSERT INTO admin_gift_batches (idempotency_key, kind, amount, duration_days, accounts, actor, created_at, result_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)'
				).bind(idempotencyKey, kind, amount, durationDays, accounts, actor, nowIso, JSON.stringify(result)),
			]
			if (kind === 'tokens' && amount !== null) {
				const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
				statements.push(
					c.env.DB.prepare(
						'INSERT OR IGNORE INTO balance (account_id, currency_type, amount) SELECT account_id, ?1, ?2 FROM account'
					).bind(CurrencyType.RecCenterTokens, startingTokens),
					// Scoped to live accounts: an orphan balance row must not be credited.
					c.env.DB.prepare(
						'UPDATE balance SET amount = amount + ?1 WHERE currency_type = ?2 AND account_id IN (SELECT account_id FROM account)'
					).bind(amount, CurrencyType.RecCenterTokens)
				)
			} else if (expiresAt !== null) {
				// Exact expiry for everyone, but never shorten a longer active
				// membership (forever stays forever).
				statements.push(
					c.env.DB.prepare(
						`UPDATE account SET data = json_set(data, '$.hasPlus', json('true'),
							'$.plusSince', COALESCE(CASE WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?1 THEN json_extract(data, '$.plusSince') END, ?1),
							'$.plusUntil', CASE
								WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?2 THEN json_extract(data, '$.plusUntil')
								ELSE ?2
							END)`
					).bind(nowIso, expiresAt)
				)
			} else if (durationDays !== null) {
				if (durationDays === 0) {
					statements.push(
						c.env.DB.prepare(
							`UPDATE account SET data = json_set(data, '$.hasPlus', json('true'),
								'$.plusSince', COALESCE(CASE WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?1 THEN json_extract(data, '$.plusSince') END, ?1),
								'$.plusUntil', ?2)`
						).bind(nowIso, NEVER_EXPIRES_ISO)
					)
				} else {
					statements.push(
						c.env.DB.prepare(
							`UPDATE account SET data = json_set(data, '$.hasPlus', json('true'),
								'$.plusSince', COALESCE(CASE WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?1 THEN json_extract(data, '$.plusSince') END, ?1),
								'$.plusUntil', CASE
									WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') >= '9999-01-01' THEN json_extract(data, '$.plusUntil')
									ELSE strftime('%Y-%m-%dT%H:%M:%fZ',
										CASE WHEN json_extract(data, '$.hasPlus') = 1 AND json_extract(data, '$.plusUntil') > ?1 THEN json_extract(data, '$.plusUntil') ELSE ?1 END,
										'+' || ?2 || ' days')
								END)`
						).bind(nowIso, durationDays)
					)
				}
			}
			try {
				await c.env.DB.batch(statements)
			} catch (e) {
				// Lost a race with the same idempotency key: the batch rolled back
				// (no double grant), so answer with the winner's stored result.
				const winner = await c.env.DB.prepare(
					'SELECT * FROM admin_gift_batches WHERE idempotency_key = ?1'
				)
					.bind(idempotencyKey)
					.first<GiftBatchRow>()
					.catch(() => null)
				if (winner) {
					return c.json({ ...JSON.parse(winner.result_json), dryRun: false, duplicate: true })
				}
				throw e
			}
			// Instant delivery to whoever is in game right now.
			if (kind === 'tokens') {
				await pushOnlineBalances(c)
			} else {
				await pushAdminPlus(c, await onlineAccountIds(c))
			}
			logger.info('admin gift everyone applied', { kind, amount, durationDays, expiresAt, accounts, actor, idempotencyKey })
			return c.json(result)
		}
	)
	.get('/api/admin/v1/gift/everyone/history', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		await ensureGiftBatches(c.env.DB)
		const rows = await c.env.DB.prepare(
			'SELECT idempotency_key, kind, amount, duration_days, accounts, actor, created_at FROM admin_gift_batches ORDER BY created_at DESC LIMIT 20'
		).all<Omit<GiftBatchRow, 'result_json'>>()
		return c.json({
			success: true as const,
			batches: (rows.results ?? []).map((r) => ({
				idempotencyKey: r.idempotency_key,
				kind: r.kind,
				amount: r.amount,
				durationDays: r.duration_days,
				accounts: r.accounts,
				actor: r.actor,
				createdAt: r.created_at,
			})),
		})
	})

	// ---- Online players ---------------------------------------------------------
	// Live presence: one row per account, expiring on a TTL. Lobby (null-instance)
	// presence counts — those players are signed in and playing, just not in a room.
	.get(
		'/api/admin/v1/players/online',
		describeRoute({
			tags: ['Admin'],
			summary: 'Who is online right now',
			description: [
				'Live player count plus the online players and the room each is in (null when in',
				'no room). Feeds the Discord “Flux Rec Status” channels. Admin-key only.',
			].join(' '),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						count: z.number(),
						players: z.array(
							z.object({
								username: z.string(),
								accountId: z.number(),
								room: z.string().nullable(),
								roomId: z.number().nullable(),
							})
						),
					}),
					'The online player count and list'
				),
				401: json(AdminError, 'Missing or wrong admin key'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const cacheable =
				String((c.env as { ENVIRONMENT?: string }).ENVIRONMENT ?? '').toLowerCase() !==
				'vitest'
			if (cacheable && onlineCache && Date.now() - onlineCache.at < ONLINE_CACHE_MS) {
				return c.body(onlineCache.body, 200, {
					'Content-Type': 'application/json',
					'Cache-Control': 'private, max-age=15',
				})
			}
			const now = Math.floor(Date.now() / 1000)
			// D1 read replicas flap on presence: the same query alternated
			// count 1/0/1 within seconds while a player was in game, so
			// RipoBot showed 0 online (2026-12-20). Read the primary.
			const pdb = (c.env.DB as unknown as { withSession?: (c: string) => D1Database }).withSession?.('first-primary') ?? c.env.DB
			const { results } = await pdb.prepare(
				'SELECT data FROM presence WHERE expires_at > ?1'
			)
				.bind(now)
				.all<{ data: string }>()
			const presences = results.map((r) => {
				try {
					return JSON.parse(r.data) as { accountId: number; roomInstance: unknown }
				} catch {
					return null
				}
			})
			const live = presences.filter(
				(p): p is { accountId: number; roomInstance: unknown } =>
					p !== null && typeof p.accountId === 'number'
			)
			const accountIds = [...new Set(live.map((p) => p.accountId))]
			const accounts = await getAccountsByIds(c.env.DB, accountIds)
			const byId = new Map(accounts.map((a) => [a.accountId, a]))
			const roomIds = [
				...new Set(live.map((p) => presenceRoomId(p.roomInstance)).filter((id): id is number => id !== null)),
			]
			const rooms = await Promise.all(roomIds.map((id) => getRoomById(c.env.DB, id)))
			const roomNames = new Map(
				rooms.filter((r) => r !== null).map((r) => [r!.RoomId, r!.Name])
			)
			const players = live.map((p) => {
				const account = byId.get(p.accountId)
				const roomId = presenceRoomId(p.roomInstance)
				return {
					username: account?.username ?? `player:${p.accountId}`,
					accountId: p.accountId,
					room: roomId !== null ? (roomNames.get(roomId) ?? `room:${roomId}`) : null,
					roomId,
					...deviceFields((account ?? {}) as unknown as Record<string, unknown>),
				}
			})
			const body = JSON.stringify({ success: true as const, count: players.length, players })
			if (cacheable) onlineCache = { at: Date.now(), body }
			return c.body(body, 200, {
				'Content-Type': 'application/json',
				'Cache-Control': 'private, max-age=15',
			})
		}
	)

	// Newest Flux Rec accounts for the website admin New accounts tab.
	.get('/api/admin/v1/players/new', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 25) || 25))
		const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0)
		const q = (c.req.query('q') ?? '').trim().toLowerCase()
		const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null
		const where = like
			? "WHERE lower(json_extract(data, '$.username')) LIKE ?1 ESCAPE '\\' OR lower(json_extract(data, '$.displayName')) LIKE ?1 ESCAPE '\\'"
			: ''
		const pdb = (c.env.DB as unknown as { withSession?: (c: string) => D1Database }).withSession?.('first-primary') ?? c.env.DB
		const countRow = like
			? await pdb.prepare(`SELECT COUNT(*) AS n FROM account ${where}`).bind(like).first<{ n: number }>()
			: await pdb.prepare('SELECT COUNT(*) AS n FROM account').first<{ n: number }>()
		const stmt = pdb.prepare(
			`SELECT account_id, data FROM account ${where} ORDER BY account_id DESC LIMIT ?${like ? 2 : 1} OFFSET ?${like ? 3 : 2}`
		)
		const { results } = like
			? await stmt.bind(like, limit, offset).all<{ account_id: number; data: string }>()
			: await stmt.bind(limit, offset).all<{ account_id: number; data: string }>()
		const now = Math.floor(Date.now() / 1000)
		const presence = await pdb.prepare('SELECT data FROM presence WHERE expires_at > ?1')
			.bind(now).all<{ data: string }>().catch(() => ({ results: [] as { data: string }[] }))
		const onlineIds = new Set<number>()
		for (const r of presence.results ?? []) {
			try { const p = JSON.parse(r.data); if (typeof p.accountId === 'number') onlineIds.add(p.accountId) } catch {}
		}
		const ids = results.map((r) => r.account_id)
		let linkedIds = new Set<number>()
		if (ids.length) {
			const linked = await pdb.prepare(
				`SELECT account_id FROM flux_social_links WHERE account_id IN (${ids.map(() => '?').join(',')})`
			).bind(...ids).all<{ account_id: number }>().catch(() => ({ results: [] as { account_id: number }[] }))
			linkedIds = new Set((linked.results ?? []).map((r) => r.account_id))
		}
		// Real level/XP per row (progression table; no row = level 1, 0 XP —
		// the same default the game serves). Best-effort: a progression read
		// failure must not blank the whole list.
		const progressions = ids.length
			? await getProgressions(c.env.DB, ids).catch(() => [])
			: []
		const progressionById = new Map(progressions.map((p) => [p.PlayerId, p]))
		const accounts = results.map((r) => {
			let a: Record<string, unknown> = {}
			try { a = JSON.parse(r.data) } catch {}
			return {
				accountId: r.account_id,
				username: typeof a.username === 'string' ? a.username : `Player${r.account_id}`,
				displayName: typeof a.displayName === 'string' ? a.displayName : '',
				profileImage: typeof a.profileImage === 'string' ? a.profileImage : '',
				profileImageUrl: cmoImageUrl(typeof a.profileImage === 'string' ? a.profileImage : ''),
				createdAt: typeof a.createdAt === 'string' ? a.createdAt : null,
				lastLoginTime: typeof a.lastLoginTime === 'string' ? a.lastLoginTime : null,
				online: onlineIds.has(r.account_id),
				level: progressionById.get(r.account_id)?.Level ?? 1,
				xp: progressionById.get(r.account_id)?.XP ?? 0,
				// flux_social_links is the website SESSION table (rewritten on
				// every website sign-in), so a row means "has signed in on the
				// website", NOT "signed up on the website" — signup origin is in signupSource/signupDevice. `source` is kept for older clients only.
				websiteLinked: linkedIds.has(r.account_id),
				source: linkedIds.has(r.account_id) ? 'website' : 'game',
				isDeveloper: a.isDeveloper === true,
				isModerator: a.isModerator === true,
				isVerified: a.isVerified === true,
				...deviceFields(a),
				currentDevice: onlineIds.has(r.account_id) ? deviceFields(a).currentDevice : null,
				currentPlatform: onlineIds.has(r.account_id) ? deviceFields(a).currentPlatform : null,
			}
		})
		return c.json({ success: true as const, total: countRow?.n ?? accounts.length, limit, offset, accounts })
	})

	// Player detail for the website admin New Accounts panel: click a profile
	// to see whether they ever played, last seen, owned rooms, photos, friends.
	.get('/api/admin/v1/players/detail', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const accountId = Number(c.req.query('accountId') ?? 0)
		if (!Number.isInteger(accountId) || accountId <= 0)
			return c.json({ success: false as const, error: 'accountId is required' }, 400)
		const pdb = (c.env.DB as unknown as { withSession?: (c: string) => D1Database }).withSession?.('first-primary') ?? c.env.DB
		const row = await pdb.prepare('SELECT data FROM account WHERE account_id = ?1')
			.bind(accountId).first<{ data: string }>()
		if (!row) return c.json({ success: false as const, error: 'no such player' }, 404)
		let a: Record<string, unknown> = {}
		try { a = JSON.parse(row.data) } catch {}
		const str = (v: unknown) => (typeof v === 'string' ? v : null)
		const [presence, roomsRes, roomCount, photosRes, photoCount, friendsRes, friendCount, linked, progression] = await Promise.all([
			getPresence(c.env.DB, accountId).catch(() => null),
			pdb.prepare(`SELECT data, visits FROM room WHERE creator_account_id = ?1 AND is_dorm IS NOT 1 ORDER BY room_id DESC LIMIT 24`)
				.bind(accountId).all<{ data: string; visits: number }>().catch(() => ({ results: [] as { data: string; visits: number }[] })),
			pdb.prepare(`SELECT COUNT(*) AS n FROM room WHERE creator_account_id = ?1 AND is_dorm IS NOT 1`)
				.bind(accountId).first<{ n: number }>().catch(() => null),
			// json_extract, not the generated player_id/id columns: prod's image
			// table may lack them (the accounts worker carries the same
			// fallback), and a missing column here silently read as 0 photos.
			pdb.prepare(`SELECT data FROM image WHERE json_extract(data, '$.PlayerId') = ?1 ORDER BY COALESCE(json_extract(data, '$.Id'), rowid) DESC LIMIT 24`)
				.bind(accountId).all<{ data: string }>().catch(() => ({ results: [] as { data: string }[] })),
			pdb.prepare(`SELECT COUNT(*) AS n FROM image WHERE json_extract(data, '$.PlayerId') = ?1`)
				.bind(accountId).first<{ n: number }>().catch(() => null),
			pdb.prepare(`SELECT CASE WHEN requester_id = ?1 THEN target_id ELSE requester_id END AS fid FROM relationship WHERE relationship_type = 3 AND (requester_id = ?1 OR target_id = ?1) LIMIT 60`)
				.bind(accountId).all<{ fid: number }>().catch(() => ({ results: [] as { fid: number }[] })),
			pdb.prepare(`SELECT COUNT(*) AS n FROM relationship WHERE relationship_type = 3 AND (requester_id = ?1 OR target_id = ?1)`)
				.bind(accountId).first<{ n: number }>().catch(() => null),
			pdb.prepare(`SELECT account_id FROM flux_social_links WHERE account_id = ?1`)
				.bind(accountId).first<{ account_id: number }>().catch(() => null),
			getProgression(c.env.DB, accountId).catch(() => null),
		])
		const rooms = (roomsRes.results ?? []).flatMap((r) => {
			try {
				const room = JSON.parse(r.data) as Record<string, unknown>
				return [{ roomId: room.RoomId ?? null, name: str(room.Name) ?? 'Untitled room',
					imageName: str(room.ImageName), description: str(room.Description),
					visits: r.visits ?? 0, accessibility: typeof room.Accessibility === 'number' ? room.Accessibility : null }]
			} catch { return [] }
		})
		const photos = (photosRes.results ?? []).flatMap((r) => {
			try {
				const img = JSON.parse(r.data) as { Id?: number; ImageName?: string; RoomId?: number | null; CreatedAt?: string }
				return img.ImageName ? [{ id: img.Id ?? null, imageUrl: cmoImageUrl(img.ImageName) ?? '', roomId: img.RoomId ?? null, createdAt: img.CreatedAt ?? null }] : []
			} catch { return [] }
		})
		const friendIds = (friendsRes.results ?? []).map((r) => r.fid)
		const friendAccounts = friendIds.length ? await getAccountsByIds(c.env.DB, friendIds).catch(() => []) : []
		const friends = friendAccounts.map((f) => ({ accountId: f.accountId, username: f.username, displayName: f.displayName, profileImage: f.profileImage, profileImageUrl: cmoImageUrl(f.profileImage) }))
		const currentRoomId = presence ? presenceRoomId((presence as { roomInstance?: unknown }).roomInstance) : null
		const currentRoom = currentRoomId !== null ? await getRoomById(c.env.DB, currentRoomId).catch(() => null) : null
		const lastLoginTime = str(a.lastLoginTime)
		// Progression DTO keys are capitalised ({ PlayerId, Level, XP });
		// reading `.level` here always missed, so every player showed "—".
		// No progression row = nothing earned yet = level 1 / 0 XP, exactly
		// what the game serves a new player.
		const level = progression?.Level ?? 1
		const xp = progression?.XP ?? 0
		const setup = (a.setup ?? {}) as Record<string, unknown>
		// lastLoginTime alone undercounts: accounts created through
		// POST /account/create get no lastLoginTime until a later password/
		// cached login, so a player who signed up and played read as
		// "never played". Any in-game trace counts: presence, photos,
		// rooms, friends, XP, the in-game-only birthday/avatar setup
		// steps, or a recorded game device.
		const everPlayed = Boolean(
			lastLoginTime || presence || (photoCount?.n ?? 0) > 0 ||
			(roomCount?.n ?? 0) > 0 || (friendCount?.n ?? 0) > 0 ||
			xp > 0 || level > 1 || setup.avatar === true ||
			setup.birthday === true || str(a.birthday) || str(a.deviceId)
		)
		return c.json({
			success: true as const,
			player: {
				accountId,
				username: str(a.username) ?? `Player${accountId}`,
				displayName: str(a.displayName) ?? '',
				profileImage: str(a.profileImage) ?? '',
				profileImageUrl: cmoImageUrl(str(a.profileImage)),
				bannerImageUrl: cmoImageUrl(str(a.bannerImage)),
				bannerImage: str(a.bannerImage) ?? '',
				bio: str(a.bio),
				createdAt: str(a.createdAt),
				lastLoginTime,
				online: presence !== null,
				everPlayed,
				// Session-table row = signed in on the website at some point,
				// not signup origin (none is stored). `source` kept for older
				// clients; new UI reads websiteLinked.
				websiteLinked: linked !== null,
				source: linked ? 'website' : 'game',
				isDeveloper: a.isDeveloper === true,
				isModerator: a.isModerator === true,
				hasPlus: isPlusActive({
					hasPlus: a.hasPlus === true,
					plusUntil: str(a.plusUntil) ?? undefined,
				}),
				plusSince: str(a.plusSince),
				plusUntil: str(a.plusUntil),
				level,
				xp,
				currentRoom: currentRoom ? { roomId: currentRoom.RoomId, name: currentRoom.Name, imageName: currentRoom.ImageName ?? null } : null,
				...deviceFields(a),
				currentDevice: presence !== null ? deviceFields(a).currentDevice : null,
				currentPlatform: presence !== null ? deviceFields(a).currentPlatform : null,
			},
			rooms, roomCount: roomCount?.n ?? rooms.length,
			photos, photoCount: photoCount?.n ?? photos.length,
			friends, friendCount: friendCount?.n ?? friendIds.length,
		})
	})

	// ---- Ban appeals ------------------------------------------------------------
	// Public submit from flux.sitey.my/appeal (ban screen links there with an
	// appeal code FLUX-<reportId>); admin list for the website panel.
	.post('/api/ban-appeals', async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const username = typeof body.username === 'string' ? body.username.trim().slice(0, 64) : ''
		const code = typeof body.code === 'string' ? body.code.trim().slice(0, 64) : ''
		const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : ''
		if (!username || !message) {
			return c.json({ success: false, error: 'username and message are required' }, 400)
		}
		await c.env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS ban_appeals (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				username TEXT NOT NULL,
				code TEXT,
				message TEXT NOT NULL,
				created_at TEXT NOT NULL
			)`
		).run()
		await c.env.DB.prepare(
			'INSERT INTO ban_appeals (username, code, message, created_at) VALUES (?1, ?2, ?3, ?4)'
		)
			.bind(username, code || null, message, new Date().toISOString())
			.run()
		return c.json({ success: true })
	})
	.get('/api/admin/v1/ban-appeals/list', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		await c.env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS ban_appeals (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				username TEXT NOT NULL,
				code TEXT,
				message TEXT NOT NULL,
				created_at TEXT NOT NULL
			)`
		).run()
		const rows = await c.env.DB.prepare(
			'SELECT id, username, code, message, created_at FROM ban_appeals ORDER BY id DESC LIMIT 100'
		).all()
		return c.json({ success: true, appeals: rows.results ?? [] })
	})

	// ---- Volunteer moderator menu (limited; bans need owner review) ----------
	.get('/api/mod/v1/me', async (c) => {
		const a = await requireVolunteerMod(c)
		if (!a) return c.json({ success: false, error: 'unauthorized' }, 401)
		return c.json({ success: true, username: a.username, isVolunteerModerator: a.isVolunteerModerator === true, isOwner: OWNER_USERNAMES.has(a.username.toLowerCase()) })
	})
	.get('/api/mod/v1/reports/list', async (c) => {
		const a = await requireVolunteerMod(c)
		if (!a) return c.json({ success: false, error: 'unauthorized' }, 401)
		await ensureReportColumns(c.env.DB)
		const rows = await c.env.DB.prepare('SELECT * FROM report ORDER BY id DESC LIMIT 200').all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] }))
		return c.json({ success: true, reports: rows.results ?? [] })
	})
	.post('/api/mod/v1/ban-proposals/create', async (c) => {
		const a = await requireVolunteerMod(c)
		if (!a) return c.json({ success: false, error: 'unauthorized' }, 401)
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const username = typeof body.username === 'string' ? body.username.trim() : ''
		const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
		const duration = typeof body.duration_minutes === 'number' && Number.isInteger(body.duration_minutes) && body.duration_minutes >= 0 ? body.duration_minutes : 0
		if (!username || !reason) return c.json({ success: false, error: 'username and reason required' }, 400)
		const target = await getAccountByUsername(c.env.DB, username)
		if (!target) return c.json({ success: false, error: 'no such player' }, 404)
		if (OWNER_USERNAMES.has(target.username.toLowerCase())) return c.json({ success: false, error: 'cannot propose ban for owner' }, 400)
		await ensureBanProposals(c.env.DB)
		const res = await c.env.DB.prepare('INSERT INTO ban_proposals (proposer_id,target_id,target_username,reason,duration_minutes,voice_ban,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7)')
			.bind(a.accountId, target.accountId, target.username, reason.slice(0,500), duration, body.voice_ban === true ? 1 : 0, new Date().toISOString()).run()
		return c.json({ success: true, id: res.meta?.last_row_id, status: 'pending', note: 'Owner must confirm before any ban applies.' })
	})
	.get('/api/admin/v1/ban-proposals/list', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		await ensureBanProposals(c.env.DB)
		const rows = await c.env.DB.prepare("SELECT * FROM ban_proposals ORDER BY id DESC LIMIT 100").all()
		return c.json({ success: true, proposals: rows.results ?? [] })
	})
	.post('/api/admin/v1/ban-proposals/review', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const id = typeof body.id === 'number' ? body.id : 0
		const decision = body.decision === 'confirm' ? 'confirmed' : body.decision === 'decline' ? 'declined' : ''
		if (!id || !decision) return c.json({ success: false, error: 'id and decision confirm|decline required' }, 400)
		await ensureBanProposals(c.env.DB)
		const prop = await c.env.DB.prepare('SELECT * FROM ban_proposals WHERE id=?1').bind(id).first<Record<string, unknown>>()
		if (!prop) return c.json({ success: false, error: 'no such proposal' }, 404)
		if (prop.status !== 'pending') return c.json({ success: false, error: 'already reviewed' }, 400)
		await c.env.DB.prepare('UPDATE ban_proposals SET status=?1, reviewed_at=?2 WHERE id=?3').bind(decision, new Date().toISOString(), id).run()
		if (decision === 'declined') return c.json({ success: true, status: 'declined', banned: false })
		const targetId = prop.target_id as number
		const duration = prop.duration_minutes as number
		const report = await createReport(c.env.DB, { reporterPlayerId: OPERATOR_ACCOUNT_ID, reportedPlayerId: targetId, reportCategory: 6, details: `${ADMIN_BAN_DETAILS_PREFIX}${prop.reason as string}` })
		const banExpires = duration === 0 ? null : new Date(Date.now() + duration * 60_000).toISOString()
		await banFromReport(c.env.DB, report.id, { banned: true, banExpires, bannedBy: OPERATOR_ACCOUNT_ID })
		if (prop.voice_ban === 1) await updateAccount(c.env.DB, targetId, { voiceBanUntil: duration === 0 ? NEVER_EXPIRES_ISO : (banExpires as string) })
		const ejectedImmediately = await pushAdminBan(c, targetId, prop.reason as string, duration)
		return c.json({ success: true, status: 'confirmed', banned: true, ejectedImmediately })
	})

	// ---- Game reports (Flux website admin Reports -> Flux Rec tab) --------------
	// Every in-game report kind: player/room/image/club/event/invention/item/chat/
	// bug/screenshare. Kind derived for pre-kind-column rows.
	.get('/api/admin/v1/reports/list', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		await ensureReportColumns(c.env.DB)
		const kind = c.req.query('kind') || null
		const rows = await c.env.DB.prepare(
			`SELECT * FROM report
			 WHERE (?1 IS NULL OR COALESCE(report_kind,
			   CASE WHEN event_id IS NOT NULL THEN 'event'
			        WHEN invention_id IS NOT NULL THEN 'invention'
			        WHEN custom_avatar_item_id IS NOT NULL THEN 'custom-avatar-item'
			        WHEN chat_message_id IS NOT NULL THEN 'chat'
			        ELSE 'player' END) = ?1)
			 ORDER BY id DESC LIMIT 200`
		)
			.bind(kind)
			.all<Record<string, unknown>>()
			.catch(() => ({ results: [] as Record<string, unknown>[] }))
		const reports = rows.results ?? []
		const ids = [
			...new Set(
				reports.flatMap((r) => [r.reporter_player_id, r.reported_player_id] as number[])
			),
		]
		const accounts = ids.length ? await getAccountsByIds(c.env.DB, ids).catch(() => []) : []
		const byId = new Map(accounts.map((a) => [a.accountId, a.username]))
		const derive = (r: Record<string, unknown>) =>
			(r.report_kind as string | null) ??
			(r.event_id != null
				? 'event'
				: r.invention_id != null
					? 'invention'
					: r.custom_avatar_item_id != null
						? 'custom-avatar-item'
						: r.chat_message_id != null
							? 'chat'
							: 'player')
		return c.json({
			success: true as const,
			reports: reports.map((r) => ({
				id: r.id,
				kind: derive(r),
				targetId:
					(r.target_id as string | null) ??
					(r.event_id ?? r.invention_id ?? r.custom_avatar_item_id ?? r.chat_message_id ?? null),
				category: r.report_category,
				details: r.details,
				reporterId: r.reporter_player_id,
				reporterUsername: byId.get(r.reporter_player_id as number) ?? `player:${r.reporter_player_id}`,
				reportedId: r.reported_player_id,
				reportedUsername: byId.get(r.reported_player_id as number) ?? `player:${r.reported_player_id}`,
				roomId: r.room_id,
				banned: r.banned === 1,
				resolvedAt: (r.resolved_at as string | null) ?? null,
				createdAt: r.created_at,
			})),
		})
	})
	.post('/api/admin/v1/reports/resolve', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		await ensureReportColumns(c.env.DB)
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const id = typeof body.id === 'number' ? body.id : Number.parseInt(String(body.id ?? ''), 10)
		if (!Number.isInteger(id) || id <= 0) {
			return c.json({ success: false, error: 'id is required' }, 400)
		}
		await c.env.DB.prepare('UPDATE report SET resolved_at = ?2 WHERE id = ?1')
			.bind(id, new Date().toISOString())
			.run()
		return c.json({ success: true as const })
	})

	// ---- Ban list ---------------------------------------------------------------
	// Every account-wide ban currently in force, newest first. Feeds the Discord
	// `/fluxbans` command and the NL "list bans". Timed bans that already expired
	// are excluded (getBansInForce filters them); lifted bans have `banned` cleared.
	.get(
		'/api/admin/v1/bans/list',
		describeRoute({
			tags: ['Admin'],
			summary: 'List active bans',
			description:
				'Every account-wide ban currently in force, newest first, with the reason, ' +
				'expiry, and voice-ban state. Admin-key only.',
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						bans: z.array(
							z.object({
								username: z.string(),
								accountId: z.number(),
								reason: z.string().nullable(),
								permanent: z.boolean(),
								banExpires: z.string().nullable(),
								voiceBanned: z.boolean(),
								voiceBanUntil: z.string().nullable(),
								bannedAt: z.string().nullable(),
							})
						),
					}),
					'The bans currently in force'
				),
				401: json(AdminError, 'Missing or wrong admin key'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const bans = await getBansInForce(c.env.DB)
			const accountIds = [...new Set(bans.map((b) => b.reported_player_id))]
			const accounts = await getAccountsByIds(c.env.DB, accountIds)
			const byId = new Map(accounts.map((a) => [a.accountId, a]))
			const now = new Date().toISOString()
			const list = bans.map((ban) => {
				const account = byId.get(ban.reported_player_id)
				const voiceBanUntil = account?.voiceBanUntil ?? null
				return {
					username: account?.username ?? `player:${ban.reported_player_id}`,
					accountId: ban.reported_player_id,
					reason: adminBanReason(ban),
					permanent: ban.ban_expires === null,
					banExpires: ban.ban_expires,
					voiceBanned: voiceBanUntil !== null && voiceBanUntil > now,
					voiceBanUntil,
					bannedAt: ban.banned_at ?? ban.created_at ?? null,
				}
			})
			return c.json({ success: true as const, bans: list })
		}
	)

	// ---- Gift grant ---------------------------------------------------------------
	// Mint a gift box directly into a player's inbox. With no `gift_id` the box is
	// the operator-configured default gift (see OPERATOR_DEFAULT_GIFT_* vars —
	// there is no authentic gift-box catalog, so its contents are the operator's
	// explicit choice, not Rec Room data); with `gift_id` the content of that
	// existing box is copied to the player. The box appears in
	// `/api/avatar/v2/gifts` and opens through the normal consume flow. Admin-key only.
	.post(
		'/api/admin/v1/gifts/grant',
		describeRoute({
			tags: ['Admin'],
			summary: 'Grant a gift box to a player',
			description:
				'Mint a gift box into the player’s inbox. Omit `gift_id` for the ' +
				'operator-configured default gift (OPERATOR_DEFAULT_GIFT_* vars; no ' +
				'authentic gift-box catalog exists, so its contents are the operator’s ' +
				'choice, not Rec Room data), or pass an existing box id to copy its ' +
				'contents. Admin-key only.',
			requestBody: jsonBody(
				UsernameBody.extend({
					gift_id: z
						.number()
						.int()
						.positive()
						.optional()
						.describe('Copy the contents of this existing gift box; omit for the operator-configured default gift'),
				}),
				'Who gets the gift and optionally which box to copy'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						giftId: z.number(),
					}),
					'The gift box that was granted'
				),
				400: json(AdminError, 'Bad username'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username, or no such gift box'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			const giftId = body.gift_id
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (giftId !== undefined && (typeof giftId !== 'number' || !Number.isInteger(giftId) || giftId <= 0)) {
				return c.json({ success: false as const, error: 'gift_id must be a positive integer' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			let content
			if (typeof giftId === 'number') {
				const source = await getGift(c.env.DB, giftId)
				if (!source) {
					return c.json({ success: false as const, error: 'no such gift box' }, 404)
				}
				// Copy the box's content; identity fields are regenerated by createGift.
				const { Id: _id, CreatedAt: _created, ...box } = source.gift
				content = box
			} else {
				// Operator-configured default gift: no authentic gift-box catalog
				// exists, so the contents are the operator's explicit choice via
				// OPERATOR_DEFAULT_GIFT_* vars — never presented as Rec Room data.
				// Defaults grant nothing.
				content = {
					FromPlayerId: OPERATOR_ACCOUNT_ID,
					ConsumableItemDesc: '',
					ConsumableCount: 0,
					AvatarItemDesc: '',
					AvatarItemType: 0,
					EquipmentPrefabName: '',
					EquipmentModificationGuid: '',
					CurrencyType: 2,
					Currency: intVar(c.env.OPERATOR_DEFAULT_GIFT_TOKENS, 0),
					Xp: intVar(c.env.OPERATOR_DEFAULT_GIFT_XP, 0),
					PackageType: 0,
					Message: typeof c.env.OPERATOR_DEFAULT_GIFT_MESSAGE === 'string'
						? c.env.OPERATOR_DEFAULT_GIFT_MESSAGE
						: '',
					GiftRarity: intVar(c.env.OPERATOR_DEFAULT_GIFT_RARITY, 0),
					Platform: -1,
					PlatformsToSpawnOn: -1,
					BalanceType: 0,
					GiftContext: 0,
				}
			}
			const { id } = await createGift(c.env.DB, account.accountId, content)
			logger.info('admin gift granted', {
				targetAccountId: account.accountId,
				giftId: id,
				copiedFrom: typeof giftId === 'number' ? giftId : null,
			})
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				giftId: id,
			})
		}
	)

	// ---- Player search ----------------------------------------------------------
	// Prefix-search Flux Rec accounts by username (case-insensitive), for the
	// Discord bot's "give <username> a rank" flows: the bot lists matches so the
	// owner picks the right player instead of guessing an exact username. Only
	// ever returns accounts that exist — there is no account creation here.
	// Admin-key only.
	.get(
		'/api/admin/v1/players/search',
		describeRoute({
			tags: ['Admin'],
			summary: 'Search Flux Rec players by username prefix',
			description: [
				'Case-insensitive username prefix search over existing accounts (max 10',
				'matches, alphabetical). Feeds the Discord bot’s rank/Plus/ban flows so the',
				'owner picks from real players. Never invents accounts. Admin-key only.',
			].join(' '),
			parameters: [
				{
					name: 'q',
					in: 'query',
					required: true,
					schema: { type: 'string' },
					description: 'Username prefix to search for (case-insensitive)',
				},
			],
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						players: z.array(
							z.object({
								username: z.string(),
								accountId: z.number(),
								displayName: z.string(),
								profileImage: z.string(),
								profileImageUrl: z.string().nullable(),
								hasPlus: z.boolean(),
								plusSince: z.string().nullable(),
								plusUntil: z.string().nullable(),
								isModerator: z.boolean(),
								isDeveloper: z.boolean(),
								isVerified: z.boolean(),
							})
						),
					}),
					'Matching players (up to 10)'
				),
				400: json(AdminError, 'Missing or empty q'),
				401: json(AdminError, 'Missing or wrong admin key'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const q = (c.req.query('q') ?? '').trim()
			if (q === '') {
				return c.json({ success: false as const, error: 'q is required' }, 400)
			}
			const matches = await searchAccounts(c.env.DB, q, 10)
			return c.json({
				success: true as const,
				players: matches.map((a) => ({
					username: a.username,
					accountId: a.accountId,
					displayName: a.displayName ?? '',
					profileImage: a.profileImage ?? '',
					profileImageUrl: cmoImageUrl(a.profileImage),
					hasPlus: isPlusActive(a),
					plusSince: a.plusSince ?? null,
					plusUntil: a.plusUntil ?? null,
					isModerator: a.isModerator === true,
					isDeveloper: a.isDeveloper === true,
					isVerified: a.isVerified === true,
				})),
			})
		}
	)

	// ---- Standalone voice ban ---------------------------------------------------
	// Mute a player's voice WITHOUT banning their account: sets `voiceBanUntil`
	// on the account, which the match worker enforces (match.app.ts) by refusing
	// them a voice server from connection-info — they can play but not speak.
	// `duration_minutes` 0 is permanent, positive is a timed voice ban that the
	// enforcement check lifts on expiry, -1 removes the voice ban. The ban
	// endpoints' `voice_ban` flag is the bundled variant; this is the surgical one.
	// Admin-key only.
	// ---- Who am I ------------------------------------------------------------------
	// The in-game owner tools use this to unlock themselves and to know the owner's
	// own username. 401 for everyone except the owner accounts.
	.get('/api/admin/v1/whoami', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const id = await authedId(c).catch(() => null)
		const [account] = id === null ? [] : await getAccountsByIds(c.env.DB, [id]).catch(() => [])
		return c.json({ success: true as const, username: account?.username ?? null, accountId: id })
	})

	// ---- Room boost grant ---------------------------------------------------------
	// Adds Room Boost consumables to a player's inventory (the same stacked row a gift
	// box opens into). Used by the owner's in-game Dev Only tools.
	.post(
		'/api/admin/v1/boosts/grant',
		describeRoute({
			tags: ['Admin'],
			summary: 'Give a player Room Boosts',
			description: 'Grants `count` Room Boost consumables (1-100) to the player. Admin-key or owner token.',
			requestBody: jsonBody(
				UsernameBody.extend({ count: z.number().int().min(1).max(100) }),
				'Who gets the boosts and how many'
			),
			responses: {
				200: json(
					z.object({ success: z.literal(true), username: z.string(), accountId: z.number(), count: z.number() }),
					'Granted'
				),
				400: json(AdminError, 'Bad request'),
				401: json(AdminError, 'Not authorized'),
				404: json(AdminError, 'No such player'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			const count = body.count
			if (username === '' || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100) {
				return c.json({ success: false as const, error: 'username and count (1-100) are required' }, 400)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) return c.json({ success: false as const, error: 'no such player' }, 404)
			const mappingId = await grantConsumable(c.env.DB, account.accountId, ROOM_BOOST_DESC, count)
			// Push live so the count shows in-game immediately — without this the
			// grant only appeared after a relog and the room page still asked to pay.
			try {
				await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
					account.accountId,
					NotificationType.ConsumableMappingAdded,
					{
						Id: mappingId,
						ConsumableItemDesc: ROOM_BOOST_DESC,
						CreatedAt: new Date().toISOString(),
						Count: count,
						InitialCount: count,
						IsActive: false,
						ActiveDurationMinutes: 0,
						IsTransferable: false,
					}
				)
			} catch (err) {
				logger.error('failed to push ConsumableMappingAdded for boost grant', {
					accountId: account.accountId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
			return c.json({ success: true as const, username: account.username, accountId: account.accountId, count })
		}
	)

	.post(
		'/api/admin/v1/voiceban/set',
		describeRoute({
			tags: ['Admin'],
			summary: 'Voice-ban a player (without banning their account)',
			description: [
				'Set or remove a standalone voice ban. 0 = permanent, a positive number =',
				'timed (lifts on expiry), -1 = remove. The player keeps playing but gets no',
				'voice server. Enforced by matchmaking via connection-info. Admin-key only.',
			].join(' '),
			requestBody: jsonBody(
				UsernameBody.extend({
					duration_minutes: z
						.number()
						.int()
						.describe('0 = permanent voice ban, positive = minutes, -1 = remove the voice ban'),
				}),
				'Whose voice to ban and for how long'
			),
			responses: {
				200: json(
					z.object({
						success: z.literal(true),
						username: z.string(),
						accountId: z.number(),
						voiceBanned: z.boolean(),
						voiceBanUntil: z.string().nullable(),
					}),
					'The voice-ban state now in force'
				),
				400: json(AdminError, 'Bad username or duration'),
				401: json(AdminError, 'Missing or wrong admin key'),
				404: json(AdminError, 'No account with that username'),
			},
		}),
		async (c) => {
			const denied = await requireAdminKey(c)
			if (denied) return denied
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
			const username = typeof body.username === 'string' ? body.username.trim() : ''
			const durationMinutes = body.duration_minutes
			if (username === '') {
				return c.json({ success: false as const, error: 'username is required' }, 400)
			}
			if (
				typeof durationMinutes !== 'number' ||
				!Number.isInteger(durationMinutes) ||
				(durationMinutes < 0 && durationMinutes !== -1)
			) {
				return c.json(
					{
						success: false as const,
						error: 'duration_minutes must be 0, a positive integer, or -1 to remove',
					},
					400
				)
			}
			const account = await getAccountByUsername(c.env.DB, username)
			if (!account) {
				return c.json({ success: false as const, error: 'no such player' }, 404)
			}
			if (account.accountId === OPERATOR_ACCOUNT_ID) {
				return c.json(
					{ success: false as const, error: 'the owner account cannot be voice-banned' },
					400
				)
			}
			let voiceBanUntil: string | null = null
			if (durationMinutes === -1) {
				await c.env.DB.prepare(
					`UPDATE account SET data = json_remove(data, '$.voiceBanUntil') WHERE account_id = ?1`
				)
					.bind(account.accountId)
					.run()
			} else {
				voiceBanUntil =
					durationMinutes === 0 ? NEVER_EXPIRES_ISO : new Date(Date.now() + durationMinutes * 60_000).toISOString()
				await updateAccount(c.env.DB, account.accountId, { voiceBanUntil })
			}
			logger.info('admin voiceban set', {
				targetAccountId: account.accountId,
				durationMinutes,
			})
			return c.json({
				success: true as const,
				username: account.username,
				accountId: account.accountId,
				voiceBanned: voiceBanUntil !== null,
				voiceBanUntil,
			})
		}
	)
	// RipoBot's Owner/Co-Owner announcement command. Stores a durable item for
	// /api/announcement/v1/get and pushes the same payload on the client's live
	// AnnouncementUpdate channel so the Official announcements tab refreshes.
	.post('/api/admin/v1/announcements/create', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied

		let form: FormData
		try {
			form = await c.req.formData()
		} catch {
			return c.json({ success: false as const, error: 'multipart_form_required' }, 400)
		}
		const title = String(form.get('title') ?? '').trim()
		const body = String(form.get('body') ?? '').trim()
		if (title.length === 0 || title.length > 120 || body.length === 0 || body.length > 4000) {
			return c.json({ success: false as const, error: 'title_or_body_invalid' }, 400)
		}
		// Optional targeting: JSON array / comma list of account ids. Absent = everybody.
		const rawTargets = form.get('targetAccountIds') ?? form.get('target_account_ids')
		const targetAccountIds = parseTargetAccountIds(
			rawTargets === null ? null : String(rawTargets)
		)
		if (rawTargets !== null && String(rawTargets).trim() !== '' && targetAccountIds === null) {
			return c.json({ success: false as const, error: 'target_account_ids_invalid' }, 400)
		}

		const image = form.get('image')
		let imageName = ''
		if (image !== null) {
			if (!(image instanceof File)) {
				return c.json({ success: false as const, error: 'image_must_be_a_file' }, 400)
			}
			if (image.size === 0 || image.size > MAX_ANNOUNCEMENT_IMAGE_BYTES) {
				return c.json({ success: false as const, error: 'image_size_invalid' }, 413)
			}
			const mime = image.type.toLowerCase()
			const ext = mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : null
			if (ext === null) {
				return c.json({ success: false as const, error: 'image_must_be_png_or_jpeg' }, 415)
			}
			const imageBytes = await image.arrayBuffer()
			const signature = new Uint8Array(imageBytes.slice(0, 8))
			const isPng =
				ext === '.png' &&
				signature.length === 8 &&
				[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
					(byte, index) => signature[index] === byte
				)
			const isJpeg =
				ext === '.jpg' &&
				signature[0] === 0xff &&
				signature[1] === 0xd8 &&
				signature[2] === 0xff
			if (!isPng && !isJpeg) {
				return c.json({ success: false as const, error: 'image_content_invalid' }, 415)
			}
			imageName = `announcements/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`
			try {
				await putBlob(c.env, 'IMAGES', imageName, imageBytes, { contentType: mime })
			} catch (error) {
				logger.error('failed to store RipoBot announcement image', {
					error: error instanceof Error ? error.message : String(error),
				})
				return c.json({ success: false as const, error: 'image_storage_failed' }, 503)
			}
		}

		// Keep IDs time-sortable while avoiding collisions with the player
		// announcement route, which also runs on this worker.
		const announcementId =
			Date.now() * 1024 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 1024)
		const createdAt = new Date().toISOString()
		try {
			await ensureAnnouncementTable(c.env.DB)
			await c.env.DB.prepare(
				`INSERT INTO announcement (announcement_id, title, body, image_name, created_by, created_at, target_account_ids)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
			)
				.bind(
					announcementId,
					title,
					body,
					imageName || null,
					OPERATOR_ACCOUNT_ID,
					createdAt,
					targetAccountIds ? JSON.stringify(targetAccountIds) : null
				)
				.run()
		} catch (error) {
			logger.error('failed to store RipoBot announcement', {
				announcementId,
				error: error instanceof Error ? error.message : String(error),
			})
			return c.json({ success: false as const, error: 'announcement_storage_failed' }, 503)
		}

		const payload: AnnouncementPayload = {
			AnnouncementId: clientAnnouncementId(announcementId),
			AnnouncementType: 1,
			Title: title,
			Body: body,
			ImageName: imageName,
			LinkType: 0,
			LinkName: '',
			LinkButtonLabel: '',
			LinkUri: '',
			Platform: 0,
			CreatedAt: createdAt,
		}
		let delivered = 0
		try {
			const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
			if (targetAccountIds) {
				// Instant per-player push, one batched hub RPC; hub queues for offline targets.
				const result = await hub.notifyPlayers(
					targetAccountIds,
					NotificationType.AnnouncementUpdate,
					{ ...payload }
				)
				delivered = result.delivered + result.queued
			} else {
				const result = await hub.broadcast(NotificationType.AnnouncementUpdate, { ...payload })
				delivered = result.delivered
			}
		} catch (error) {
			logger.error('failed to push RipoBot announcement update', {
				announcementId,
				error: error instanceof Error ? error.message : String(error),
			})
		}

		return c.json({ success: true as const, ...payload, delivered, targetAccountIds })
	})
	.get('/api/admin/v1/announcements/list', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const announcements = await listAnnouncements(c.env.DB)
		return c.json({
			success: true as const,
			announcements: announcements.map((a) => ({
				...a,
				imageUrl: a.imageName
					? cmoImageUrl(a.imageName) ?? ''
					: '',
			})),
		})
	})
	.post('/api/admin/v1/announcements/delete', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const id = typeof body.id === 'number' ? body.id : Number(body.id)
		if (!Number.isFinite(id) || id <= 0)
			return c.json({ success: false as const, error: 'id is required' }, 400)
		const removed = await deleteAnnouncement(c.env.DB, id)
		if (!removed) return c.json({ success: false as const, error: 'no such announcement' }, 404)
		if (removed.imageName.startsWith('announcements/')) {
			await deleteBlobs(c.env, 'IMAGES', removed.imageName).catch(() => {})
		}
		try {
			const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
			if (removed.targetAccountIds) {
				await hub.notifyPlayers(removed.targetAccountIds, NotificationType.AnnouncementDelete, {
					AnnouncementId: clientAnnouncementId(removed.announcementId),
				})
			} else {
				await hub.broadcast(NotificationType.AnnouncementDelete, {
					AnnouncementId: clientAnnouncementId(removed.announcementId),
				})
			}
		} catch {
			/* best-effort instant removal */
		}
		return c.json({ success: true as const, deleted: removed.announcementId })
	})
	// ---- Troll page (owner only, same requireAdminKey gate) -------------------
	// Hub pushes the client already handles (announcement, moderation
	// kick/warning, logout, refresh), voice-ban flag, gift mint — plus the
	// client-command channel below for effects with no server lever (fly,
	// Maker Pen, freeze, screenshot, takeover-nudge): queued in D1, applied
	// by the target's own client plugin on its 5s poll.
	.post('/api/admin/v1/troll/action', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		const username = typeof body.username === 'string' ? body.username.trim() : ''
		const action = typeof body.action === 'string' ? body.action : ''
		const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : ''
		if (!username || !action)
			return c.json({ success: false as const, error: 'username and action are required' }, 400)
		const account = await getAccountByUsername(c.env.DB, username)
		if (!account) return c.json({ success: false as const, error: 'no such player' }, 404)
		const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
		const presence = await getPresence<{ roomInstanceId?: number }>(c.env.DB, account.accountId)
		let detail = ''
		try {
			switch (action) {
				case 'jumpscare': {
					const payload: AnnouncementPayload = {
						AnnouncementId: clientAnnouncementId(Date.now() * 1024 + 7),
						AnnouncementType: 1,
						Title: message || 'BOO!',
						Body: 'The owner is watching you...',
						ImageName: '',
						LinkType: 0,
						LinkName: '',
						LinkButtonLabel: '',
						LinkUri: '',
						Platform: 0,
						CreatedAt: new Date().toISOString(),
					}
					await hub.notifyPlayer(account.accountId, NotificationType.AnnouncementUpdate, { ...payload })
					detail = 'jumpscare announcement pushed to target only'
					break
				}
				case 'warn':
				case 'kick_dorm': {
					const frame: ModerationKickPayload = {
						ReportCategory: KickReportCategory.Moderator,
						Duration: 0,
						GameSessionId: presence?.roomInstance?.roomInstanceId ?? 0,
						IsHostKick: false,
						Message: message || (action === 'warn' ? 'Warning from the owner.' : 'Sent to your dorm by the owner.'),
						PlayerIdReporter: OPERATOR_ACCOUNT_ID,
						IsBan: false,
						IsVoiceModAutoban: false,
						IsWarning: action === 'warn',
						VoteKickReason: message,
						TimeoutStartedAt: new Date().toISOString(),
					}
					if (action === 'kick_dorm') await deletePresence(c.env.DB, account.accountId)
					await hub.notifyPlayerEphemeral(account.accountId, NotificationType.ModerationKick, { ...frame })
					detail = action === 'warn' ? 'warning pushed' : 'kick-to-dorm pushed, presence cleared'
					break
				}
				case 'mute':
					await updateAccount(c.env.DB, account.accountId, {
						voiceBanUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
					})
					detail = 'voice muted 60 minutes (applies on voice reconnect)'
					break
				case 'unmute':
					await c.env.DB.prepare(
						`UPDATE account SET data = json_remove(data, '$.voiceBanUntil') WHERE account_id = ?1`
					).bind(account.accountId).run()
					detail = 'voice mute removed'
					break
				case 'logout':
					await hub.notifyPlayerEphemeral(account.accountId, NotificationType.Logout, {})
					detail = 'logout pushed'
					break
				case 'refresh':
					await hub.notifyPlayerEphemeral(account.accountId, NotificationType.RefreshLogin, {})
					detail = 'login refresh pushed'
					break
				case 'gift_bomb': {
					const { id } = await createGift(c.env.DB, account.accountId, {
						FromPlayerId: OPERATOR_ACCOUNT_ID,
						ConsumableItemDesc: '',
						ConsumableCount: 0,
						AvatarItemDesc: '',
						AvatarItemType: 0,
						EquipmentPrefabName: '',
						EquipmentModificationGuid: '',
						CurrencyType: 2,
						Currency: 100,
						Xp: 0,
						PackageType: 0,
						Message: message || 'Trolled by the owner',
						GiftRarity: 0,
						Platform: -1,
						PlatformsToSpawnOn: -1,
						BalanceType: 0,
						GiftContext: 0,
					})
					await hub.notifyPlayer(account.accountId, NotificationType.GiftPackageReceived, { Id: id })
					detail = `gift box ${id} minted + pushed`
					break
				}
				case 'fly_on':
				case 'fly_off':
				case 'makerpen_on':
				case 'makerpen_off':
				case 'freeze':
				case 'unfreeze':
				case 'screenshot':
				case 'move': {
					const command: ClientCommand = { action }
					if (action === 'move') {
						const clamp = (v: unknown, max: number) => {
							const n = typeof v === 'number' ? v : Number(v)
							return Number.isFinite(n) ? Math.max(-max, Math.min(max, n)) : 0
						}
						command.dx = clamp(body.dx, 100)
						command.dy = clamp(body.dy, 100)
						command.dz = clamp(body.dz, 100)
						command.yaw = clamp(body.yaw, 360)
					}
					const commandId = await enqueueClientCommand(c.env.DB, account.accountId, command)
					detail = `client command ${commandId} queued (${action}); target client applies on its next poll (~5s while in game)`
					break
				}
				default:
					return c.json({ success: false as const, error: `unknown troll action: ${action}` }, 400)
			}
		} catch (err) {
			logger.error('troll action failed', { action, accountId: account.accountId, error: err instanceof Error ? err.message : String(err) })
			return c.json({ success: false as const, error: 'troll action failed' }, 503)
		}
		logger.info('troll action', { action, targetAccountId: account.accountId })
		return c.json({
			success: true as const,
			action,
			username: account.username,
			accountId: account.accountId,
			online: presence !== null,
			detail,
		})
	})
	// Spectate preview: presence + room + latest photos. No live screen feed
	// exists server-side (client renders locally, nothing streams frames up).
	.get('/api/admin/v1/troll/spectate', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const username = (c.req.query('username') ?? '').trim()
		if (!username) return c.json({ success: false as const, error: 'username is required' }, 400)
		const account = await getAccountByUsername(c.env.DB, username)
		if (!account) return c.json({ success: false as const, error: 'no such player' }, 404)
		const presence = await getPresence(c.env.DB, account.accountId)
		const roomId = presence ? presenceRoomId(presence.roomInstance) : null
		const room = roomId !== null ? await getRoomById(c.env.DB, roomId) : null
		const { results } = await c.env.DB.prepare(
			`SELECT data FROM image WHERE player_id = ?1 ORDER BY id DESC LIMIT 6`
		).bind(account.accountId).all<{ data: string }>().catch(() => ({ results: [] as Array<{ data: string }> }))
		const photos = results.flatMap((r) => {
			try {
				const img = JSON.parse(r.data) as { Id?: number; ImageName?: string; RoomId?: number | null; CreatedAt?: string }
				return img.ImageName
					? [{ id: img.Id ?? null, imageUrl: cmoImageUrl(img.ImageName) ?? '', roomId: img.RoomId ?? null, createdAt: img.CreatedAt ?? null }]
					: []
			} catch {
				return []
			}
		})
		const shot = await getClientScreenshot(c.env.DB, account.accountId)
		return c.json({
			success: true as const,
			username: account.username,
			accountId: account.accountId,
			online: presence !== null,
			room: room ? { roomId: room.RoomId, name: room.Name, imageName: room.ImageName ?? null } : null,
			photos,
			// Latest still the target's client uploaded for a `screenshot`
			// client-command (data URL for direct <img> use), or null.
			screenshot: shot
				? { imageDataUrl: `data:image/jpeg;base64,${shot.image}`, updatedAt: shot.updatedAt }
				: null,
			note: 'Presence/room/photos + latest requested screenshot still — no live screen stream exists server-side.',
		})
	})
	// ---- Client-command channel (target client plugin, game auth) -----------
	// Poll: hand out queued owner commands for the caller, marking them
	// delivered. Flat { id, action, dx?, dy?, dz?, yaw? } objects — the
	// plugin regex-scans the body (TrollClientPatch.PollCommands).
	.get('/api/client-commands/poll', async (c) => {
		const id = await authedId(c).catch(() => null)
		if (id === null) return c.json({ success: false as const, error: 'unauthorized' }, 401)
		const commands = await pollClientCommands(c.env.DB, id)
		// Idle poll cadence hint for the plugin (clamped client-side to
		// 30-600s): lets quota pressure be eased without a plugin update.
		// Older plugins ignore the extra field.
		return c.json({ success: true as const, commands, pollAfterSeconds: 120 })
	})
	// Screenshot sink: { image: "<base64 jpeg>" } from the caller's client,
	// stored as their latest spectate still (read via troll/spectate).
	.post('/api/client-commands/screenshot', async (c) => {
		const id = await authedId(c).catch(() => null)
		if (id === null) return c.json({ success: false as const, error: 'unauthorized' }, 401)
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
		let image = typeof body.image === 'string' ? body.image.trim() : ''
		if (image.startsWith('data:')) image = image.slice(image.indexOf(',') + 1)
		if (!image) return c.json({ success: false as const, error: 'image is required' }, 400)
		if (image.length > MAX_SCREENSHOT_BASE64_CHARS)
			return c.json({ success: false as const, error: 'image too large' }, 413)
		if (!/^[A-Za-z0-9+/=\s]+$/.test(image))
			return c.json({ success: false as const, error: 'image must be base64' }, 400)
		const updatedAt = await storeClientScreenshot(c.env.DB, id, image.replace(/\s+/g, ''))
		return c.json({ success: true as const, updatedAt })
	})
	// ---- Store discounts --------------------------------------------------
	// Operator percent-off for the game store. The config lives in the shared
	// D1 (econ/src/store-discount.ts); econ applies it inside applyPricePolicy
	// so storefront, purchasableitems and the buyItem price check all serve
	// the discounted price — this is not a display-only label.
	.get('/api/admin/v1/store-discount', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const discount = await getStoreDiscount(c.env.DB)
		return c.json({
			success: true as const,
			discount,
			active: isStoreDiscountActive(discount),
			categories: [...STORE_DISCOUNT_CATEGORIES],
			audit: await listStoreDiscountAudit(c.env.DB, 20),
		})
	})
	.post('/api/admin/v1/store-discount/preview', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const parsed = parseStoreDiscountInput(await c.req.json().catch(() => null))
		if (!parsed.ok) return c.json({ success: false as const, error: parsed.error }, 400)
		const preview = await previewStoreDiscount(c, parsed.value)
		return c.json({ success: true as const, ...preview })
	})
	.post('/api/admin/v1/store-discount/set', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const parsed = parseStoreDiscountInput(await c.req.json().catch(() => null))
		if (!parsed.ok) return c.json({ success: false as const, error: parsed.error }, 400)
		const actor = (await callerAccount(c))?.username ?? 'admin-key'
		const discount = await setStoreDiscount(c.env.DB, parsed.value, actor)
		const preview = await previewStoreDiscount(c, parsed.value)
		logger.info('admin store discount set', {
			actor,
			percent: discount.percent,
			scope: discount.scope,
			category: discount.category,
			itemCount: discount.itemIds.length,
		})
		return c.json({
			success: true as const,
			discount,
			active: isStoreDiscountActive(discount),
			...preview,
		})
	})
	.post('/api/admin/v1/store-discount/clear', async (c) => {
		const denied = await requireAdminKey(c)
		if (denied) return denied
		const actor = (await callerAccount(c))?.username ?? 'admin-key'
		const { cleared, previous } = await clearStoreDiscount(c.env.DB, actor)
		logger.info('admin store discount cleared', { actor, cleared })
		return c.json({ success: true as const, cleared, previous, discount: null, active: false })
	})

/**
 * Affected-item preview against the live main store (storefront 3, the
 * Watch-menu catalog), read through the ECON service binding. Admin-only and
 * low volume, so one full-catalog read is fine; econ serves it from its
 * bytes memo / edge cache. Best-effort: if econ cannot answer, the count is
 * null rather than a guessed number.
 */
async function previewStoreDiscount(
	c: Context<App>,
	input: Omit<StoreDiscount, 'updatedAt' | 'updatedBy'>
): Promise<{
	affectedCount: number | null
	totalItems: number | null
	examples: Array<{ id: number; name: string; currentPrice: number | null }>
}> {
	try {
		const res = await c.env.ECON.fetch('https://econ/api/storefronts/v3/3')
		if (!res.ok) return { affectedCount: null, totalItems: null, examples: [] }
		const catalog = (await res.json()) as {
			StoreItems?: Array<{
				PurchasableItemId: number
				Prices?: Array<{ CurrencyType?: number; Price?: number }>
				GiftDrop?: { FriendlyName?: string; [key: string]: unknown }
			}>
		}
		const items = Array.isArray(catalog.StoreItems) ? catalog.StoreItems : []
		const probe: StoreDiscount = { ...input, updatedAt: '', updatedBy: '' }
		const affected = items.filter((item) => discountCoversItem(probe, item))
		return {
			affectedCount: affected.length,
			totalItems: items.length,
			examples: affected.slice(0, 5).map((item) => ({
				id: item.PurchasableItemId,
				name: item.GiftDrop?.FriendlyName ?? '',
				currentPrice:
					item.Prices?.find((price) => price.CurrencyType === 2)?.Price ?? null,
			})),
		}
	} catch {
		return { affectedCount: null, totalItems: null, examples: [] }
	}
}
