import { Hono } from 'hono'

import { getAccount, getAccountByUsername, updateAccount } from '@repo/domain'
import { logger } from '@repo/hono-helpers'
import { validateAndGetAccountId } from '@repo/jwt'

import {
	ALL_PLATFORMS,
	creditCurrency,
	CurrencyType,
	DEFAULT_STARTING_TOKENS,
	getBalance,
	spendCurrency,
} from '../../econ/src/balance-db'
import { countConsumable, grantConsumable, ROOM_BOOST_DESC } from '../../econ/src/consumables-db'
import { NotificationType } from '../../notify/src/notification-types'

import type { Context } from 'hono'
import type { App } from './context'

/**
 * Flux <-> Flux Rec bridge (v2). The Flux website signs players in with their GAME
 * username + password, shows their wallet, sells Flux Rec Plus and Room Boosts for tokens,
 * runs daily challenges and pays tokens for picture posts. Everything that changes the
 * account is pushed straight to the player's live game session over the notifications hub,
 * so a purchase lands in game without changing rooms or restarting.
 * Contract: FLUX_API_CONTRACT.md (kept with the Flux website).
 */

type C = Context<App>
const HUB = 'global'
const IMG = 'https://img.ripo-ripoteam.workers.dev'
const PHOTO_POST_REWARD = 25
const PHOTO_POSTS_PAID_PER_DAY = 10
const PLUS_DAYS = 30

const BRIDGE_DDL = [
	`CREATE TABLE IF NOT EXISTS flux_activity (
		account_id INTEGER NOT NULL, type TEXT NOT NULL, ref TEXT NOT NULL,
		day TEXT NOT NULL, earned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, type, ref))`,
	`CREATE INDEX IF NOT EXISTS idx_flux_activity_day ON flux_activity (account_id, day)`,
	`CREATE TABLE IF NOT EXISTS flux_challenge_claim (
		account_id INTEGER NOT NULL, day TEXT NOT NULL, challenge_id TEXT NOT NULL,
		reward INTEGER NOT NULL, created_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, day, challenge_id))`,
]
let ddlDone = false
async function ensureTables(c: C): Promise<void> {
	if (ddlDone) return
	await c.env.DB.batch(BRIDGE_DDL.map((sql) => c.env.DB.prepare(sql)))
	ddlDone = true
}

const fail = (c: C, status: 400 | 401 | 404 | 429 | 502, error: string, message: string) =>
	c.json({ error, message }, status)

const startingTokens = (c: C) => {
	const raw = Number.parseInt(String((c.env as Record<string, unknown>).STARTING_TOKENS ?? ''), 10)
	return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_STARTING_TOKENS
}
const today = () => new Date().toISOString().slice(0, 10)
const nextReset = () => {
	const d = new Date()
	d.setUTCHours(24, 0, 0, 0)
	return d.toISOString()
}

async function bearerId(c: C): Promise<number | null> {
	return validateAndGetAccountId(c.req.raw, await c.env.JWT_SECRET.get())
}

async function body(c: C): Promise<Record<string, unknown>> {
	return ((await c.req.json().catch(() => null)) as Record<string, unknown> | null) ?? {}
}

// ---- hub pushes (best effort) -------------------------------------------------------

async function push(c: C, accountId: number, type: NotificationType, payload: Record<string, unknown>) {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB).notifyPlayer(accountId, type, payload)
	} catch (err) {
		logger.error('fluxbridge hub push failed', {
			accountId,
			type: String(type),
			error: err instanceof Error ? err.message : String(err),
		})
	}
}
/** Absolute "your token balance is now X" frame (see econ's balance-frame rule). */
const pushTokens = (c: C, id: number, balance: number) =>
	push(c, id, NotificationType.StorefrontBalanceUpdate, {
		Balance: balance,
		CurrencyType: CurrencyType.RecCenterTokens,
		Platform: ALL_PLATFORMS,
	})

// ---- auth (via the auth worker's own /connect/token) --------------------------------

