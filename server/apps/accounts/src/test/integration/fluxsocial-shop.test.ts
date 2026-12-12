import { adminSecretsStore, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { beforeAll, describe, expect, test } from 'vitest'

import '../../accounts.app'

import { SCHEMA_DDL } from '@repo/domain'

import { FLUXSOCIAL_SCHEMA_DDL } from '../../fluxsocial-db'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create('test-signing-key')
	for (const stmt of SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of FLUXSOCIAL_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	const insert = env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
	await env.DB.batch([
		insert.bind(
			JSON.stringify({
				accountId: 42,
				username: 'Player42',
				displayName: 'Player 42',
				profileImage: 'DefaultProfileImage.jpg',
			})
		),
		// Account 999 is the econ stub's broke account: every purchase answers
		// insufficient_funds and its balance reads 100.
		insert.bind(
			JSON.stringify({
				accountId: 999,
				username: 'Player999',
				displayName: 'Player 999',
				profileImage: 'DefaultProfileImage.jpg',
			})
		),
	])
})

// Mint a token the way the `auth` worker does, signing with the shared test key.
const TEST_SECRET = 'test-signing-key'

const bearer = async (sub = '42'): Promise<Record<string, string>> => {
	const b64 = (input: ArrayBuffer | string): string => {
		const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
		let binary = ''
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(
		JSON.stringify({ sub, exp: now + 3600 })
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	return { Authorization: `Bearer ${signingInput}.${b64(sig)}` }
}

const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
	method: 'POST',
	headers: { 'Content-Type': 'application/json', ...headers },
	body: JSON.stringify(body),
})

/** Mint a code in-game, then exchange it on the website — the full happy path. */
async function linkAccount(sub = '42'): Promise<{ token: string; accountId: number }> {
	const mintRes = await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
		method: 'POST',
		headers: await bearer(sub),
	})
	expect(mintRes.status).toBe(200)
	const { code } = (await mintRes.json()) as { code: string }
	const exchangeRes = await exports.default.fetch(
		`${ORIGIN}/fluxsocial/exchange`,
		postJson({ code })
	)
	expect(exchangeRes.status).toBe(200)
	const body = (await exchangeRes.json()) as { token: string; accountId: number }
	return { token: body.token, accountId: body.accountId }
}

/** What the econ stub recorded (see vitest.config.ts), oldest first. */
async function econCalls(): Promise<
	Array<{ method: string; path: string; sub: string | null; body: unknown }>
> {
	const res = await env.ECON.fetch('https://proxy.internal/__calls')
	return (await res.json()) as Array<{
		method: string
		path: string
		sub: string | null
		body: unknown
	}>
}

async function resetEconCalls(): Promise<void> {
	await env.ECON.fetch('https://proxy.internal/__calls', { method: 'DELETE' })
}

const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')

async function hubSent(): Promise<Array<{ playerId: number; notificationType: string }>> {
	return (await (await hub().fetch('http://do/all')).json()) as Array<{
		playerId: number
		notificationType: string
	}>
}

async function resetHub(): Promise<void> {
	await hub().fetch('http://do/', { method: 'DELETE' })
}

