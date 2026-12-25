import { describe, expect, it } from 'vitest'

import catalog from '../static/storefronts/sf3-2026.json'
import { webStorefront } from './web-storefront'

describe('website storefront', () => {
	it('bounds cards and retains identifiers, pricing and equip descriptors exactly', () => {
		const before = JSON.stringify(catalog)
		const page = webStorefront(catalog)
		expect(page.StoreItems).toHaveLength(48)
		expect(page.TotalResults).toBe(catalog.StoreItems.length)
		expect(JSON.stringify(page).length).toBeLessThan(before.length * 0.5)
		const second = webStorefront(catalog, '48', '99999')
		expect(second.StoreItems).toHaveLength(100)
		for (const [index, item] of second.StoreItems.entries()) {
			const original = catalog.StoreItems[index + 48]
			expect(item.PurchasableItemId).toEqual(original.PurchasableItemId)
			expect(item.Prices).toEqual(original.Prices)
			expect(item.GiftDrop.AvatarItemDesc).toEqual(original.GiftDrop.AvatarItemDesc)
			expect(item.GiftDrop.AvatarItemInfo).toEqual(original.GiftDrop.AvatarItemInfo)
		}
		expect(webStorefront(catalog, '999999').StoreItems).toEqual([])
		expect(webStorefront(catalog, '-1', '-1').StoreItems).toEqual(page.StoreItems)
		expect(JSON.stringify(catalog)).toBe(before)
	})
})
