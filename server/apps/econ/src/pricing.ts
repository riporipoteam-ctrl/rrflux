/**
 * Flux Rec price policy (Dec 13, 2026): captured Rec Room prices were far too
 * high for this economy ("Elon Musk can't afford these"), so every served
 * catalog gets a uniform 60% cut on token prices, applied server-side at the
 * catalog choke points (loadStorefront / loadCachedStorefrontResponse) so
 * browsing, purchasableitems and the buyItem RequestedPrice check all agree.
 * The static captures stay untouched — they are the historical record.
 *
 * Weekend sale: on Saturday/Sunday (UTC) a deterministic third of items
 * (PurchasableItemId % 3 === 0) get a further 25% off. Deterministic per item
 * id, so every player sees the same sale and it needs no storage.
 *
 * Sale encoding is authentic: Price is PRE-sale (after the 60% cut, before
 * operator/weekend percent) and StorefrontSaleData carries the percent, so
 * the client draws the sale pip/banner and computes the final price itself.
 * Dec 31 nulled the stamp on an already-reduced Price to stop double
 * discounting; that hid every discount. priceCheck/custom resolution accept
 * the client's computed final (see saleFinalPriceCandidates), never pre-sale.
 *
 * Operator discount: the Flux social admin can set a percent off all items,
 * one category, or specific item ids (see store-discount.ts). It applies on
 * top of the 60% cut and does NOT stack with the weekend sale — an item gets
 * whichever of the two is larger. "All" means all:
 * the operator percent also comes off non-token prices (quest tickets and
 * the like keep their captured base — no 60% cut — but a 30%-off-everything
 * sale that left them full price read as broken), and off custom avatar
 * items sold through purchaseInfos / bulkpurchase (see
 * {@link customItemSalePrice}), which never pass through a catalog file.
 */

import { discountCoversItem, isStoreDiscountActive } from './store-discount'

import type { StoreDiscount } from './store-discount'

interface PriceEntry {
	CurrencyType?: unknown
	Price?: unknown
	StorefrontSaleData?: unknown
	[key: string]: unknown
}

interface PricedItem {
	PurchasableItemId: number
	CanBeGifted?: unknown
	Prices: unknown
	SubscriberPrices?: unknown
	GiftDrop?: {
		AvatarItemDesc?: unknown
		CustomAvatarItemId?: unknown
		ConsumableItemDesc?: unknown
		EquipmentPrefabName?: unknown
		EquipmentModificationGuid?: unknown
		Rarity?: unknown
	} | null
}

/** RecCenterTokens. Other currencies (quest tickets etc.) keep captured prices. */
const TOKEN_CURRENCY = 2

/** Fraction of the captured price that remains after the cut (60% off). */
export const PRICE_CUT_FACTOR = 0.4

/** Extra weekend discount on sale items (25% off the already-cut price). */
export const WEEKEND_SALE_PERCENT = 25

export function isWeekendUtc(nowMs: number = Date.now()): boolean {
	const day = new Date(nowMs).getUTCDay()
	return day === 0 || day === 6
}

/** Deterministic sale subset: every third item by id. */
export function isWeekendSaleItem(purchasableItemId: number): boolean {
	return Number.isInteger(purchasableItemId) && purchasableItemId % 3 === 0
}

/** Cut one token price: 60% off, rounded to the nearest 10, floor 10. Free stays free. */
export function cutPrice(price: number): number {
	if (!Number.isFinite(price) || price <= 0) return price
	return Math.max(10, Math.round((price * PRICE_CUT_FACTOR) / 10) * 10)
}

function weekendWindow(nowMs: number): { start: string; end: string } {
	const d = new Date(nowMs)
	const start = new Date(
		Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (d.getUTCDay() === 0 ? 1 : 0))
	)
	const end = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000)
	return { start: start.toISOString(), end: end.toISOString() }
}

interface SaleTerms {
	percent: number
	start: string | null
	end: string | null
	/** Operator discount: every currency. Weekend sale: tokens only, as always. */
	allCurrencies: boolean
}

/** One price with `percent` off: nearest 10, floor 10. Free stays free. */
export function salePrice(price: number, percent: number): number {
	if (!Number.isFinite(price) || price <= 0 || percent <= 0) return price
	return Math.max(10, Math.round((price * (100 - percent)) / 100 / 10) * 10)
}

export function saleFinalPriceCandidates(preSale: number, percent: number): number[] {
	if (!Number.isFinite(preSale) || preSale <= 0 || percent <= 0) return [preSale]
	const raw = (preSale * (100 - percent)) / 100
	return [...new Set([salePrice(preSale, percent), Math.floor(raw), Math.round(raw), Math.ceil(raw)])]
		.filter((n) => n > 0 && n < preSale)
}

