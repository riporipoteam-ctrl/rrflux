/**
 * Flux Rec price policy (Dec 13, 2026): captured Rec Room prices were far too
 * high for this economy ("Elon Musk can't afford these"), so every served
 * catalog gets a uniform 60% cut on token prices, applied server-side at the
 * catalog choke points (loadStorefront / loadCachedStorefrontResponse) so
 * browsing, purchasableitems and the buyItem RequestedPrice check all agree.
 * The static captures stay untouched — they are the historical record.
 *
 * Weekend sale: on Saturday/Sunday (UTC) a deterministic third of items
 * (PurchasableItemId % 3 === 0) get a further 25% off, stamped into
 * StorefrontSaleData so the client draws the sale pip. Deterministic per item
 * id, so every player sees the same sale and it needs no storage.
 */

interface PriceEntry {
	CurrencyType?: unknown
	Price?: unknown
	StorefrontSaleData?: unknown
	[key: string]: unknown
}

interface PricedItem {
	PurchasableItemId: number
	Prices: unknown
	SubscriberPrices?: unknown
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

function mapPrices(
	prices: unknown,
	sale: boolean,
	nowMs: number
): unknown {
	if (!Array.isArray(prices)) return prices
	return prices.map((entry) => {
		const p = entry as PriceEntry | null
		if (!p || p.CurrencyType !== TOKEN_CURRENCY || typeof p.Price !== 'number') return entry
		let price = cutPrice(p.Price)
		if (sale && price > 0) {
			price = Math.max(10, Math.round((price * (100 - WEEKEND_SALE_PERCENT)) / 100 / 10) * 10)
			const { start, end } = weekendWindow(nowMs)
			return {
				...p,
				Price: price,
				StorefrontSaleData: {
					SalePercent: WEEKEND_SALE_PERCENT,
					SaleStartDate: start,
					SaleEndDate: end,
				},
			}
		}
		return price === p.Price ? entry : { ...p, Price: price }
	})
}

/**
 * Apply the price cut (+ weekend sale) to a catalog's items. Returns new item
 * objects only where a price changed; input items are never mutated (the
 * rotation pools and cached catalogs are shared).
 */
export function applyPricePolicy<T extends PricedItem>(items: T[], nowMs: number = Date.now()): T[] {
	const weekend = isWeekendUtc(nowMs)
	return items.map((item) => {
		const sale = weekend && isWeekendSaleItem(item.PurchasableItemId)
		const prices = mapPrices(item.Prices, sale, nowMs)
		const subscriberPrices =
			item.SubscriberPrices === undefined
				? undefined
				: mapPrices(item.SubscriberPrices, sale, nowMs)
		if (prices === item.Prices && subscriberPrices === item.SubscriberPrices) return item
		return {
			...item,
			Prices: prices,
			...(subscriberPrices === undefined ? {} : { SubscriberPrices: subscriberPrices }),
		}
	})
}
