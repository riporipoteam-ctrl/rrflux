import { adminSecretsStore, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { beforeAll, describe, expect, test } from 'vitest'

import { PROGRESSION_SCHEMA_DDL, RECEIVED_GIFT_SCHEMA_DDL } from '@repo/domain'

import {
	createCustomAvatarItem,
	SCHEMA_DDL as CUSTOM_AVATAR_ITEM_SCHEMA_DDL,
} from '../../../../api/src/custom-avatar-items-db'
import { SCHEMA_DDL as ACCOUNT_SCHEMA_DDL } from '../../avatar-db'
import { BALANCE_SCHEMA_DDL } from '../../balance-db'
import { CATALOG_SCHEMA_DDL } from '../../catalog-db'
import { CONSUMABLE_SCHEMA_DDL } from '../../consumables-db'
import { payCreatorSupportShare } from '../../creator-support'
import { EQUIPMENT_SCHEMA_DDL } from '../../equipment-db'
import { INVENTORY_CUSTOM_SCHEMA_DDL } from '../../inventory-custom-db'
import { INVENTORY_SCHEMA_DDL } from '../../inventory-db'
import { clearStoreDiscount, setStoreDiscount } from '../../store-discount'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'
const SUPPORTER = 930001
const CREATOR = 930002
const UNVERIFIED = 930003
const SELLER = 930004

const TEST_SECRET = 'test-signing-key'

function b64url(input: string): string {
	return btoa(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function bearer(sub: number): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
		JSON.stringify({ sub: String(sub), exp: now + 3600 })
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '')
	return { Authorization: `Bearer ${signingInput}.${sigB64}` }
}

async function seedAccount(accountId: number, username: string, isVerified = false) {
	await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
		.bind(JSON.stringify({ accountId, username, displayName: username, isVerified }))
		.run()
}

async function setBalance(accountId: number, amount: number) {
	await env.DB.prepare(
		`INSERT INTO balance (account_id, currency_type, amount) VALUES (?1, 2, ?2)
		 ON CONFLICT (account_id, currency_type) DO UPDATE SET amount = ?2`
	)
		.bind(accountId, amount)
		.run()
}

async function balanceOf(accountId: number): Promise<number> {
	const row = await env.DB.prepare(
		'SELECT amount FROM balance WHERE account_id = ?1 AND currency_type = 2'
	)
		.bind(accountId)
		.first<{ amount: number }>()
	return row?.amount ?? 0
}

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create(TEST_SECRET)
	for (const ddl of [
		ACCOUNT_SCHEMA_DDL,
		BALANCE_SCHEMA_DDL,
		INVENTORY_SCHEMA_DDL,
		CONSUMABLE_SCHEMA_DDL,
		EQUIPMENT_SCHEMA_DDL,
		RECEIVED_GIFT_SCHEMA_DDL,
		PROGRESSION_SCHEMA_DDL,
		CUSTOM_AVATAR_ITEM_SCHEMA_DDL,
		INVENTORY_CUSTOM_SCHEMA_DDL,
		CATALOG_SCHEMA_DDL,
	]) {
		for (const stmt of ddl) await env.DB.prepare(stmt).run()
	}
	await seedAccount(SUPPORTER, 'SupporterOne')
	await seedAccount(CREATOR, 'VerifiedCreator', true)
	await seedAccount(UNVERIFIED, 'PlainPlayer')
	await seedAccount(SELLER, 'ItemSeller')
	await setBalance(SUPPORTER, 100_000)
	await setBalance(CREATOR, 1000)
	await setBalance(SELLER, 1000)
})