function mapPrices(prices: unknown, sale: SaleTerms | null): unknown {
	if (!Array.isArray(prices)) return prices
	return prices.map((entry) => {
		const p = entry as PriceEntry | null
		if (!p || typeof p.Price !== 'number' || typeof p.CurrencyType !== 'number') return entry
		const isToken = p.CurrencyType === TOKEN_CURRENCY
		const preSale = isToken ? cutPrice(p.Price) : p.Price
		if (sale && sale.percent > 0 && preSale > 0 && (isToken || sale.allCurrencies)) {
			return { ...p, Price: preSale, StorefrontSaleData: { SalePercent: sale.percent, SaleStartDate: sale.start, SaleEndDate: sale.end } }
		}
		return preSale === p.Price && !p.StorefrontSaleData ? entry : { ...p, Price: preSale, StorefrontSaleData: null }
	})
}

/**
 * The operator discount as it lands on a CUSTOM avatar item — sold by guid
 * through purchaseInfos / bulkpurchase, never through a catalog file, so
 * `applyPricePolicy` never sees it. That gap is why a 30%-off-everything
 * sale discounted the boxes but not the hoodie/shoes rows: those rows are
 * custom items. Scope `all` and category `avatar` cover them (a custom
 * avatar item IS an avatar item); scope `items` names PurchasableItemIds,
 * which a guid-keyed item does not have, so it cannot cover one. No 60%
 * cut — a creator's price is not a captured Rec Room price — and no weekend
 * sale, which is keyed on PurchasableItemId.
 */
export function customItemSalePrice(
	price: number,
	discount: StoreDiscount | null | undefined,
	nowMs: number = Date.now()
): {
	price: number
	salePercent: number
	saleStartDate: string | null
	saleEndDate: string | null
} {
	const live = isStoreDiscountActive(discount, nowMs) ? discount : null
	const covers =
		live !== null &&
		(live.scope === 'all' || (live.scope === 'category' && live.category === 'avatar'))
	if (!covers || price <= 0) {
		return { price, salePercent: 0, saleStartDate: null, saleEndDate: null }
	}
	return {
		price: salePrice(price, live.percent),
		salePercent: live.percent,
		saleStartDate: live.startsAt,
		saleEndDate: live.endsAt,
	}
}

/**
 * Apply the price cut (+ weekend sale / operator discount) to a catalog's
 * items. Returns new item objects only where a price changed; input items
 * are never mutated (the rotation pools and cached catalogs are shared).
 * `discount` is the stored operator config (or null); window/scope checks
 * happen here so every caller agrees on what is live.
 *
 * Every item is also stamped `CanBeGifted: true` here (Dec 31, 2026): all
 * clothing/items are giftable in Flux Rec, but the captures only carry the
 * flag on the main store (sf3) — every room/quest/Rec Center catalog omits
 * it, and the client reads a missing flag as "cannot be gifted", hiding the
 * gift button for those items. This is the one choke point every catalog
 * (browse, purchasableitems, purchaseInfos, buy) passes through, so the
 * flag the client browses is the flag the purchase paths honour.
 */
export function applyPricePolicy<T extends PricedItem>(
	items: T[],
	nowMs: number = Date.now(),
	discount?: StoreDiscount | null
): T[] {
	const weekend = isWeekendUtc(nowMs)
	const live = isStoreDiscountActive(discount, nowMs) ? discount : null
	return items.map((item) => {
		const weekendSale = weekend && isWeekendSaleItem(item.PurchasableItemId)
		const adminPercent = live && discountCoversItem(live, item) ? live.percent : 0
		let sale: SaleTerms | null = null
		if (adminPercent > 0 && adminPercent >= (weekendSale ? WEEKEND_SALE_PERCENT : 0)) {
			sale = {
				percent: adminPercent,
				start: live?.startsAt ?? null,
				end: live?.endsAt ?? null,
				allCurrencies: true,
			}
		} else if (weekendSale) {
			const { start, end } = weekendWindow(nowMs)
			sale = { percent: WEEKEND_SALE_PERCENT, start, end, allCurrencies: false }
		}
		const prices = mapPrices(item.Prices, sale)
		const subscriberPrices =
			item.SubscriberPrices === undefined ? undefined : mapPrices(item.SubscriberPrices, sale)
		if (
			prices === item.Prices &&
			subscriberPrices === item.SubscriberPrices &&
			item.CanBeGifted === true
		)
			return item
		return {
			...item,
			CanBeGifted: true,
			Prices: prices,
			...(subscriberPrices === undefined ? {} : { SubscriberPrices: subscriberPrices }),
		}
	})
}