describe('Flux Social shop', () => {
	test('GET /fluxsocial/shop returns balance, Plus price, and the catalog', async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			tokens: number
			hasPlus: boolean
			plusUntil: string | null
			plusPrice: number | null
			items: Array<{ id: string; price: number; boosts?: number }>
		}
		expect(body.tokens).toBe(20000)
		expect(body.hasPlus).toBe(false)
		expect(body.plusUntil).toBeNull()
		expect(body.plusPrice).toBe(10000)
		expect(body.items.map((item) => [item.id, item.price])).toEqual([
			['plus', 10000],
			['roomBoost3', 1500],
			['roomBoost10', 4500],
		])
		expect(body.items.find((item) => item.id === 'roomBoost3')?.boosts).toBe(3)
		expect(body.items.find((item) => item.id === 'roomBoost10')?.boosts).toBe(10)
	})

	test('GET /fluxsocial/shop 401s without a credential', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop`)
		expect(res.status).toBe(401)
	})

	test('GET /fluxsocial/shop reports Plus when the account row has it', async () => {
		await env.DB.prepare(
			`UPDATE account SET data = json_set(data, '$.hasPlus', json('true'), '$.plusUntil', ?2) WHERE account_id = ?1`
		)
			.bind(42, '2099-01-01T00:00:00.000Z')
			.run()
		try {
			const { token } = await linkAccount()
			const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop`, {
				headers: { Authorization: `Bearer ${token}` },
			})
			expect(res.status).toBe(200)
			const body = (await res.json()) as { hasPlus: boolean; plusUntil: string | null }
			expect(body.hasPlus).toBe(true)
			expect(body.plusUntil).toBe('2099-01-01T00:00:00.000Z')
		} finally {
			await env.DB.prepare(
				`UPDATE account SET data = json_set(data, '$.hasPlus', json('false')) WHERE account_id = 42`
			).run()
			await env.DB.prepare(
				`UPDATE account SET data = json_remove(data, '$.plusUntil') WHERE account_id = 42`
			).run()
		}
	})

	test('POST /fluxsocial/shop/purchase buys Plus and pushes a live update', async () => {
		const { token } = await linkAccount()
		await resetEconCalls()
		await resetHub()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'plus' }, { Authorization: `Bearer ${token}` })
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			item: string
			tokens: number | null
			hasPlus: boolean
		}
		expect(body.item).toBe('plus')
		expect(body.tokens).toBe(20000)
		// The econ stub answers the purchase but doesn't write the account row,
		// so the response reflects the stored row (no Plus yet). The real econ
		// writes hasPlus/plusUntil before accounts re-reads the row.
		expect(body.hasPlus).toBe(false)
		const calls = await econCalls()
		expect(
			calls.some(
				(call) =>
					call.method === 'POST' &&
					call.path === '/api/CampusCard/v1/PurchaseWithTokens' &&
					call.sub === '42'
			)
		).toBe(true)
		// The purchase pushed a live account update to the buyer (self frame).
		const sent = await hubSent()
		expect(
			sent.some(
				(entry) =>
					entry.playerId === 42 && entry.notificationType === 'SelfAccountUpdate'
			)
		).toBe(true)
	})

	test('POST /fluxsocial/shop/purchase buys a 3-pack of room boosts through buyItem', async () => {
		const { token } = await linkAccount()
		await resetEconCalls()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'roomBoost3' }, { Authorization: `Bearer ${token}` })
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			item: string
			tokens: number | null
			boostsGranted?: number
		}
		expect(body.item).toBe('roomBoost3')
		expect(body.boostsGranted).toBe(3)
		expect(body.tokens).toBe(20000)
		const calls = await econCalls()
		const buy = calls.find(
			(call) => call.method === 'POST' && call.path === '/api/storefronts/v2/buyItem'
		)
		expect(buy).toBeDefined()
		expect(buy?.sub).toBe('42')
		expect(buy?.body).toEqual({
			StorefrontType: 3,
			PurchasableItemId: 32322,
			CurrencyType: 2,
			RequestedPrice: 1500,
		})
	})

	test('POST /fluxsocial/shop/purchase buys the 10-pack', async () => {
		const { token } = await linkAccount()
		await resetEconCalls()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'roomBoost10' }, { Authorization: `Bearer ${token}` })
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { item: string; boostsGranted?: number }
		expect(body.item).toBe('roomBoost10')
		expect(body.boostsGranted).toBe(10)
		const calls = await econCalls()
		const buy = calls.find(
			(call) => call.method === 'POST' && call.path === '/api/storefronts/v2/buyItem'
		)
		expect(buy?.body).toEqual({
			StorefrontType: 3,
			PurchasableItemId: 32323,
			CurrencyType: 2,
			RequestedPrice: 4500,
		})
	})

	test('POST /fluxsocial/shop/purchase 400s on insufficient funds', async () => {
		const { token } = await linkAccount('999')
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'plus' }, { Authorization: `Bearer ${token}` })
		)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ success: false, error: 'insufficient_funds' })
	})

	test('POST /fluxsocial/shop/purchase 400s on an unknown item', async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'nope' }, { Authorization: `Bearer ${token}` })
		)
		expect(res.status).toBe(400)
	})

	test('POST /fluxsocial/shop/purchase 401s without a credential', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'plus' })
		)
		expect(res.status).toBe(401)
	})

	test('POST /fluxsocial/shop/purchase works with the game JWT too', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/shop/purchase`,
			postJson({ item: 'roomBoost3' }, await bearer())
		)
		expect(res.status).toBe(200)
		expect((await res.json()) as { item: string }).toEqual(
			expect.objectContaining({ item: 'roomBoost3' })
		)
	})
})