async function authGrant(c: C, fields: Record<string, string>): Promise<Response> {
	const req = new Request('https://auth.ripo-ripoteam.workers.dev/connect/token', {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded',
			'cf-connecting-ip': c.req.header('cf-connecting-ip') ?? '',
		},
		body: new URLSearchParams({ ver: '20260323.14', ...fields }).toString(),
	})
	const auth = (c.env as { AUTH?: Fetcher }).AUTH
	return auth ? auth.fetch(req) : fetch(req)
}

async function firebaseCredential(c: C, accountId: number) {
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(`flux-firebase:${await c.env.JWT_SECRET.get()}`),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(accountId)))
	const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
	return { email: `p${accountId}@players.fluxrec.app`, password: `Fx-${hex.slice(0, 40)}` }
}

async function accountView(c: C, accountId: number) {
	const a = await getAccount(c.env.DB, accountId)
	const data = a as unknown as Record<string, unknown> | null
	const img = typeof data?.profileImage === 'string' ? data.profileImage : ''
	return {
		accountId,
		username: a?.username ?? '',
		displayName: a?.displayName ?? a?.username ?? '',
		profileImage: img && img !== 'DefaultProfileImage.jpg' ? `${IMG}/${img}` : null,
		createdAt: typeof data?.createdAt === 'string' ? data.createdAt : new Date().toISOString(),
		needsSetup: data?.needsOrientation === true,
	}
}