describe('support a verified creator', () => {
	test('support / myinfluencer / resolve / remove, verified-only, no self-support', async () => {
		const auth = await bearer(SUPPORTER)

		// Nobody supported yet.
		const mine0 = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/myinfluencer`,
			{ headers: auth }
		)
		expect(await mine0.text()).toBe('0')

		// Unverified and self support are refused; nothing is recorded.
		const unverified = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/support`,
			{
				method: 'POST',
				headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ influencerAccountId: String(UNVERIFIED) }),
			}
		)
		expect(unverified.status).toBe(404)
		const self = await exports.default.fetch(`${ORIGIN}/api/influencerpartnerprogram/support`, {
			method: 'POST',
			headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ influencerAccountId: String(SUPPORTER) }),
		})
		// The supporter is not verified, so this is the unverified refusal;
		// a verified creator supporting themself gets the 400 below.
		expect([400, 404]).toContain(self.status)
		const creatorAuth = await bearer(CREATOR)
		const creatorSelf = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/support`,
			{
				method: 'POST',
				headers: { ...creatorAuth, 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ influencerAccountId: String(CREATOR) }),
			}
		)
		expect(creatorSelf.status).toBe(400)

		// The client's form post.
		const supported = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/support`,
			{
				method: 'POST',
				headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ influencerAccountId: String(CREATOR) }),
			}
		)
		expect(supported.status).toBe(200)
		const body = (await supported.json()) as { SupportedInfluencerId: number; ExpiresAt: string }
		expect(body.SupportedInfluencerId).toBe(CREATOR)
		const days = (Date.parse(body.ExpiresAt) - Date.now()) / 86_400_000
		expect(days).toBeGreaterThan(44.9)
		expect(days).toBeLessThanOrEqual(45)

		// myinfluencer is the supported creator's id; resolve by id and username.
		const mine = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/myinfluencer`,
			{ headers: auth }
		)
		expect(await mine.text()).toBe(String(CREATOR))
		const byId = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/influencer?accountId=${CREATOR}`,
			{ headers: auth }
		)
		expect(await byId.text()).toBe(String(CREATOR))
		const byName = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/influencer?username=verifiedcreator`,
			{ headers: auth }
		)
		expect(await byName.text()).toBe(String(CREATOR))
		const plain = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/influencer?accountId=${UNVERIFIED}`,
			{ headers: auth }
		)
		expect(await plain.text()).toBe('0')
	})

	test('buyItem pays the creator 7.5% once, with a payout audit row', async () => {
		const auth = await bearer(SUPPORTER)
		// Price the item the way the client does, so weekend/discount state
		// cannot make this test lie about the charged price.
		const infos = await exports.default.fetch(`${ORIGIN}/api/items/purchaseInfos`, {
			method: 'POST',
			headers: { ...auth, 'content-type': 'application/json' },
			body: JSON.stringify({ Ids: [{ itemType: 0, itemId: '3005' }] }),
		})
		expect(infos.status).toBe(200)
		const [info] = (await infos.json()) as Array<{
			Prices: Array<{ CurrencyType: number; Price: number }>
		}>
		const price = info.Prices.find((p) => p.CurrencyType === 2)?.Price
		expect(price).toBeGreaterThan(0)

		const creatorBefore = await balanceOf(CREATOR)
		const buy = await exports.default.fetch(`${ORIGIN}/api/storefronts/v2/buyItem`, {
			method: 'POST',
			headers: { ...auth, 'content-type': 'application/json' },
			body: JSON.stringify({
				StorefrontType: 3,
				PurchasableItemId: 3005,
				CurrencyType: 2,
				RequestedPrice: price,
			}),
		})
		expect(buy.status).toBe(200)
		const share = Math.floor((price! * 750) / 10_000)
		expect(await balanceOf(CREATOR)).toBe(creatorBefore + share)

		const payout = await env.DB.prepare(
			`SELECT gross_tokens, share_tokens, source FROM creator_support_payouts
			 WHERE supporter_account_id = ?1 AND creator_account_id = ?2
			 ORDER BY id DESC LIMIT 1`
		)
			.bind(SUPPORTER, CREATOR)
			.first<{ gross_tokens: number; share_tokens: number; source: string }>()
		expect(payout).toMatchObject({ gross_tokens: price, share_tokens: share, source: 'buyItem' })
	})

	test('payout replay with the same purchase key never pays twice', async () => {
		const before = await balanceOf(CREATOR)
		const input = {
			purchaseKey: 'test-replay-key',
			supporterAccountId: SUPPORTER,
			creatorAccountId: CREATOR,
			currencyType: 2,
			grossTokens: 1000,
			source: 'test',
			startingTokens: 1000,
		}
		const first = await payCreatorSupportShare(env.DB, input)
		expect(first).toMatchObject({ applied: true, shareTokens: 75 })
		const second = await payCreatorSupportShare(env.DB, input)
		expect(second).toMatchObject({ applied: false, shareTokens: 75 })
		expect(await balanceOf(CREATOR)).toBe(before + 75)
	})

	test('operator discount covers custom items in purchaseInfos and bulkpurchase, share on paid price', async () => {
		const item = await createCustomAvatarItem(env.DB, {
			customAvatarItemId: crypto.randomUUID(),
			creatorAccountId: SELLER,
			name: 'Discount Hoodie',
			description: '',
			price: 1000,
			baseAvatarItemId: 1,
			baseAvatarItemColor: '#000',
			designFilename: 'design_cs.bin',
			thumbnailImageFilename: 'thumb_cs.png',
			accessibility: 1,
		})
		await setStoreDiscount(
			env.DB,
			{ percent: 30, scope: 'all', category: null, itemIds: [], startsAt: null, endsAt: null },
			'test'
		)
		try {
			const auth = await bearer(SUPPORTER)
			const infos = await exports.default.fetch(`${ORIGIN}/api/items/purchaseInfos`, {
				method: 'POST',
				headers: { ...auth, 'content-type': 'application/json' },
				body: JSON.stringify({ Ids: [{ itemType: 3, itemId: item.CustomAvatarItemId }] }),
			})
			const [info] = (await infos.json()) as Array<{
				Prices: Array<{
					Price: number
					StorefrontSaleData: { SalePercent: number } | null
				}>
			}>
			expect(info.Prices[0].Price).toBe(1000)
			expect(info.Prices[0].StorefrontSaleData?.SalePercent).toBe(30)

			const sellerBefore = await balanceOf(SELLER)
			const creatorBefore = await balanceOf(CREATOR)
			const supporterBefore = await balanceOf(SUPPORTER)
			const buy = await exports.default.fetch(`${ORIGIN}/api/items/bulkpurchase`, {
				method: 'POST',
				headers: { ...auth, 'content-type': 'application/json' },
				body: JSON.stringify({
					StorefrontType: 3,
					CurrencyType: 2,
					PurchaseItemRequests: [
						{
							ItemPurchaseMethodId: { Type: 1, NumberId: null, Guid: item.CustomAvatarItemId },
							RequestedPrice: 700,
							DuplicateItemCount: 1,
						},
					],
				}),
			})
			expect(buy.status).toBe(200)
			const bag = (await buy.json()) as { Success: boolean }
			expect(bag.Success).toBe(true)
			expect(await balanceOf(SUPPORTER)).toBe(supporterBefore - 700)
			// Seller paid the discounted price actually charged — no mint.
			expect(await balanceOf(SELLER)).toBe(sellerBefore + 700)
			// Supported creator: floor(700 * 7.5%) = 52.
			expect(await balanceOf(CREATOR)).toBe(creatorBefore + 52)
		} finally {
			await clearStoreDiscount(env.DB, 'test')
		}
	})

	test('expired support reads 0 and remove is idempotent', async () => {
		const auth = await bearer(SUPPORTER)
		await env.DB.prepare(
			`UPDATE creator_support SET expires_at = ?2 WHERE supporter_account_id = ?1`
		)
			.bind(SUPPORTER, new Date(Date.now() - 1000).toISOString())
			.run()
		const mine = await exports.default.fetch(
			`${ORIGIN}/api/influencerpartnerprogram/myinfluencer`,
			{ headers: auth }
		)
		expect(await mine.text()).toBe('0')

		for (let i = 0; i < 2; i++) {
			const removed = await exports.default.fetch(`${ORIGIN}/api/influencerpartnerprogram/remove`, {
				method: 'POST',
				headers: auth,
			})
			expect(removed.status).toBe(200)
		}
		const audit = await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM creator_support_audit WHERE supporter_account_id = ?1`
		)
			.bind(SUPPORTER)
			.first<{ n: number }>()
		expect(audit?.n).toBeGreaterThanOrEqual(3)
	})
})
