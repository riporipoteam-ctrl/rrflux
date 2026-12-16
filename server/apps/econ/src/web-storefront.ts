/** Opt-in website contract; the game's catalog and purchase DTOs are unchanged. */
export const WEB_ITEM_FIELDS = [
	'PurchasableItemId',
	'Type',
	'Prices',
	'SubscriberPrices',
	'IsFeatured',
	'NewUntil',
	'AvailableAt',
	'AvailableUntil',
	'CanBeGifted',
	'OnlyAvailableThroughCv2',
] as const
export const WEB_DROP_FIELDS = [
	'GiftDropId',
	'FriendlyName',
	'Tooltip',
	'ThumbnailImageName',
	'Rarity',
	'SubscribersOnly',
	'ItemCount',
	'AvatarItemDesc',
	'CustomAvatarItemId',
	'AvatarItemInfo',
	'ConsumableItemDesc',
	'EquipmentPrefabName',
	'EquipmentModificationGuid',
] as const
const pick = <K extends string>(
	value: Record<string, unknown>,
	fields: readonly K[]
): Partial<Record<K, unknown>> =>
	Object.fromEntries(
		fields.filter((key) => key in value).map((key) => [key, value[key]])
	) as Partial<Record<K, unknown>>

export function webStorefront(
	catalog: Record<string, unknown>,
	skipValue?: string,
	takeValue?: string
) {
	const items = Array.isArray(catalog.StoreItems) ? catalog.StoreItems : []
	const skip = Math.max(0, Number.parseInt(skipValue ?? '0', 10) || 0)
	const requested = Number.parseInt(takeValue ?? '', 10)
	const take = Number.isNaN(requested) || requested <= 0 ? 48 : Math.min(requested, 100)
	return {
		...pick(catalog, [
			'StorefrontType',
			'StorefrontName',
			'NextUpdate',
			'NewUntil',
			'SubscriberDiscountPercent',
		]),
		TotalResults: items.length,
		Skip: skip,
		Take: take,
		StoreItems: items.slice(skip, skip + take).map((item) => ({
			...pick(item, WEB_ITEM_FIELDS),
			GiftDrop: pick(item.GiftDrop ?? {}, WEB_DROP_FIELDS),
		})),
	}
}