async function session(c: C, res: Response, extra: Record<string, unknown> = {}) {
	const tok = (await res.json().catch(() => null)) as
		| { access_token?: string; refresh_token?: string; expires_in?: number }
		| null
	if (!tok?.access_token) return null
	const payload = JSON.parse(atob(tok.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
	const accountId = Number(payload.sub)
	return {
		accessToken: tok.access_token,
		refreshToken: tok.refresh_token ?? '',
		expiresAt: new Date((payload.exp ?? Date.now() / 1000 + 86400) * 1000).toISOString(),
		account: await accountView(c, accountId),
		firebase: await firebaseCredential(c, accountId),
		...extra,
	}
}

// ---- wallet / plus / boosts ---------------------------------------------------------

async function plusState(c: C, id: number) {
	const row = await c.env.DB.prepare(
		"SELECT json_extract(data, '$.hasPlus') AS p, json_extract(data, '$.plusUntil') AS u FROM account WHERE account_id = ?1"
	)
		.bind(id)
		.first<{ p: unknown; u: string | null }>()
	const on = row?.p === 1 || row?.p === 'true' || row?.p === true
	const until = row?.u ?? null
	return { active: on && (!until || new Date(until).getTime() > Date.now()), until: on ? until : null }
}

function plusPrice(c: C) {
	const raw = (c.env as Record<string, unknown>).PLUS_PRICE_TOKENS
	const regular = raw === undefined || raw === null || raw === '' ? 10000 : Number(raw) || 10000
	const saturday = new Date().getUTCDay() === 6
	return { regular, price: saturday ? Math.round((regular * 0.65) / 100) * 100 : regular, saturday }
}

const BOOST_PACKS: Record<string, { amount: number; price: number; badge: string | null }> = {
	boost_1: { amount: 1, price: 500, badge: null },
	boost_5: { amount: 5, price: 2250, badge: null },
	boost_10: { amount: 10, price: 4000, badge: 'Popular' },
	boost_25: { amount: 25, price: 9000, badge: 'Best value' },
}

async function shopItems(c: C, id: number | null) {
	const plus = plusPrice(c)
	const owned = id === null ? undefined : (await plusState(c, id)).active
	return {
		saturdayDeal: plus.saturday,
		items: [
			{
				sku: 'plus_30d',
				kind: 'plus',
				name: 'Flux Rec Plus',
				description: '30 days of Plus: member perks and discounts, applied in game instantly.',
				priceTokens: plus.price,
				regularPriceTokens: plus.regular,
				amount: PLUS_DAYS,
				badge: plus.saturday ? 'Saturday deal' : null,
				owned,
			},
			...Object.entries(BOOST_PACKS).map(([sku, p]) => ({
				sku,
				kind: 'boost',
				name: `${p.amount} Room Boost${p.amount > 1 ? 's' : ''}`,
				description: 'Boost a room up the charts. Lands in your game inventory instantly.',
				priceTokens: p.price,
				regularPriceTokens: p.price,
				amount: p.amount,
				badge: p.badge,
			})),
		],
	}
}

// ---- challenges ---------------------------------------------------------------------

type Def = { id: string; source: 'game' | 'social'; title: string; description: string; goal: number; reward: number }
const GAME: Def[] = [
	{ id: 'g_photo1', source: 'game', title: 'Say cheese', description: 'Take a photo with your in-game camera', goal: 1, reward: 100 },
	{ id: 'g_photo3', source: 'game', title: 'Photographer', description: 'Take 3 photos in game', goal: 3, reward: 200 },
	{ id: 'g_public', source: 'game', title: 'Show it off', description: 'Share a game photo publicly', goal: 1, reward: 150 },
	{ id: 'g_subscribe', source: 'game', title: 'Fan club', description: 'Subscribe to a creator in game', goal: 1, reward: 150 },
	{ id: 'g_play', source: 'game', title: 'Drop in', description: 'Join any room in Flux Rec today', goal: 1, reward: 100 },
]
const SOCIAL: Def[] = [
	{ id: 's_post', source: 'social', title: 'Say hi', description: 'Make a post on Flux', goal: 1, reward: 100 },
	{ id: 's_photo', source: 'social', title: 'Picture day', description: 'Post 2 pictures on Flux', goal: 2, reward: 200 },
	{ id: 's_like', source: 'social', title: 'Spread love', description: 'Like 5 posts', goal: 5, reward: 100 },
	{ id: 's_comment', source: 'social', title: 'Join the chat', description: 'Comment on 3 posts', goal: 3, reward: 150 },
	{ id: 's_follow', source: 'social', title: 'Make friends', description: 'Follow 2 people', goal: 2, reward: 100 },
	{ id: 's_repost', source: 'social', title: 'Pass it on', description: 'Repost a post', goal: 1, reward: 75 },
]
const SOCIAL_TYPES: Record<string, string[]> = {
	s_post: ['post', 'photo_post', 'game_photo_shared'],
	s_photo: ['photo_post', 'game_photo_shared'],
	s_like: ['like'],
	s_comment: ['comment'],
	s_follow: ['follow'],
	s_repost: ['repost'],
}

function pick<T>(list: T[], n: number, seed: string): T[] {
	let h = 2166136261
	for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0
	const out = [...list]
	for (let i = out.length - 1; i > 0; i--) {
		h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0
		const j = h % (i + 1)
		;[out[i], out[j]] = [out[j], out[i]]
	}
	return out.slice(0, n)
}

async function count(c: C, sql: string, ...binds: unknown[]): Promise<number> {
	const row = await c.env.DB.prepare(sql)
		.bind(...binds)
		.first<{ n: number }>()
		.catch(() => null)
	return row?.n ?? 0
}

async function gameProgress(c: C, id: number, def: Def, day: string): Promise<number> {
	const photosToday = `SELECT COUNT(*) AS n FROM image WHERE player_id = ?1 AND instr(json_extract(data, '$.CreatedAt'), ?2) > 0`
	switch (def.id) {
		case 'g_photo1':
		case 'g_photo3':
			return count(c, photosToday, id, day)
		case 'g_public':
			return count(c, `${photosToday} AND json_extract(data, '$.Accessibility') = 1`, id, day)
		case 'g_subscribe':
			return count(c, 'SELECT COUNT(*) AS n FROM player_subscription WHERE subscriber_id = ?1 AND created_at >= ?2', id, day)
		case 'g_play': {
			const dayStart = Date.parse(`${day}T00:00:00Z`) / 1000
			return count(
				c,
				'SELECT COUNT(*) AS n FROM presence WHERE account_id = ?1 AND room_instance_id > 0 AND expires_at > ?2',
				id,
				dayStart
			)
		}
	}
	return 0
}

async function challengesFor(c: C, id: number) {
	await ensureTables(c)
	const day = today()
	const defs = [...pick(GAME, 3, `${id}:${day}:g`), ...pick(SOCIAL, 3, `${id}:${day}:s`)]
	const claimed = new Set(
		(
			await c.env.DB.prepare('SELECT challenge_id AS v FROM flux_challenge_claim WHERE account_id = ?1 AND day = ?2')
				.bind(id, day)
				.all<{ v: string }>()
		).results?.map((r) => r.v) ?? []
	)
	const counts = new Map(
		(
			await c.env.DB.prepare('SELECT type, COUNT(*) AS n FROM flux_activity WHERE account_id = ?1 AND day = ?2 GROUP BY type')
				.bind(id, day)
				.all<{ type: string; n: number }>()
		).results?.map((r) => [r.type, r.n]) ?? []
	)
	const challenges = await Promise.all(
		defs.map(async (d) => {
			const raw =
				d.source === 'game'
					? await gameProgress(c, id, d, day)
					: (SOCIAL_TYPES[d.id] ?? []).reduce((s, t) => s + (counts.get(t) ?? 0), 0)
			const progress = Math.min(raw, d.goal)
			const isClaimed = claimed.has(d.id)
			return { ...d, progress, claimed: isClaimed, claimable: !isClaimed && progress >= d.goal }
		})
	)
	return { day, resetsAt: nextReset(), challenges }
}

// ---- routes -------------------------------------------------------------------------

export const fluxBridge = new Hono<App>()
	.post('/fluxsocial/v2/login', async (c) => {
		const b = await body(c)
		const username = String(b.username ?? '').trim()
		const password = String(b.password ?? '')
		if (!username || !password) return fail(c, 400, 'invalid_credentials', 'Enter your username and password.')
		const res = await authGrant(c, { grant_type: 'password', username, password }).catch(() => null)
		if (!res) return fail(c, 502, 'auth_unreachable', 'Flux Rec sign-in is down for a moment. Try again soon.')
		if (!res.ok) return fail(c, 401, 'invalid_credentials', 'That username or password is wrong.')
		const s = await session(c, res)
		return s ? c.json(s) : fail(c, 502, 'auth_unreachable', 'Sign-in failed. Try again.')
	})
	.post('/fluxsocial/v2/refresh', async (c) => {
		const b = await body(c)
		const refresh = String(b.refreshToken ?? '')
		if (!refresh) return fail(c, 401, 'invalid_refresh', 'Please sign in again.')
		const res = await authGrant(c, { grant_type: 'refresh_token', refresh_token: refresh }).catch(() => null)
		if (!res?.ok) return fail(c, 401, 'invalid_refresh', 'Please sign in again.')
		const s = await session(c, res)
		return s ? c.json(s) : fail(c, 401, 'invalid_refresh', 'Please sign in again.')
	})
	.post('/fluxsocial/v2/register', async (c) => {
		const b = await body(c)
		const username = String(b.username ?? '').trim()
		const password = String(b.password ?? '')
		const displayName = String(b.displayName ?? '').trim() || username
		if (!/^[A-Za-z0-9]{3,20}$/.test(username)) {
			return fail(c, 400, 'invalid_username', 'Usernames are 3 to 20 letters and numbers.')
		}
		if (password.length < 6) return fail(c, 400, 'weak_password', 'Use a password of at least 6 characters.')
		if (await getAccountByUsername(c.env.DB, username)) {
			return fail(c, 400, 'username_taken', 'That username is already taken.')
		}
		const res = await authGrant(c, { grant_type: 'create_account', password }).catch(() => null)
		if (!res) return fail(c, 502, 'auth_unreachable', 'Sign-up is down for a moment. Try again soon.')
		if (!res.ok) {
			const err = (await res.json().catch(() => null)) as { error_description?: string } | null
			return fail(c, 429, 'rate_limited', err?.error_description ?? 'Too many new accounts from this network.')
		}
		const tok = (await res.clone().json()) as { access_token: string }
		const id = Number(JSON.parse(atob(tok.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub)
		// Race guard: someone may have taken the name meanwhile.
		const clash = await getAccountByUsername(c.env.DB, username)
		const finalName = clash && clash.accountId !== id ? `${username}${id}` : username
		await updateAccount(c.env.DB, id, {
			username: finalName,
			displayName: displayName.slice(0, 30),
			availableUsernameChanges: 2,
		})
		// Web-made accounts still do the avatar setup + Orientation the first time they play.
		await c.env.DB.prepare(
			"UPDATE account SET data = json_set(data, '$.needsOrientation', json('true'), '$.createdOnFlux', json('true')) WHERE account_id = ?1"
		)
			.bind(id)
			.run()
		const s = await session(c, res, { newAccount: true })
		return s ? c.json(s) : fail(c, 502, 'auth_unreachable', 'Sign-up failed. Try again.')
	})
	.get('/fluxsocial/v2/me', async (c) => {
		const id = await bearerId(c)
		if (id === null) return fail(c, 401, 'unauthorized', 'Please sign in again.')
		const [account, tokens, plus, boosts, level] = await Promise.all([
			accountView(c, id),
			getBalance(c.env.DB, id, CurrencyType.RecCenterTokens, startingTokens(c)),
			plusState(c, id),
			countConsumable(c.env.DB, id, ROOM_BOOST_DESC),
			count(c, 'SELECT level AS n FROM progression WHERE account_id = ?1', id),
		])
		return c.json({ account, wallet: { tokens }, plus, boosts: { count: boosts }, level: level || 1 })
	})
	.get('/fluxsocial/v2/profile/:username', async (c) => {
		const a = await getAccountByUsername(c.env.DB, c.req.param('username'))
		if (!a) return fail(c, 404, 'not_found', 'No Flux Rec player by that name.')
		const view = await accountView(c, a.accountId)
		const [level, subs, plus] = await Promise.all([
			count(c, 'SELECT level AS n FROM progression WHERE account_id = ?1', a.accountId),
			count(c, 'SELECT COUNT(*) AS n FROM player_subscription WHERE subscribed_to_id = ?1', a.accountId),
			plusState(c, a.accountId),
		])
		return c.json({
			accountId: a.accountId,
			username: view.username,
			displayName: view.displayName,
			profileImage: view.profileImage,
			level: level || 1,
			subscriberCount: subs,
			plus: plus.active,
			createdAt: view.createdAt,
		})
	})
	.get('/fluxsocial/v2/shop', async (c) => c.json(await shopItems(c, await bearerId(c))))
	.post('/fluxsocial/v2/shop/buy', async (c) => {
		const id = await bearerId(c)
		if (id === null) return fail(c, 401, 'unauthorized', 'Please sign in again.')
		const sku = String((await body(c)).sku ?? '')
		const st = startingTokens(c)
		let price: number
		if (sku === 'plus_30d') {
			if ((await plusState(c, id)).active) return fail(c, 400, 'already_owned', 'You already have Flux Rec Plus.')
			price = plusPrice(c).price
		} else if (BOOST_PACKS[sku]) {
			price = BOOST_PACKS[sku].price
		} else {
			return fail(c, 400, 'unknown_sku', 'That item is not in the shop.')
		}
		if (!(await spendCurrency(c.env.DB, id, CurrencyType.RecCenterTokens, price, st))) {
			return fail(c, 400, 'insufficient_funds', `You need ${price.toLocaleString('en-US')} Flux Tokens.`)
		}
		const tokens = await getBalance(c.env.DB, id, CurrencyType.RecCenterTokens, st)
		const pushes: Promise<unknown>[] = [
			push(c, id, NotificationType.StorefrontBalancePurchase, {
				BalanceAddType: 0,
				Delta: -price,
				Balance: tokens,
				Platform: ALL_PLATFORMS,
				CurrencyType: CurrencyType.RecCenterTokens,
			}),
		]
		if (sku === 'plus_30d') {
			const now = new Date()
			const until = new Date(now.getTime() + PLUS_DAYS * 86400_000)
			await c.env.DB.prepare(
				"UPDATE account SET data = json_set(data, '$.hasPlus', json('true'), '$.plusSince', ?2, '$.plusUntil', ?3) WHERE account_id = ?1"
			)
				.bind(id, now.toISOString(), until.toISOString())
				.run()
			// The client re-reads its subscription on this frame; RefreshLogin re-issues the
			// token so the `rn.plus` claim is set too.
			pushes.push(
				push(c, id, NotificationType.CommerceSubscriptionUpdate, {
					AccountId: id,
					IsActive: true,
					ExpirationDate: until.toISOString(),
				}),
				push(c, id, NotificationType.RefreshLogin, {})
			)
		} else {
			const amount = BOOST_PACKS[sku].amount
			const before = await countConsumable(c.env.DB, id, ROOM_BOOST_DESC)
			const mappingId = await grantConsumable(c.env.DB, id, ROOM_BOOST_DESC, amount)
			pushes.push(
				push(c, id, NotificationType.ConsumableMappingAdded, {
					Id: mappingId,
					ConsumableItemDesc: ROOM_BOOST_DESC,
					CreatedAt: new Date().toISOString(),
					Count: amount,
					InitialCount: before,
					IsActive: false,
					ActiveDurationMinutes: 0,
					IsTransferable: false,
				})
			)
		}
		await Promise.all(pushes)
		return c.json({
			ok: true,
			wallet: { tokens },
			plus: await plusState(c, id),
			boosts: { count: await countConsumable(c.env.DB, id, ROOM_BOOST_DESC) },
			receipt: { sku, priceTokens: price, at: new Date().toISOString() },
		})
	})
	.get('/fluxsocial/v2/challenges', async (c) => {
		const id = await bearerId(c)
		if (id === null) return fail(c, 401, 'unauthorized', 'Please sign in again.')
		return c.json(await challengesFor(c, id))
	})
	.post('/fluxsocial/v2/challenges/:cid/claim', async (c) => {
		const id = await bearerId(c)
		if (id === null) return fail(c, 401, 'unauthorized', 'Please sign in again.')
		const state = await challengesFor(c, id)
		const ch = state.challenges.find((x) => x.id === c.req.param('cid'))
		if (!ch) return fail(c, 404, 'not_found', 'That challenge is not on today’s list.')
		if (ch.claimed) return fail(c, 400, 'already_claimed', 'Already claimed.')
		if (!ch.claimable) return fail(c, 400, 'not_complete', 'Finish the challenge first.')
		const ins = await c.env.DB.prepare(
			'INSERT OR IGNORE INTO flux_challenge_claim (account_id, day, challenge_id, reward, created_at) VALUES (?1, ?2, ?3, ?4, ?5)'
		)
			.bind(id, state.day, ch.id, ch.reward, Date.now())
			.run()
		if (!ins.meta.changes) return fail(c, 400, 'already_claimed', 'Already claimed.')
		const tokens = await creditCurrency(c.env.DB, id, CurrencyType.RecCenterTokens, ch.reward, startingTokens(c))
		await pushTokens(c, id, tokens)
		return c.json({ ok: true, reward: ch.reward, wallet: { tokens } })
	})
	.post('/fluxsocial/v2/activity', async (c) => {
		const id = await bearerId(c)
		if (id === null) return fail(c, 401, 'unauthorized', 'Please sign in again.')
		await ensureTables(c)
		const b = await body(c)
		const type = String(b.type ?? '')
		const ref = String(b.ref ?? '').slice(0, 200)
		const allowed = ['post', 'photo_post', 'like', 'comment', 'follow', 'repost', 'game_photo_shared']
		if (!allowed.includes(type) || !ref) return fail(c, 400, 'bad_activity', 'Unknown activity.')
		const day = today()
		let earned = 0
		if (type === 'photo_post' || type === 'game_photo_shared') {
			const paid = await count(
				c,
				"SELECT COUNT(*) AS n FROM flux_activity WHERE account_id = ?1 AND day = ?2 AND earned > 0",
				id,
				day
			)
			if (paid < PHOTO_POSTS_PAID_PER_DAY) earned = PHOTO_POST_REWARD
		}
		const ins = await c.env.DB.prepare(
			'INSERT OR IGNORE INTO flux_activity (account_id, type, ref, day, earned, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
		)
			.bind(id, type, ref, day, earned, Date.now())
			.run()
		if (!ins.meta.changes) earned = 0
		const st = startingTokens(c)
		const tokens =
			earned > 0
				? await creditCurrency(c.env.DB, id, CurrencyType.RecCenterTokens, earned, st)
				: await getBalance(c.env.DB, id, CurrencyType.RecCenterTokens, st)
		if (earned > 0) await pushTokens(c, id, tokens)
		return c.json({ ok: true, earned, wallet: { tokens } })
	})
