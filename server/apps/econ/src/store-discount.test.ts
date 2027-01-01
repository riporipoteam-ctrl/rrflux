import { describe, expect, it } from 'vitest'

import { applyPricePolicy, customItemSalePrice } from './pricing'
import {
	discountCoversItem,
	isStoreDiscountActive,
	itemInCategory,
	parseStoreDiscountInput,
	storeDiscountFingerprint,
} from './store-discount'

import type { StoreDiscount } from './store-discount'

// A Wednesday (not weekend) so the weekend sale never interferes.
const WED = Date.UTC(2026, 11, 30, 12, 0, 0)
// A Saturday for the weekend-sale interaction.
const SAT = Date.UTC(2027, 0, 2, 12, 0, 0)

function discount(partial: Partial<StoreDiscount>): StoreDiscount {
	return {
		percent: 50,
		scope: 'all',
		category: null,
		itemIds: [],
		startsAt: null,
		endsAt: null,
		updatedAt: '2026-12-30T00:00:00.000Z',
		updatedBy: 'Ripo6000',
		...partial,
	}
}

function item(id: number, price: number, drop: Record<string, unknown> = {}) {
	return {
		PurchasableItemId: id,
		Prices: [{ CurrencyType: 2, Price: price }],
		SubscriberPrices: [{ CurrencyType: 2, Price: price }],
		GiftDrop: { FriendlyName: `Item ${id}`, Rarity: 30, ...drop },
	}
}

const tokenPrice = (it: ReturnType<typeof item>) =>
	(it.Prices as Array<{ Price: number; StorefrontSaleData?: { SalePercent: number } }>)[0]

describe('parseStoreDiscountInput', () => {
	it('accepts all/category/items and dedupes ids', () => {
		expect(parseStoreDiscountInput({ percent: 25, scope: 'all' }).ok).toBe(true)
		expect(
			parseStoreDiscountInput({ percent: 90, scope: 'category', category: 'rarity-50' }).ok
		).toBe(true)
		const items = parseStoreDiscountInput({ percent: 10, scope: 'items', itemIds: [5, 5, 9] })
		expect(items.ok && items.value.itemIds).toEqual([5, 9])
		expect(parseStoreDiscountInput({ percent: 0 }).ok).toBe(true)
	})

	it('rejects out-of-range percent, bad scope/category/ids and inverted windows', () => {
		for (const body of [
			{ percent: 91 },
			{ percent: -1 },
			{ percent: 12.5 },
			{ percent: '50' },
			{ percent: 50, scope: 'everything' },
			{ percent: 50, scope: 'category', category: 'hats' },
			{ percent: 50, scope: 'category' },
			{ percent: 50, scope: 'items', itemIds: [] },
			{ percent: 50, scope: 'items', itemIds: [0] },
			{ percent: 50, scope: 'items', itemIds: ['5'] },
			{ percent: 50, startsAt: 'not-a-date' },
			{ percent: 50, startsAt: '2027-01-02T00:00:00Z', endsAt: '2027-01-01T00:00:00Z' },
			null,
			[],
		]) {
			expect(parseStoreDiscountInput(body).ok).toBe(false)
		}
	})
})

describe('scope matching', () => {
	it('matches categories from the gift drop', () => {
		expect(itemInCategory(item(1, 100, { AvatarItemDesc: 'guid,,,' }), 'avatar')).toBe(true)
		expect(itemInCategory(item(1, 100, { CustomAvatarItemId: 'guid' }), 'avatar')).toBe(true)
		expect(itemInCategory(item(1, 100, { ConsumableItemDesc: 'desc' }), 'consumable')).toBe(true)
		expect(itemInCategory(item(1, 100, { EquipmentPrefabName: 'Sword' }), 'equipment')).toBe(true)
		expect(itemInCategory(item(1, 100, { Rarity: 50 }), 'rarity-50')).toBe(true)
		expect(itemInCategory(item(1, 100, { Rarity: 50 }), 'rarity-30')).toBe(false)
		expect(itemInCategory(item(1, 100), 'avatar')).toBe(false)
	})

	it('covers all / category / specific ids only', () => {
		expect(discountCoversItem(discount({ scope: 'all' }), item(7, 100))).toBe(true)
		expect(discountCoversItem(discount({ scope: 'items', itemIds: [7] }), item(8, 100))).toBe(false)
	})
})

describe('active window', () => {
	it('is inactive at 0%, before start and after end', () => {
		expect(isStoreDiscountActive(discount({ percent: 0 }), WED)).toBe(false)
		expect(isStoreDiscountActive(null, WED)).toBe(false)
		expect(
			isStoreDiscountActive(discount({ startsAt: new Date(WED + 1000).toISOString() }), WED)
		).toBe(false)
		expect(
			isStoreDiscountActive(discount({ endsAt: new Date(WED - 1000).toISOString() }), WED)
		).toBe(false)
		expect(isStoreDiscountActive(discount({}), WED)).toBe(true)
	})

	it('fingerprint is stable with no discount and changes on set', () => {
		expect(storeDiscountFingerprint(null, WED)).toBe('nodiscount')
		expect(storeDiscountFingerprint(discount({ percent: 0 }), WED)).toBe('nodiscount')
		expect(storeDiscountFingerprint(discount({}), WED)).not.toBe(
			storeDiscountFingerprint(discount({ percent: 25 }), WED)
		)
	})
})

describe('applyPricePolicy with operator discount', () => {
	it('serves pre-sale price with sale stamp so discount is visible', () => {
		// Captured 1000 → cut to 400 → 50% admin discount → 200.
		const [out] = applyPricePolicy([item(11, 1000)], WED, discount({ percent: 50 }))
		expect(tokenPrice(out).Price).toBe(400)
		expect(tokenPrice(out).StorefrontSaleData).toMatchObject({ SalePercent: 50 })
		const sub = (out.SubscriberPrices as Array<{ Price: number }>)[0]
		expect(sub.Price).toBe(400)
	})

	it('only discounts covered items; others keep the plain cut price', () => {
		const out = applyPricePolicy(
			[item(11, 1000), item(12, 1000)],
			WED,
			discount({ scope: 'items', itemIds: [11] })
		)
		expect(tokenPrice(out[0]).Price).toBe(400)
		expect(tokenPrice(out[1]).Price).toBe(400)
		expect(tokenPrice(out[1]).StorefrontSaleData).toBeNull()
	})

	it('does not stack with the weekend sale — the larger percent wins', () => {
		// Item 12 is a weekend-sale id (12 % 3 === 0): weekend alone = 25% off 400 = 300.
		const [weekendOnly] = applyPricePolicy([item(12, 1000)], SAT, null)
		expect(tokenPrice(weekendOnly).Price).toBe(400)
		expect(tokenPrice(weekendOnly).StorefrontSaleData).toMatchObject({ SalePercent: 25 })
		// Admin 50% replaces it (200), never 400 * 0.75 * 0.5 = 150.
		const [admin] = applyPricePolicy([item(12, 1000)], SAT, discount({ percent: 50 }))
		expect(tokenPrice(admin).Price).toBe(400)
		expect(tokenPrice(admin).StorefrontSaleData).toMatchObject({ SalePercent: 50 })
		// Admin 10% loses to the weekend 25% on a sale item.
		const [smaller] = applyPricePolicy([item(12, 1000)], SAT, discount({ percent: 10 }))
		expect(tokenPrice(smaller).Price).toBe(400)
		expect(tokenPrice(smaller).StorefrontSaleData).toMatchObject({ SalePercent: 25 })
	})

	it('leaves free prices alone, and expired discounts do nothing', () => {
		const free = { ...item(11, 0), Prices: [{ CurrencyType: 2, Price: 0 }] }
		const [freeOut] = applyPricePolicy([free], WED, discount({}))
		expect(tokenPrice(freeOut).Price).toBe(0)
		const [expired] = applyPricePolicy(
			[item(11, 1000)],
			WED,
			discount({ endsAt: new Date(WED - 1000).toISOString() })
		)
		expect(tokenPrice(expired).Price).toBe(400)
	})

	it('scope all discounts non-token prices too (pre-sale + stamp)', () => {
		// "30% off everything" left quest-ticket prices full — read as broken.
		const other = { ...item(11, 1000), Prices: [{ CurrencyType: 400, Price: 200 }] }
		const [out] = applyPricePolicy([other], WED, discount({ percent: 30 }))
		expect(tokenPrice(out).Price).toBe(200)
		expect(tokenPrice(out).StorefrontSaleData).toMatchObject({ SalePercent: 30 })
		// The weekend sale stays token-only, as it always was.
		const weekendItem = { ...item(12, 1000), Prices: [{ CurrencyType: 400, Price: 200 }] }
		const [weekendOut] = applyPricePolicy([weekendItem], SAT, null)
		expect(tokenPrice(weekendOut).Price).toBe(200)
		expect(tokenPrice(weekendOut).StorefrontSaleData ?? null).toBeNull()
	})
})

describe('customItemSalePrice', () => {
	it('discounts custom avatar items under scope all and category avatar', () => {
		// The hoodie/shoes rows: guid-keyed, never in a catalog file.
		expect(customItemSalePrice(1000, discount({ percent: 30 }), WED)).toMatchObject({
			price: 700,
			salePercent: 30,
		})
		expect(
			customItemSalePrice(
				1000,
				discount({ percent: 30, scope: 'category', category: 'avatar' }),
				WED
			).price
		).toBe(700)
	})

	it('does not discount under other scopes, expired, or no discount', () => {
		expect(
			customItemSalePrice(1000, discount({ scope: 'category', category: 'consumable' }), WED)
		).toMatchObject({ price: 1000, salePercent: 0 })
		expect(customItemSalePrice(1000, discount({ scope: 'items', itemIds: [11] }), WED).price).toBe(
			1000
		)
		expect(
			customItemSalePrice(1000, discount({ endsAt: new Date(WED - 1000).toISOString() }), WED).price
		).toBe(1000)
		expect(customItemSalePrice(1000, null, WED)).toMatchObject({ price: 1000, salePercent: 0 })
		expect(customItemSalePrice(0, discount({ percent: 30 }), WED).price).toBe(0)
	})
})
