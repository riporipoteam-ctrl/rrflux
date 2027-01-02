import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'
import { z } from 'zod'

import {
	addXp,
	applyLevelUps,
	canManageRoomById,
	consumeGift,
	createGift,
	getAccount,
	getAccountByUsername,
	getGift,
	getOutfits,
	getPendingGifts,
	getPlayerIdsInRoom,
	getRoomById,
	getVerifiedAccountIds,
	grantInvention,
	levelsReached,
	ownsInvention,
	randomizedLevelReward,
	setOutfit,
} from '@repo/domain'
import {
	intVar,
	logger,
	withCleanSpec,
	withNotFound,
	withOnError,
	withPublicEdgeCache,
} from '@repo/hono-helpers'
import { validateAndGetAccountId, validateAndGetPlus, validateServiceScope, cachedSecret } from '@repo/jwt'

import {
	getCustomAvatarItems,
	isQuestAssetTarget,
	toQuestCustomAvatarItem,
	toUgcPurchasable,
	UGC_ITEM_TYPE_CUSTOM_AVATAR_ITEM,
} from '../../api/src/custom-avatar-items-db'
import { getInventionById, toInventionV9, toSaveResult } from '../../api/src/inventions-db'
// The profanity filter behind `api`'s `POST /api/sanitize/v1`, imported rather than copied
// so a gift note is masked by the very same word list every other player-typed string is.
import { censorSwears } from '../../api/src/sanitize'
// The notification-type ids the hub carries, and the payload shapes recovered from the
// client's own decoder (both owned by the `notify` worker). Imported rather than copied so
// the frames this worker builds are typed by the shapes the client actually parses — a
// wrong or renamed key (see the `Platform`/`BalanceType` trap) fails the build here.
import { BalanceAddType } from '../../notify/src/notification-payloads'
import { NotificationType } from '../../notify/src/notification-types'
import consumableDefinitions from '../static/consumables.json'
import store2025ThumbnailMap from '../static/db/2025-store-thumbnail-map.json'
import legacyDescToCai from '../static/db/2026-legacy-desc-to-cai.json'
import unrenderable2026AvatarIds from '../static/db/2026-unrenderable-cai-ids.json'
import avatarItemCatalog from '../static/db/avatar-items.json'
import defaultAvatarItems from '../static/default-avatar-items.json'
import defaultAvatar from '../static/default-avatar.json'
import defaultBaseAvatarItems from '../static/default-base-avatar-items.json'

// Bundled catalogs are deploy-time constants: serialize once per isolate
// instead of c.json() re-stringifying thousands of items on every Store /
// Backpack open, and let the edge cache them (they only change on deploy).
const DEFAULT_AVATAR_ITEMS_JSON = JSON.stringify(defaultAvatarItems)
const DEFAULT_BASE_AVATAR_ITEMS_JSON = JSON.stringify(defaultBaseAvatarItems)
const STATIC_CATALOG_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'
const DEFAULT_AVATAR_ITEMS_V4 = (defaultAvatarItems as unknown as Array<Record<string, unknown>>).map(
	toAvatarItemV4
)
const staticCatalogResponse = (body: string) =>
	new Response(body, {
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': STATIC_CATALOG_CACHE },
	})
import myProgress from '../static/my-progress.json'
import questRewards from '../static/quest-rewards.json'
import { storefrontBytes } from './storefront-bytes'
import { webStorefront } from './web-storefront'
import { getAvatar, setAvatar } from './avatar-db'
import {
	ALL_PLATFORMS,
	creditCurrency,
	CurrencyType,
	DEFAULT_STARTING_TOKENS,
	ensureStartingBalances,
	getBalance,
	grantTokenPack,
	isSpendable,
	spendCurrency,
} from './balance-db'
import { getCatalogItem, getDevCatalogItems, toCatalogAvatarItem } from './catalog-db'
import {
	CATALOG_ID_BASE,
	CatalogKind,
	catalogWearableStoreItems,
	isSellableRarity,
	priceForRarity,
	subscriberPriceFor,
} from './catalog-load'
import {
	claimChallengeGift,
	claimChallengeTokens,
	getChallengeStatuses,
	recordChallengeProgress,
} from './challenge-db'
import { buildRotation, rotationMapId, withWeeklyGift } from './challenge-rotation'
import {
	consumeConsumable,
	consumeRoomBoost,
	ROOM_BOOST_DESC,
	ROOM_BOOST_OWNER_REWARD_TOKENS,
	getConsumables,
	grantConsumable,
	grantConsumableStatement,
} from './consumables-db'
import {
	getActiveCreatorSupport,
	payCreatorSupportShare,
	removeCreatorSupport,
	setCreatorSupport,
} from './creator-support'
import {
	getEquipment,
	grantEquipment,
	grantEquipmentStatement,
	setEquipmentFavorited,
} from './equipment-db'
import {
	getOwnedCustomAvatarItems,
	grantCustomAvatarItem,
	ownedCustomAvatarItemIds,
} from './inventory-custom-db'
import { getInventory, grantItem, grantItemStatement, toAvatarItemV4 } from './inventory-db'
import {
	clearObjectiveGroup,
	completeObjectiveGroup,
	getObjectiveGroupStatuses,
	getObjectiveStatuses,
	recordObjectiveProgress,
} from './objective-db'
import {
	AUTHED,
	AvatarItemV4Dto,
	AvatarV2Dto,
	AwardRoomConsumableResultList,
	AwardRoomConsumablesRequest,
	AwardRoomCurrencyRequest,
	AwardRoomCurrencyResultList,
	BalanceEntry,
	BulkPurchaseRequest,
	BulkPurchaseResponse,
	BuyInventionRequest,
	BuyInventionResponse,
	BuyInventionV3Response,
	BuyItemRequest,
	BuyItemResponse,
	ChallengeProgressRequest,
	ChallengeProgressResponse,
	ChecklistCompleteResponse,
	ChecklistEntry,
	CompleteChecklistRequest,
	ConsumeConsumableRequest,
	ConsumeEnvelope,
	ConsumeGiftRequest,
	CreatePurchaseOfferRequest,
	CreateRoomCurrencyRequest,
	CustomAvatarItemsResponse,
	DevItemsGrantResponse,
	EquipmentUpdateRequest,
	ErrorResponse,
	form,
	GameRewardRequest,
	InfluencerIdsResponse,
	InfluencerTierResponse,
	FluxTokenCreditRequest,
	FluxTokenCreditResponse,
	ItemPurchaseInfoList,
	ItemPurchaseInfosRequest,
	json,
	JsonArray,
	jsonBody,
	JsonObject,
	LockedItemsBulkRequest,
	MakerAiFreeTrialEligibilityResponse,
	OpaqueJsonBody,
	OPTIONAL_AUTHED,
	PurchasableItemsRequest,
	ReferralProgressResponse,
	RoomConsumableDto,
	RoomConsumableEnvelope,
	RoomCurrencyDto,
	RoomCurrencyEnvelope,
	RoomCurrencyPurchaseOfferDto,
	RoomCurrencyPurchaseOfferEnvelope,
	RoomCurrencyPurchaseOffersDto,
	RoomEconConfig,
	RRPlusSignUpBonus,
	SaveOutfitRequest,
	SaveOutfitV4Response,
	SubscriptionResponse,
	UgcPurchasableBulkRequest,
	UgcPurchasableItemList,
	UNAUTHORIZED_RESPONSE,
	UpdateObjectiveRequest,
	UpdateObjectiveResponse,
	UpdateRoomCurrencyRequest,
	UpsertRoomConsumableRequest,
} from './openapi'
import {
	challengePayoutsLastHour,
	claimConsumableAward,
	claimObjectiveGroupReward,
	claimRewardSlot,
	completeRoomCurrencyTx,
	releaseRewardSlot,
	reserveRoomCurrencyTx,
} from './anticheat-db'
import { claimReward } from './reward-db'
import {
	awardRoomConsumable,
	getRoomConsumable,
	getRoomConsumables,
	upsertRoomConsumable,
} from './room-consumable-db'
import {
	awardRoomCurrency,
	createPurchaseOffer,
	createRoomCurrency,
	getPurchaseOffers,
	getRoomCurrencies,
	getRoomCurrency,
	updateRoomCurrency,
} from './room-currency-db'
import { buildRecCenterStorefront, repriceDeadCurrencyItems } from './storefront-rotation'
import { applyPricePolicy, customItemSalePrice, isWeekendUtc, saleFinalPriceCandidates, salePrice, } from './pricing'
import { getStoreDiscountCached, storeDiscountFingerprint } from './store-discount'
import {
	addToWishlist,
	getWishlist,
	isOnWishlistBulk,
	removeFromWishlist,
} from './wishlist-db'

import type { Context } from 'hono'
import type {
	GiftContent,
	GrantedGiftAvatarItem,
	GrantedGiftEquipment,
	Outfit,
	Progression,
	XpGrant,
} from '@repo/domain'
import type { CustomAvatarItem } from '../../api/src/custom-avatar-items-db'
import type { SavedInvention } from '../../api/src/inventions-db'
import type {
	BalanceResponsePayload,
	PurchaseBalanceModificationPayload,
	RoomCurrencyPayload,
} from '../../notify/src/notification-payloads'
import type { Avatar } from './avatar-db'
import type { CatalogRow } from './catalog-db'
import type {
	ChallengeGiftBlock,
	EquipmentGift,
	WeeklyChallengeRotation,
} from './challenge-rotation'
import type { ConsumeResult } from './consumables-db'
import type { App } from './context'
import type { Equipment } from './equipment-db'
import type { AvatarItem } from './inventory-db'
import type { RoomConsumable } from './room-consumable-db'
import type { RoomCurrency, RoomCurrencyPurchaseOffer } from './room-currency-db'
import type { StoreDiscount } from './store-discount'

const consumableDefinitionsByDesc = new Map(
	consumableDefinitions.map((definition) => [definition.ConsumableItemDesc, definition])
)

/**
 * Local renders of matching 2026 Unity consumable models. The upstream thumbnail
 * hashes for these items are unavailable and resolve to transparent pixels. Keep
 * this keyed by the captured item id so unrelated items retain their own thumbnails.
 */
const consumableModelPreviewById: Readonly<Record<number, string>> = {
	4: 'store/consumable-previews/potion-ego.png',
	5: 'store/consumable-previews/root-beer-ko-cola.png',
	8: 'store/consumable-previews/supreme-pizza.png',
	12: 'store/consumable-previews/cheese-pizza-tool.png',
	14: 'store/consumable-previews/pepperoni-pizza.png',
	29: 'store/consumable-previews/donut-glazed.png',
	30: 'store/consumable-previews/assorted-donuts-box.png',
	31: 'store/consumable-previews/donut-frosted.png',
	55: 'store/consumable-previews/hawaiian-pizza.png',
	57: 'store/consumable-previews/red-apples.png',
	62: 'store/consumable-previews/popcorn.png',
	64: 'store/consumable-previews/chocolate-cake.png',
	65: 'store/consumable-previews/red-velvet-cake.png',
	66: 'store/consumable-previews/celebration-cake.png',
	67: 'store/consumable-previews/87-flavor-cake.png',
	68: 'store/consumable-previews/candy-apple.png',
	69: 'store/consumable-previews/chocolate-variety-box.png',
	70: 'store/consumable-previews/latte.png',
	71: 'store/consumable-previews/sushi-salmon.png',
	73: 'store/consumable-previews/flaming-popcorn.png',
	74: 'store/consumable-previews/chocolate-popcorn.png',
	89: 'store/consumable-previews/dessert-pizza.png',
	91: 'store/consumable-previews/pumpkin-spice-latte.png',
	96: 'store/consumable-previews/cheese-cake.png',
	99: 'store/consumable-previews/monster-munchies-popcorn.png',
	107: 'store/consumable-previews/root-beer-ko-cola.png',
	117: 'store/consumable-previews/mochi.png',
	1522: 'store/consumable-previews/room-boost.png',
	1490: 'store/consumable-previews/turkey-legs.png',
	1495: 'store/consumable-previews/roomie-soundboard-potion.png',
	1516: 'store/consumable-previews/potion-goblin.png',
	1578: 'store/consumable-previews/fruit-cake.png',
	1616: 'store/consumable-previews/red-apples.png',
}

/**
 * Upstream thumbnail hashes that resolve to a transparent 1x1 in the img
 * worker — neither the blob store nor the canonical host has them (verified
 * live Dec 11, 2026: each returns HTTP 200 with the 67-byte transparent
 * placeholder). A tile carrying one renders blank forever, so treat the name
 * as missing and let the category fallback apply instead. Add a hash here
 * only after verifying it the same way; a valid native name must never land
 * in this set or distinct items collapse into the same generic icon.
 */
const DEAD_THUMBNAIL_NAMES: ReadonlySet<string> = new Set([
	'3se22q9g3ocaw8h7snlsf4bmr.png', // Alien Blaster
	'0z4mijl0bdixh6sm37tqmi1yz.png', // April 1st Surprise Box
	'0deu7c0qr0sy2rcmwrx1cro22.png', // Axolotl Plushie
	'axfp7pvwqbl4llq1v12jydv7n.png', // Backpack Skin (Recasso)
	'dld7oppq75kw0uipfhcu5ek98.png', // Assorted Chocolates (Chocolate Variety)
	'evdt42n8s2y5vjf5s10ky2esv.png', // 87 Flavor Cake native (the preview map wins for the cake itself)
])

function isDeadThumbnailName(name: unknown): boolean {
	return typeof name === 'string' && DEAD_THUMBNAIL_NAMES.has(name.trim().toLowerCase())
}

/** Model/configuration and local preview fields for a resolved consumable desc. */
function consumablePreviewFor(desc: unknown): Record<string, unknown> | undefined {
	if (typeof desc !== 'string' || desc === '') return undefined
	const definition = consumableDefinitionsByDesc.get(desc)
	if (!definition) return undefined
	return {
		ConsumableItemId: definition.ConsumableItemId,
		ConfigurationData: definition.ConfigurationData,
		ConfigurationVersion: definition.ConfigurationVersion,
		ConsumableToolName: definition.ConsumableToolName,
		IsRRO: definition.IsRRO,
		RoomieCategory: definition.RoomieCategory,
		ThumbnailImageName: consumableThumbnailFor(definition),
	}
}

/**
 * Keep the native item thumbnail on every route that returns a consumable.
 *
 * Captured definitions include per-item image names.  The category artwork is
 * deliberately a fallback only: replacing a valid image name here made every
 * food, potion, and tool look like the same Store tile.
 */
/**
 * Name-pattern previews for consumables without a per-id preview. The native
 * ThumbnailImageName hashes in consumables.json are dead upstream (sampled
 * live Dec 12, 2026: every one returns the 67-byte transparent placeholder),
 * so serving them renders blank backpack/store tiles. Map by what the item
 * IS to the closest real preview asset instead.
 */
const CONSUMABLE_PREVIEW_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/donut/, 'store/consumable-previews/assorted-donuts.png'],
	[/pizza/, 'store/consumable-previews/supreme-pizza.png'],
	[/cake/, 'store/consumable-previews/celebration-cake.png'],
	[/popcorn/, 'store/consumable-previews/popcorn.png'],
	[/latte|coffee|espresso|cappuccino|bubble tea|\btea\b/, 'store/consumable-previews/latte.png'],
	[/mochi|taiyaki|dango/, 'store/consumable-previews/mochi.png'],
	[/sushi|onigiri/, 'store/consumable-previews/sushi-salmon.png'],
	[/apple/, 'store/consumable-previews/red-apples.png'],
	[/chocolate|candy/, 'store/consumable-previews/chocolate-variety-box.png'],
	[/turkey/, 'store/consumable-previews/turkey-legs.png'],
	[/cola|root beer|soda|bubbly|hackola|pixel pop/, 'store/consumable-previews/root-beer-ko-cola.png'],
	[/boost/, 'store/consumable-previews/room-boost.png'],
	[/potion|elixir|serum|hair dye|dye/, 'store/consumable-previews/potion-ego.png'],
]

function consumableThumbnailFor(definition: (typeof consumableDefinitions)[number]) {
	const modelPreview = consumableModelPreviewById[definition.ConsumableItemId]
	if (modelPreview) return modelPreview
	const name = definition.FriendlyName.toLowerCase()
	for (const [pattern, preview] of CONSUMABLE_PREVIEW_PATTERNS) {
		if (pattern.test(name)) return preview
	}
	// Weapons/tools/film and everything else: category art (real image, fast)
	// instead of the dead native hash.
	return backpackThumbnailFor(
		{ ConsumableItemDesc: definition.ConsumableItemDesc },
		name
	)
}

// Carousel with REAL Rec Room item thumbnails (not AI images) - IDs must exist in toptoday
const adCarouselItems = [
	{
		AdCarouselItemId: 1,
		Description: 'Fresh gear for your avatar. Paintball Vest in Black — 550 tokens.',
		ImageName: '94farwa7bctza7e4db865is8x.png',
		PurchasableItemIds: [2316],
		Title: 'Paintball Vest',
	},
	{
		AdCarouselItemId: 2,
		Description: 'Royal style. The Royal Dress in Green — check it out.',
		ImageName: '4chofv403g5ompt8exr51v7ai.png',
		PurchasableItemIds: [1139],
		Title: 'Royal Dress',
	},
	{
		AdCarouselItemId: 3,
		Description: 'More fresh gear. Paintball Vest in Black — 550 tokens.',
		ImageName: '94farwa7bctza7e4db865is8x.png',
		PurchasableItemIds: [2316],
		Title: 'Featured Gear',
	},
]

// Invention storage (owned by the `api` worker, on this same `recflare` database).
// Imported directly rather than copied: these are plain D1 helpers with no bindings of
// their own, and buyInvention has to read the very rows `api` writes.
// Custom avatar items likewise live in an `api`-owned table; the UGC-purchasable bulk
// lookup is the store's view of those rows.

/**
 * Economy Worker. Hosts the avatar/economy endpoints the game client calls on
 * the `econ` service (these are separate from the main `api` worker). Balances,
 * inventory (avatar items, equipment, bought inventions), consumables, saved outfits,
 * avatars, gift boxes, weekly-challenge progress and game-reward eligibility are D1-backed;
 * storefront catalogs are static assets (`sf{N}.json`) served via the ASSETS
 * binding. Some routes are still empty-list stubs (room keys, wishlist, …).
 *
 * Auth-gated routes validate the Bearer JWT issued by the `auth` worker.
 */

/**
 * Resolve the account id from a Bearer token. Returns `null` when the header is
 * missing, the token is invalid, or the `sub` claim isn't an integer.
 */
async function authedId(c: Context<App>): Promise<number | null> {
	let memo = c.get('authedIdMemo')
	if (!memo) {
		memo = (async () => validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))()
		c.set('authedIdMemo', memo)
	}
	return memo
}

/** Wishlist post fields: form or JSON, whichever the client sent. */
async function wishlistFields(c: Context<App>): Promise<Record<string, unknown>> {
	const ct = c.req.header('content-type') ?? ''
	if (ct.includes('application/json')) {
		const json = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
		if (json && typeof json === 'object' && !Array.isArray(json)) return json
		return {}
	}
	const form = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
	return form && typeof form === 'object' ? form : {}
}

/** Results.Unauthorized() equivalent — 401 with empty body. */
function unauthorized(c: Context<App>) {
	return c.body(null, 401)
}

/**
 * A boolean the client may send either as a JSON `true` or as .NET's `bool.ToString()`
 * output — `"True"`/`"False"`, capitalized. `Boolean(value)` is a trap here: the string
 * `"False"` is truthy, so a client reporting "not complete" would read as complete.
 * Anything unrecognised (missing, `null`, `""`) is false.
 */
function parseBool(value: string | boolean | undefined): boolean {
	return typeof value === 'boolean' ? value : String(value).toLowerCase() === 'true'
}

/**
 * Shared parse/validate/store for the save-outfit routes (v3 and v4). Persists the
 * posted outfit into its `Slot` verbatim and returns the stored `Outfit`; on the
 * unauth or bad-body path it returns the Response to send directly (401, or 400 for a
 * non-object body or missing/non-integer `Slot`). Callers format the success body — v3
 * echoes the whole outfit, v4 answers a lean `{ Success, Slot }` ack.
 */
/**
 * Parse a posted JSON object body; if the client instead sent a urlencoded
 * form (or a JSON string under another content type), reconstruct the object
 * from what arrived. Returns null for an empty / non-object body.
 */
async function postedObjectBody(c: Context<App>): Promise<Record<string, unknown> | null> {
	const contentType = c.req.header('content-type') ?? ''
	if (contentType.includes('application/json')) {
		const parsed = (await c.req.json().catch(() => null)) as unknown
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null
	}
	const text = await c.req.text().catch(() => '')
	if (text.trim() === '') return null
	if (text.trim().startsWith('{')) {
		try {
			const parsed = JSON.parse(text) as unknown
			return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null
		} catch {
			return null
		}
	}
	const out: Record<string, unknown> = {}
	for (const [key, value] of new URLSearchParams(text)) out[key] = value
	return Object.keys(out).length > 0 ? out : null
}

async function persistPostedOutfit(c: Context<App>): Promise<Outfit | Response> {
	const id = await authedId(c)
	if (id === null) return unauthorized(c)
	const body = await postedObjectBody(c)
	if (body === null) {
		return c.body(null, 400)
	}
	const rawSlot = body.Slot
	const slot =
		typeof rawSlot === 'number'
			? rawSlot
			: typeof rawSlot === 'string' && /^\d+$/.test(rawSlot.trim())
				? Number(rawSlot.trim())
				: NaN
	if (!Number.isInteger(slot)) return c.body(null, 400)
	body.Slot = slot
	const outfit = body as Outfit
	await setOutfit(c.env.DB, id, outfit)
	return outfit
}

/** The notifications hub is a single global DO instance (see the `notify` worker). */
const HUB_INSTANCE = 'global'
const GIFT_NOTIFICATION_HUB_RETRIES = 2

/** Cloudflare marks Durable Object resets retryable; other errors must remain visible. */
function isRetryableGiftNotificationError(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return false
	const fields = err as { retryable?: unknown; durableObjectReset?: unknown }
	return fields.retryable === true || fields.durableObjectReset === true
}

/**
 * The messages the room-currency failure paths carry. One string per endpoint, not per
 * reason: the client unwraps the envelope and hands its callers `Value`, so a more specific
 * message would reach nobody but a log.
 *
 * The create string is the reference's own. The update one is its obvious counterpart and has
 * not been seen on the wire — if the real client ever shows it and the wording is wrong, this
 * is the line to fix.
 */
const CREATE_CURRENCY_FAILED = 'Failed to create currency'
const UPDATE_CURRENCY_FAILED = 'Failed to update currency'
const CREATE_OFFER_FAILED = 'Failed to create purchase offer'
const SAVE_CONSUMABLE_FAILED = 'Failed to save consumable'

/**
 * The envelope the create endpoint answers in: `{ Value, Success, Error, error_id }`.
 *
 * PascalCase beside a lowercase `error_id` — the client's own mixed casing, not a typo, and
 * NOT the lowercase `{ success, error, value }` the `rooms` worker's room mutations use.
 * A failure answers 200 with `Success: false` and a null `Value`, the way the reference's
 * failure path does; only the auth gates answer with a status of their own.
 */
function roomCurrencyEnvelope(c: Context<App>, value: RoomCurrency | null, error?: string) {
	return c.json({
		Value: value,
		Success: error === undefined,
		Error: error ?? null,
		error_id: null,
	})
}

/**
 * The consumable write's envelope — the same `{ Value, Success, Error, error_id }` shape the
 * room-currency writes answer in, carrying one listing.
 */
function roomConsumableEnvelope(c: Context<App>, value: RoomConsumable | null, error?: string) {
	return c.json({
		Value: value,
		Success: error === undefined,
		Error: error ?? null,
		error_id: null,
	})
}

/**
 * The create-offer envelope — the same `{ Value, Success, Error, error_id }` shape again,
 * carrying one purchase offer.
 */
function purchaseOfferEnvelope(
	c: Context<App>,
	value: RoomCurrencyPurchaseOffer | null,
	error?: string
) {
	return c.json({
		Value: value,
		Success: error === undefined,
		Error: error ?? null,
		error_id: null,
	})
}

/**
 * Push `RoomCurrencyCreated` or `RoomCurrencyModified` for a room currency to everyone
 * standing in the room, plus whoever made the change.
 *
 * Room-wide because a room currency is room-wide: every client in there prices the room's
 * shops in it and shows what the player holds of it, so all of them need the change, not just
 * the owner who made it. An EDIT matters to them just as much as a creation — a renamed or
 * re-capped currency that only the editor hears about leaves everyone else spending the old
 * one. Read from live presence across the room's instances. The editor is added separately:
 * the settings UI opens from outside the room, and their own client is the one certain to be
 * showing the currency list right now.
 *
 * The frame is typed as the hub's {@link RoomCurrencyPayload} — the client's own model — so a
 * renamed key fails the build here rather than vanishing on the wire. It is the stored record
 * verbatim: the two are the same object, which is why the HTTP response and this frame cannot
 * drift apart.
 *
 * Best-effort, like the other pushes here — the currency has already committed, so a hub
 * hiccup must not fail the request. One unreachable player doesn't cost the rest theirs.
 */
async function pushRoomCurrencyChange(
	c: Context<App>,
	currency: RoomCurrency,
	changedByAccountId: number,
	notificationType:
		typeof NotificationType.RoomCurrencyCreated | typeof NotificationType.RoomCurrencyModified
): Promise<void> {
	const frame: RoomCurrencyPayload = currency

	// Presence is another worker's table, and this whole push is best-effort: a currency that
	// has already committed must not fail the request because the audience couldn't be read.
	// The editor still hears about it either way.
	let occupants: number[] = []
	try {
		occupants = await getPlayerIdsInRoom(c.env.DB, currency.RoomId)
	} catch (err) {
		logger.error('failed to read room presence for a room-currency push', {
			notificationType,
			roomId: currency.RoomId,
			error: err instanceof Error ? err.message : String(err),
		})
	}

	const playerIds = new Set(occupants)
	playerIds.add(changedByAccountId)

	await Promise.all(
		[...playerIds].map(async (playerId) => {
			try {
				await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
					playerId,
					notificationType,
					// Spread because `notifyPlayer` takes an index-signature record, which an
					// interface doesn't satisfy implicitly.
					{ ...frame }
				)
			} catch (err) {
				logger.error('failed to push a room-currency notification', {
					notificationType,
					playerId,
					roomId: currency.RoomId,
					currencyId: currency.CurrencyId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		})
	)
}

/**
 * Push a ConsumableMappingRemoved notification to a player after they consume a
 * consumable, mirroring the reference's
 * `HubSendToPlayer(accountID, NotifFrame(ConsumableMappingRemoved, {...}))` — the
 * client uses it to update/remove the item from inventory. Best-effort: a hub failure
 * is logged and swallowed, since the consume has already committed.
 */
async function pushConsumableRemoved(
	c: Context<App>,
	accountId: number,
	consumed: ConsumeResult
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.ConsumableMappingRemoved,
			{
				Id: consumed.id,
				ConsumableItemDesc: consumed.consumableItemDesc,
				CreatedAt: consumed.createdAt,
				Count: consumed.remaining,
				InitialCount: consumed.previousCount,
				IsActive: false,
				ActiveDurationMinutes: 0,
				IsTransferable: false,
			}
		)
	} catch (err) {
		logger.error('failed to push ConsumableMappingRemoved notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push a ConsumableMappingAdded notification to a player after they open a gift box
 * that carried a consumable, mirroring the reference's
 * `HubSendToPlayer(accountID, NotifFrame(ConsumableMappingAdded, {...}))` — the client
 * uses it to show the newly-unlocked consumable. The mapping id is the consumable row
 * the open just inserted and the pre-existing count the player's total before that
 * insert (legacy boxes carry both stamped at purchase). Best-effort like the removed push.
 */
async function pushConsumableAdded(
	c: Context<App>,
	accountId: number,
	args: {
		mappingId: number
		consumableItemDesc: string
		count: number
		preExistingCount: number
	}
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.ConsumableMappingAdded,
			{
				Id: args.mappingId,
				ConsumableItemDesc: args.consumableItemDesc,
				...consumablePreviewFor(args.consumableItemDesc),
				CreatedAt: new Date().toISOString(),
				Count: args.count,
				InitialCount: args.preExistingCount,
				IsActive: false,
				ActiveDurationMinutes: 0,
				IsTransferable: false,
			}
		)
	} catch (err) {
		logger.error('failed to push ConsumableMappingAdded notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * THE BALANCE-FRAME RULE, which both balance bugs came from getting wrong.
 *
 * The client holds a balance PER `(CurrencyType, Platform)` bucket and shows the SUM of the
 * buckets. Every `StorefrontBalance*` frame is an absolute SET of the one bucket it names —
 * not a change to apply — so:
 *
 *  1. `Balance` is the RESULTING TOTAL. Sending the change sets the bucket TO that change.
 *  2. The bucket key on the wire is `Platform`. The client's property is called
 *     `BalanceType` but carries a `[DataMember]` rename, and its decoder drops unknown
 *     members in silence — so a frame that says `BalanceType` lands in `Platform` 0,
 *     `SteamPurchased`, and creates a SECOND bucket that is added to the real one forever.
 *  3. That bucket must be the same one `GET /api/storefronts/v4/balance/:type` reports,
 *     `ALL_PLATFORMS`. One account-wide bucket per currency is the whole model here; a
 *     frame naming any other Platform is a phantom balance, not a per-store nicety.
 *
 * Both live bugs were rule 2 or 3, and both looked like the frame being "additive":
 *  - A player who earned 250 on 10,000 read 20,250 — `BalanceType: -2` was dropped, so the
 *    total landed in a phantom Steam bucket beside the real one.
 *  - A player who spent 900 of 17,500 read 34,100, then 33,200 once the purchase response's
 *    -900 reached the real bucket — same phantom bucket, this time from `Platform: RecNet`.
 * Neither was additivity: the totals were right, the bucket was wrong. Frames as specified
 * here are idempotent, so re-sending one or racing a `GET /balance` cannot drift the total.
 *
 * See apps/notify/src/notification-payloads.ts for the payload shapes this is recovered
 * from — the interfaces there type these calls, so a wrong key is now a build error.
 */

/**
 * Push a StorefrontBalanceUpdate (61) — "your balance in this bucket is now X" — after a
 * player's balance changes for a reason that is not their own purchase. `balance` is their
 * resulting TOTAL in that currency, per the rule above.
 *
 * A player who is reading the HTTP response for the same change gets this too: it sets the
 * bucket to the same total the body reports, so the two agree rather than compound. Pushing
 * it is what saves them a `GET /balance` re-fetch.
 *
 * Best-effort: a hub failure is logged and swallowed, since the change has already committed.
 */
async function pushBalanceUpdate(
	c: Context<App>,
	accountId: number,
	currencyType: number,
	balance: number
): Promise<void> {
	// `satisfies` rather than a type annotation: the hub takes a Record<string, unknown>, and
	// an interface (unlike an inferred object type) has no implicit index signature to match
	// it. This still checks every key against the shape the client's decoder parses.
	const payload = {
		Balance: balance,
		CurrencyType: currencyType,
		Platform: ALL_PLATFORMS,
	} satisfies BalanceResponsePayload
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.StorefrontBalanceUpdate,
			payload
		)
	} catch (err) {
		logger.error('failed to push StorefrontBalanceUpdate notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push a StorefrontBalancePurchase (62) — the frame the reference sends when the balance
 * moved because the player BOUGHT something, as opposed to the plain update above. Same
 * absolute-set semantics: `balance` is the resulting total.
 *
 * `Delta` (the negated price) and `BalanceAddType` are display/telemetry only — the client
 * logs them and then stores `Balance` outright, so a correct `Delta` beside a stale
 * `Balance` still leaves the player's balance wrong. `Platform` is `ALL_PLATFORMS`, NOT
 * `RecNetPurchased`: it has to name the bucket `GET /balance` reports, and sending RecNet
 * here is exactly what doubled a buyer's tokens on screen. Best-effort, as above.
 */
async function pushBalancePurchase(
	c: Context<App>,
	accountId: number,
	currencyType: number,
	delta: number,
	balance: number
): Promise<void> {
	const payload = {
		BalanceAddType: BalanceAddType.CommercePurchase,
		Delta: delta,
		Balance: balance,
		Platform: ALL_PLATFORMS,
		CurrencyType: currencyType,
	} satisfies PurchaseBalanceModificationPayload
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.StorefrontBalancePurchase,
			payload
		)
	} catch (err) {
		logger.error('failed to push StorefrontBalancePurchase notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Support a verified creator (the influencer partner program). The
 * verification badge IS the partner badge here: an account with
 * `isVerified` on its blob can be supported, everyone else cannot.
 *
 * Wire shapes (recovered from the client): `influencers` answers
 * `{ InfluencerIds }`; `influencer` and `myinfluencer` answer a BARE
 * account id, 0 for none — the client's converter maps 0 to null and any
 * other value to that influencer, so `myinfluencer` is the caller's
 * SUPPORTED creator (what the Support button state reads), not a tier.
 * `influencer?accountId=N` answers N when N is verified, else 0;
 * `influencer?username=X` resolves a support code / username the same way.
 * `support` / `remove` are fire-and-forget POSTs (form fields
 * `influencerAccountId` / `username`); the client checks success only.
 *
 * Support lasts 45 days; while it is live the creator earns 7.5% of the
 * supporter's token store spend (see creator-support.ts). Read live from
 * the account blob on every call — no token claim — so an admin
 * grant/removal of the badge applies on the next refresh, not next login.
 */
const NO_INFLUENCER = 0

/** A verified creator's account id, or 0 when the account is not verified. */
async function verifiedCreatorId(db: D1Database, accountId: number): Promise<number> {
	const account = await getAccount(db, accountId)
	return account?.isVerified === true ? accountId : NO_INFLUENCER
}

/** Push InfluencerSupportedUpdate so the caller's Support button re-renders. Best-effort. */
async function pushInfluencerSupported(
	c: Context<App>,
	accountId: number,
	supportedInfluencerId: number | null
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.InfluencerSupportedUpdate,
			{ SupportedInfluencerId: supportedInfluencerId }
		)
	} catch (err) {
		logger.error('failed to push InfluencerSupportedUpdate notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Pay the buyer's supported creator their 7.5% for one token store
 * purchase, exactly once per `purchaseKey`, and push their new balance.
 * No-ops for non-token spends, no/expired support, a creator who is no
 * longer verified, or self-support. Best-effort as a whole: the purchase
 * has already committed, so a payout failure is logged, never surfaced
 * as a failed buy — the payout ledger row (or its absence) is the audit.
 */
async function paySupportedCreator(
	c: Context<App>,
	buyerId: number,
	currencyType: number,
	grossTokens: number,
	purchaseKey: string,
	source: string,
	itemRef: string | null,
	startingTokens: number
): Promise<void> {
	if (currencyType !== CurrencyType.RecCenterTokens || grossTokens <= 0) return
	try {
		const support = await getActiveCreatorSupport(c.env.DB, buyerId)
		if (!support || support.creatorAccountId === buyerId) return
		if ((await verifiedCreatorId(c.env.DB, support.creatorAccountId)) === NO_INFLUENCER) return
		const payout = await payCreatorSupportShare(c.env.DB, {
			purchaseKey,
			supporterAccountId: buyerId,
			creatorAccountId: support.creatorAccountId,
			currencyType,
			grossTokens,
			source,
			itemRef,
			startingTokens,
		})
		if (payout?.applied && payout.shareTokens > 0 && payout.creatorBalance !== null) {
			await pushBalanceUpdate(c, payout.creatorAccountId, currencyType, payout.creatorBalance)
		}
	} catch (err) {
		logger.error('creator support payout failed', {
			buyerId,
			purchaseKey,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Whether the caller holds a Flux Rec+ subscription — the ONE definition, shared by
 * `UpdateAndGetSubscription` (which reports it) and the storefront buys (which price off
 * it via `SubscriberPrices`). Those two must never disagree: a subscriber whose client
 * applied the discount itself and then had the buy refused as a price mismatch is exactly
 * what one definition prevents.
 *
 * The ACCOUNT ROW is authoritative: `hasPlus` set and `plusUntil` absent (legacy
 * never-expiring grant) or still in the future. That is what makes an admin grant to an
 * ONLINE player apply instantly — the grant pushes CommerceSubscriptionUpdate, the client
 * refetches, and this read sees the new row even though the login token's `rn.plus`
 * claim still says otherwise. (Claim-only was the "admin gave Plus but it didn't give"
 * bug: nothing applied until the next login.) Symmetrically, an expired or removed
 * membership stops counting at once, whatever the token claims.
 *
 * The claim is only a fallback for a caller with no account row at all (or a DB read
 * failure), where it is the only evidence available.
 *
 * The `developer` role does NOT grant Plus. Never read from the body.
 */
async function isSubscriber(c: Context<App>): Promise<boolean> {
	const id = await authedId(c).catch(() => null)
	if (id !== null) {
		const account = await getAccount(c.env.DB, id).catch(() => null)
		if (account) return isPlusActive(account)
	}
	return validateAndGetPlus(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
}

/** Active Plus on an account row: flag set, expiry absent or in the future. */
function isPlusActive(
	account: { hasPlus?: boolean; plusUntil?: string } | null | undefined,
	now = new Date()
): boolean {
	if (account?.hasPlus !== true) return false
	if (!account.plusUntil) return true
	const until = Date.parse(account.plusUntil)
	return Number.isFinite(until) && until > now.getTime()
}

/** Far-future expiry reported for never-expiring memberships. */
const PLUS_NEVER_EXPIRES_ISO = '9999-12-31T23:59:59.000Z'

/** `SubscriptionLevel.Gold`. 1 is Platinum. */
const SUBSCRIPTION_LEVEL_GOLD = 0

/**
 * Token price of Flux Rec+, from the operator's `PLUS_PRICE_TOKENS` env var.
 * Rec Room+ was a real-money subscription — there is no authentic token price,
 * so there is NO default: when the operator has not configured one, Plus has no
 * token price (`null`) and token purchase/renewal are unavailable rather than
 * priced from an invented number.
 */
function plusPriceTokens(env: Record<string, unknown>): number | null {
	const raw = env.PLUS_PRICE_TOKENS
	// Flux Rec Plus costs 4,000 tokens for 30 days (cut from 10,000 Dec 13, 2026
	// with the store-wide price cut), with a weekly discount
	// every Saturday (UTC) — the price the in-game buy dialog shows. PLUS_PRICE_TOKENS
	// overrides the regular price (0 disables token purchases); the discount scales with it.
	const regular = raw === undefined || raw === null ? 4000 : intVar(raw, -1)
	if (regular < 0) return null
	if (env.PLUS_WEEKLY_DISCOUNT === '0') return regular
	return new Date().getUTCDay() === 6 ? Math.round((regular * 0.65) / 100) * 100 : regular
}

/** `SubscriptionPeriod.Month`. 1 is Year, 2 ThreeMonth, 3 SixMonth. */
const SUBSCRIPTION_PERIOD_MONTH = 0

/** Flux Rec+ subscription duration: 30 days from purchase/renewal. */
const PLUS_DURATION_DAYS = 30

/**
 * `PlatformType.All` (-1) — the subscription belongs to no single store, which is the honest
 * answer when no store sold it. The rest of the enum: 0 Steam, 1 Oculus, 2 PlayStation,
 * 3 Xbox, 4 RecNet, 5 IOS, 6 GooglePlay, 7 Standalone, 8 Pico.
 */
const SUBSCRIPTION_PLATFORM_ALL = -1

/** The id every reported subscription carries — a placeholder, since none is stored. */
const STUB_SUBSCRIPTION_ID = 1

/**
 * The complimentary subscription a subscriber reports — Flux Rec+, which the client's
 * API calls a `CampusCard`. See `isSubscriber` for who counts as one: a `developer`, or a
 * player who claimed `hasPlus` with a Discord role on the website.
 *
 * Nothing here sells subscriptions, so holding one of those IS the subscription. Every
 * field is computed per call and none of it is persisted, so this is not a record of
 * anything — dropping the role or the flag drops the subscription, and no expiry sweep or
 * renewal exists.
 *
 * `ExpirationDate` is a year out from THIS call rather than a fixed date: a hard-coded one
 * lapses on a day nobody is expecting, and the client would start showing an expired
 * subscription with no way to renew it. `IsAutoRenewing` tells the client the same thing.
 * The dates are milliseconds-precision ISO like the rest of this worker's timestamps.
 */
/**
 * Build the Flux Rec+ subscription object for an account. Takes the subscription
 * start and expiration dates (ISO strings) — the caller is responsible for
 * checking that the subscription is still active and attempting renewal.
 */
function plusSubscription(accountId: number, createdAt: string, expiresAt: string) {
	return {
		SubscriptionId: STUB_SUBSCRIPTION_ID,
		RecNetPlayerId: accountId,
		PlatformType: SUBSCRIPTION_PLATFORM_ALL,
		PlatformId: '',
		PlatformPurchaseId: '',
		Level: SUBSCRIPTION_LEVEL_GOLD,
		Period: SUBSCRIPTION_PERIOD_MONTH,
		ExpirationDate: expiresAt,
		// No auto-renewal charge: expiry simply lapses (re-buy or admin re-grant).
		IsAutoRenewing: false,
		CreatedAt: createdAt,
		ModifiedAt: new Date().toISOString(),
	}
}

/**
 * Project a stored avatar into the public render subset returned by
 * `GET /api/avatar/v2/:id` — the fields needed to draw another player's avatar
 * (the full blob also holds `OutfitSelectionsV2`/`CustomAvatarItems`, which this
 * view omits).
 */
function toAvatarV2Dto(avatar: Avatar) {
	return {
		OutfitSelections: avatar.OutfitSelections,
		FaceFeatures: avatar.FaceFeatures,
		SkinColor: avatar.SkinColor,
		HairColor: avatar.HairColor,
	}
}

/**
 * A storefront catalog entry's `GiftDrop` (`static/storefronts/sf{N}.json`) — what a store
 * item hands over. Field-for-field the client's own `GiftDrop` class, in its declared
 * order, so a name here is a name the client reads.
 *
 * REQUIRED vs OPTIONAL is about what this server produces, not what the client declares:
 * the required eleven are the ones every drop-building helper here sets (a game reward, a
 * level-up box, a challenge gift — see {@link toGameRewardDrop} and friends), and they are
 * the only ones the purchase and roll paths read. The rest are optional because nothing
 * here synthesizes one, whether or not a captured catalog carries it — `GiftDropId`,
 * `Unique`, `SubscribersOnly`, `ItemSetId` and `ItemSetFriendlyName` are on all 5,875
 * captured entries, while `TagList`, `CustomAvatarItemId`, `AvatarItemId`,
 * `EquipmentItemId` and `ThumbnailImageName` are on none of them.
 *
 * The store item around it carries `Prices` per currency and optionally `SubscriberPrices`
 * — the discounted list a Flux Rec+ subscriber is shown and pays. Both hold more
 * fields (IsFeatured, …) the purchase path doesn't need.
 */
interface StoreGiftDrop {
	/**
	 * The drop's own id. Every captured entry has it equal to the item's
	 * `PurchasableItemId`, which is why the paths that need one (a weekly gift, a skin)
	 * take it off there instead of from here.
	 */
	GiftDropId?: number
	FriendlyName: string
	/**
	 * NULL on 23 captured entries — the client's field is a plain string, but the catalogs
	 * keep null and `""` apart, so a reader passing it on has to collapse it (`?? ''`).
	 */
	Tooltip: string | null
	/** Not on any captured entry; nothing here reads or sets one. */
	TagList?: string
	ConsumableItemDesc: string
	/** Quantity represented by a bundled consumable drop. */
	ItemCount?: number
	/** Available model configuration for 2025 consumable previews, resolved by desc. */
	ConsumableItemId?: number
	ConfigurationData?: string | null
	ConfigurationVersion?: number
	ConsumableToolName?: string | null
	IsRRO?: boolean
	RoomieCategory?: number
	AvatarItemDesc: string
	/** A UGC item's guid. Not on any captured entry — the captures predate them. */
	CustomAvatarItemId?: string | null
	AvatarItemInfo?: { DownloadableAvatarItemId?: string | null } | null
	AvatarItemType: number | null
	EquipmentPrefabName: string
	EquipmentModificationGuid: string
	/**
	 * A QUERY drop — a loot box rather than an item. Its item fields are all empty on
	 * purpose: what the player gets is rolled at grant time from everything of the target
	 * rarity they don't already own (see {@link rollQueryDrop}). sf2's "Star Boxes" set and
	 * sf3's "Random box" family are the two that ship; sf2's tooltip says it outright — "A
	 * random 4-star item that you don't have."
	 */
	IsQuery?: boolean
	/** Whether the player may hold only one. Nothing here enforces it. */
	Unique?: boolean
	/** Whether only a Flux Rec+ subscriber may buy it. Nothing here enforces it. */
	SubscribersOnly?: boolean
	Rarity: number
	CurrencyType: number
	Currency: number
	Context: number
	/** The set the item belongs to; null on 92 captured entries. */
	ItemSetId?: number | null
	ItemSetFriendlyName?: string
	/** Catalog ids for the item the drop carries. Not on any captured entry. */
	AvatarItemId?: number | null
	EquipmentItemId?: number | null
	/** Not on any captured entry; the client falls back to the item's own thumbnail. */
	ThumbnailImageName?: string

	// ---- Not part of the client's class -------------------------------------

	/**
	 * The rarity a query drop rolls at, when it differs from the box's own `Rarity`. The
	 * sf2 boxes carry both and they agree; sf3's don't carry it at all, hence the fallback
	 * to `Rarity`. The client's `GiftDrop` has no such field — it is the catalog's, and
	 * only this server reads it.
	 */
	QueryRedirectRarity?: number
	/**
	 * XP the drop pays out. Ours, not the client's and not any catalog's — a bought item is
	 * an item, but a game reward is XP in a gift box, so the box and its notification carry
	 * the amount from here. The XP itself is banked in `progression`, not read back off the
	 * box.
	 */
	Xp?: number
}
interface StorePrice {
	CurrencyType: number
	Price: number
	StorefrontSaleData?: {
		SalePercent: number
		SaleStartDate: string | null
		SaleEndDate: string | null
	} | null
}
/**
 * Thumbnail image keys by normalized FriendlyName, built from the captured avatar-item
 * catalog. Used to enrich storefront GiftDrops with `ThumbnailImageName` so the client's
 * item detail view can render the item image without a separate catalog lookup.
 *
 * Keyed by FriendlyName (not AvatarItemDesc): the captured storefronts carry a
 * human-readable description in `GiftDrop.AvatarItemDesc` ("A SciFi skin for your
 * bucket..."), while the catalog's `AvatarItemDesc` is an opaque coded string
 * ("_OWVy3z6iU-M3-zbQgSLig,,,"), so a desc-keyed map never matches. FriendlyName
 * matches 5742/5760 avatar store items (case-insensitive, trimmed).
 */
const THUMBNAIL_BY_NAME: Map<string, string> = (() => {
	const map = new Map<string, string>()
	for (const item of avatarItemCatalog as Array<{
		FriendlyName?: string
		ThumbnailImage?: string | null
	}>) {
		const name = item.FriendlyName?.trim().toLowerCase()
		if (name && item.ThumbnailImage && !map.has(name)) {
			map.set(name, item.ThumbnailImage)
		}
	}
	return map
})()

/** 2025 CAI thumbnails recovered by the downloadable avatar item id. */
const THUMBNAIL_BY_2025_CAI_ID = new Map(
	Object.entries(store2025ThumbnailMap.byId).map(([id, image]) => [id.toLowerCase(), image])
)
const THUMBNAIL_BY_2025_CAI_NAME = new Map(
	Object.entries(store2025ThumbnailMap.byName).map(([name, image]) => [name.toLowerCase(), image])
)

/** Local model previews by item name, for dead upstream thumbnail hashes. */
const MODEL_PREVIEW_BY_NAME: Readonly<Record<string, string>> = {
	'alien blaster': 'store/consumable-previews/alien-blaster.png',
	'axolotl plushie': 'store/consumable-previews/axolotl-plushie.png',
	'backpack skin (recasso)': 'store/consumable-previews/backpack-recasso.png',
	'assorted chocolates': 'store/consumable-previews/chocolate-variety-box.png',
	'chocolate variety': 'store/consumable-previews/chocolate-variety-box.png',
}

/**
 * Local art for backpack entries. The archived 2025 store points consumables and equipment
 * at original Rec Room image hashes, but those images now resolve to the transparent miss
 * pixel. Serve bundled category art instead so the client does not show its generic flame
 * placeholder. Avatar clothing keeps its item-specific thumbnails.
 */
function backpackThumbnailFor(drop: any, name: string): string | undefined {
	// Per-item model previews for items whose upstream thumbnail hash is dead
	// (see DEAD_THUMBNAIL_NAMES) — real art instead of a generic category icon.
	const namedPreview = MODEL_PREVIEW_BY_NAME[name]
	if (namedPreview) return namedPreview
	const starBox = name.match(/^([0-5])[- ]*star unique box$/)
	if (starBox) return `store-backpack-unique-box-${starBox[1]}-v2.png`
	if (drop.IsQuery === true) return 'store-backpack-gift-box-v2.png'

	if (typeof drop.ConsumableItemDesc === 'string' && drop.ConsumableItemDesc.trim() !== '') {
		if (/\b(?:potion|hair dye)\b/.test(name)) return 'store-backpack-potion-v2.png'
		if (/\b(?:camera film|film)\b/.test(name)) return 'store-backpack-camera-v2.png'
		if (
			/\b(?:blaster|launcher|gun|rifle|pistol|grenade|bomb|cannon|thrower|slingshot|staff|blade|sword)\b/.test(
				name
			)
		)
			return 'store-backpack-weapon-v2.png'
		if (
			/\b(?:apples?|cakes?|donuts?|pizzas?|popcorn|pretzels?|sushi|chocolate|candy|nachos?|ham|tomatoes?|latte|tea|cola|bubbly|beer|mochi|dango|onigiri|turkey legs?|cheese)\b/.test(
				name
			)
		)
			return 'store-backpack-food-v2.png'
		return 'store-backpack-consumable-v2.png'
	}

	if (typeof drop.EquipmentModificationGuid === 'string' && drop.EquipmentModificationGuid !== '') {
		const prefab =
			typeof drop.EquipmentPrefabName === 'string' ? drop.EquipmentPrefabName.toLowerCase() : ''
		if (prefab.includes('sharecamera')) return 'store-backpack-camera-v2.png'
		if (prefab.includes('makerpen')) return 'store-backpack-maker-pen-v2.png'
		if (
			prefab.includes('paintball') ||
			prefab.includes('grenade') ||
			prefab.includes('questshield') ||
			prefab.includes('questsword')
		)
			return 'store-backpack-weapon-v2.png'
		return 'store-backpack-equipment-v2.png'
	}

	return undefined
}

/**
 * The catalog's real opaque `AvatarItemDesc` by normalized FriendlyName, built from the
 * captured avatar-item catalog. Used to repair storefront GiftDrops whose `AvatarItemDesc`
 * is a human-readable description ("A SciFi skin for your bucket...") instead of the
 * coded string the client resolves ("_OWVy3z6iU-M3-zbQgSLig,,,").
 *
 * Without this, the client's item detail view cannot resolve the item (its
 * `GetBrowsableAvatarItemByDesc` finds nothing), so clicking a store item shows no
 * details — and a purchase would grant an inventory row keyed by the human-readable
 * text, which never matches the catalog. Same FriendlyName keying as
 * {@link THUMBNAIL_BY_NAME} for the same reason.
 */
const DESC_BY_NAME: Map<string, string> = (() => {
	const map = new Map<string, string>()
	for (const item of avatarItemCatalog as Array<{
		FriendlyName?: string
		AvatarItemDesc?: string
	}>) {
		const name = item.FriendlyName?.trim().toLowerCase()
		if (name && item.AvatarItemDesc && !map.has(name)) {
			map.set(name, item.AvatarItemDesc)
		}
	}
	return map
})()

/**
 * Enrich storefront items with thumbnail image names and real catalog descs.
 *
 * The client's item detail view (opened via the "Details" button) needs the item's
 * thumbnail to render properly. The captured storefronts don't include thumbnails,
 * so we look them up by FriendlyName in the catalog and set `ThumbnailImageName`
 * on the GiftDrop. Items without a catalog thumbnail are left unchanged — the client
 * falls back to a placeholder.
 *
 * The same pass also repairs `GiftDrop.AvatarItemDesc`: the captures carry a
 * human-readable description there, which the client cannot resolve to an item, so
 * the detail view stays empty and purchases would be keyed wrongly in the inventory.
 * The real opaque desc is looked up by FriendlyName in the catalog. Only plain avatar
 * items are repaired — consumables (resolved by `ConsumableItemDesc`), query/gift
 * boxes (contents are rolled at grant time) and equipment (resolved by
 * `EquipmentModificationGuid`) keep their captured descs.
 */
function enrichWithThumbnails(items: StoreItem[], includeConsumablePreview = false): StoreItem[] {
	// Keep the storefront DTO field-for-field compatible with the client. It reads
	// ThumbnailImageName and requests https://rec.net/{name}; the game patch rewrites
	// that dead host to our img worker. The client rejects the non-native
	// ThumbnailImage URL field that older enrichment added here.
	return items.map((item) => {
		if (!item.GiftDrop) return item
		const drop = item.GiftDrop as any
		const name = typeof drop.FriendlyName === 'string' ? drop.FriendlyName.trim().toLowerCase() : ''
		// This captured quest-shop label differs from the avatar catalog's canonical
		// name. Without the alias its prose AvatarItemDesc reaches the client, which
		// repeatedly tries to parse it as a GUID while rendering shop previews.
		const catalogName = name === 'sus(picious) goblin shirt' ? 'suspicious goblin shirt' : name
		let changed = false
		const next: any = { ...drop }
		if (Object.prototype.hasOwnProperty.call(next, 'ThumbnailImage')) {
			delete next.ThumbnailImage
			changed = true
		}
		// The client's Tooltip field is a plain string — a null leaks through from
		// the captures and makes the client render nothing, so collapse it.
		if (next.Tooltip == null) {
			next.Tooltip = ''
			changed = true
		}
		// Carry the consumable's Unity model configuration on the storefront DTO itself.
		// The 2025 client does not request the standalone v1 definitions routes while
		// browsing; it resolves the selected gift-drop from this storefront response.
		const consumablePreview = includeConsumablePreview
			? consumablePreviewFor(drop.ConsumableItemDesc)
			: undefined
		if (consumablePreview) {
			for (const [key, value] of Object.entries(consumablePreview)) {
				// The captured storefront can contain an obsolete thumbnail hash. The
				// consumables definition is the authoritative per-item model and image
				// mapping (for example, Root Beer and Assorted Donuts have distinct art).
				if (next[key] !== value) {
					next[key] = value
					changed = true
				}
			}
		}
		// A dead upstream hash renders blank forever (see DEAD_THUMBNAIL_NAMES):
		// drop it here so the category fallback below applies instead of the
		// transparent placeholder.
		if (isDeadThumbnailName(next.ThumbnailImageName)) {
			next.ThumbnailImageName = ''
			changed = true
		}
		// Keep existing native thumbnail names; fill missing names from the catalog.
		const existingThumb = isDeadThumbnailName(drop.ThumbnailImageName)
			? undefined
			: drop.ThumbnailImageName
		const preferredThumb =
			typeof next.ThumbnailImageName === 'string' && next.ThumbnailImageName.trim() !== ''
				? next.ThumbnailImageName
				: existingThumb
		const backpackThumb = name ? backpackThumbnailFor(drop, name) : undefined
		const consumableThumb =
			typeof consumablePreview?.ThumbnailImageName === 'string' &&
			consumablePreview.ThumbnailImageName.trim() !== '' &&
			!isDeadThumbnailName(consumablePreview.ThumbnailImageName)
				? consumablePreview.ThumbnailImageName
				: undefined
		if (name) {
			const isStarBox = /^([0-5])[- ]*star unique box$/.test(name)
			const downloadableId = drop.AvatarItemInfo?.DownloadableAvatarItemId
			const recovered2025Thumb =
				(typeof downloadableId === 'string' &&
					THUMBNAIL_BY_2025_CAI_ID.get(downloadableId.toLowerCase())) ||
				THUMBNAIL_BY_2025_CAI_NAME.get(name)
			if (isStarBox && backpackThumb && next.ThumbnailImageName !== backpackThumb) {
				// Star-box captures still carry image hashes from a retired CDN. The bundled
				// box previews are local assets and must win over those stale names.
				next.ThumbnailImageName = backpackThumb
				changed = true
			} else if (consumableThumb) {
				// Per-consumable definitions carry the correct native thumbnail and model.
				// Never replace specific item art with a generic food/potion fallback.
				if (next.ThumbnailImageName !== consumableThumb) {
					next.ThumbnailImageName = consumableThumb
					changed = true
				}
				if (!next.ImageName) {
					next.ImageName = consumableThumb
					changed = true
				}
			} else if (recovered2025Thumb && existingThumb !== recovered2025Thumb) {
				next.ThumbnailImageName = recovered2025Thumb
				changed = true
			// Definitions for consumables already include their specific native thumbnail
			// names (for example Root Beer and Assorted Donuts).  Do not replace those
			// with category art: that turns distinct items into the same generic icon.
			// Category art is only the last-resort fallback for sparse legacy drops.
			} else if (
				backpackThumb &&
				(!next.ThumbnailImageName ||
					typeof next.ThumbnailImageName !== 'string' ||
					next.ThumbnailImageName.trim() === '')
			) {
				// Equipment and definitions without a per-item image otherwise retain dead
				// legacy hashes, which the client renders as its generic fire placeholder.
				next.ThumbnailImageName = backpackThumb
				changed = true
			} else if (
				!preferredThumb ||
				typeof preferredThumb !== 'string' ||
				preferredThumb.trim() === ''
			) {
				// Look up the catalog thumbnail by FriendlyName. (The old code keyed
				// PurchasableItemId against AvatarItemId, which never matches.)
				const thumb = THUMBNAIL_BY_NAME.get(catalogName)
				if (thumb) {
					next.ThumbnailImageName = thumb
					changed = true
				}
			}
			// Repair AvatarItemDesc: the captures carry a human-readable
			// description here which the client cannot resolve to an item; the
			// catalog holds the real opaque desc the detail view needs.
			const currentDesc = typeof next.AvatarItemDesc === 'string' ? next.AvatarItemDesc : ''
			const realDesc = DESC_BY_NAME.get(catalogName)
			// Preserve a valid opaque item descriptor, including variants that share a name.
			// Repair only the human-readable descriptions in the old storefront captures.
			const looksLikeCatalogDesc =
				currentDesc !== '' &&
				(/^[0-9a-f]{8}-[0-9a-f-]{27,}(?:,|$)/i.test(currentDesc) ||
					/^_[A-Za-z0-9_-]{12,}/.test(currentDesc) ||
					/^[A-Za-z0-9_-]{20,}(?:,|$)/.test(currentDesc))
			if (realDesc && currentDesc !== '' && !looksLikeCatalogDesc && currentDesc !== realDesc) {
				next.AvatarItemDesc = realDesc
				changed = true
			}
		}
		if (!changed) return item
		return { ...item, GiftDrop: next }
	})
}

/**
 * The captured 2025 Watch store omits the 5-Star Unique Box even though the client build,
 * reward rarity ladder, and shipped `unique-box-5.png` all support it. Expose it as a small
 * project-side extension without changing the archived capture. IDs fill the gap between
 * the captured 4-Star and 2-Star rows; price follows their 200/500/800 token progression.
 */
function withFiveStarUniqueBox(items: StoreItem[]): StoreItem[] {
	if (
		items.some(
			({ GiftDrop: drop, PurchasableItemId }) =>
				drop.FriendlyName === '5-Star Unique Box' ||
				drop.GiftDropId === 1979 ||
				PurchasableItemId === 540
		)
	) {
		return items
	}
	const template = items.find(({ GiftDrop: drop }) => drop.FriendlyName === '4-Star Unique Box')
	if (!template) return items
	const insertAfter = items.reduce(
		(lastIndex, item, index) =>
			item.GiftDrop.FriendlyName === '4-Star Unique Box' ? index : lastIndex,
		-1
	)

	const item: StoreItem = {
		...template,
		GiftDrop: {
			...template.GiftDrop,
			GiftDropId: 1979,
			FriendlyName: '5-Star Unique Box',
			Tooltip: "Equal chance of getting each 5-star item that you don't own.",
			IsQuery: true,
			Unique: true,
			Rarity: 50,
			QueryRedirectRarity: 50,
			ThumbnailImageName: 'store-backpack-unique-box-5-v2.png',
			Context: 0,
			Currency: 0,
			CurrencyType: 0,
			ItemSetId: 44,
			ItemSetFriendlyName: 'Star Boxes',
		},
		Prices: [{ CurrencyType: 2, Price: 1100 }],
		SubscriberPrices: [{ CurrencyType: 2, Price: 990 }],
		NewUntil: null,
		AvailableAt: null,
		AvailableUntil: null,
		CanBeGifted: true,
		IsFeatured: false,
		PurchasableItemId: 540,
	}
	const [fiveStar] = enrichWithThumbnails([item], true)
	return [...items.slice(0, insertAfter + 1), fiveStar, ...items.slice(insertAfter + 1)]
}

/**
 * The current Watch capture does not list every wearable in the bundled item catalog.
 * Add only real, sellable avatar rows, retaining their original descriptions, names,
 * rarities and thumbnails. IDs live above the captured range so the listing and purchase
 * resolver can use one unambiguous identifier. The rarity price schedule is the same one
 * used by the generated legacy storefront; it is a project price for these added rows.
 */
function withCatalogWearables(items: StoreItem[]): StoreItem[] {
	const catalogWearables = catalogWearableStoreItems(items, avatarItemCatalog)
	if (catalogWearables.length === 0) return items
	let nextGiftDropId = items.reduce(
		(max, { GiftDrop }) => Math.max(max, (GiftDrop.GiftDropId ?? 0) + 1),
		1
	)
	const additions: StoreItem[] = catalogWearables.map((row) => {
		const price = priceForRarity(row.Rarity)
		const item: StoreItem = {
			GiftDrop: {
				GiftDropId: nextGiftDropId++,
				FriendlyName: row.FriendlyName.trim(),
				Tooltip: row.Tooltip ?? '',
				ConsumableItemDesc: '',
				AvatarItemDesc: row.AvatarItemDesc,
				AvatarItemType: row.AvatarItemType ?? 0,
				EquipmentPrefabName: '',
				EquipmentModificationGuid: '',
				IsQuery: false,
				Unique: false,
				SubscribersOnly: false,
				Rarity: row.Rarity,
				CurrencyType: 0,
				Currency: 0,
				Context: 0,
				ItemSetId: null,
				ItemSetFriendlyName: '',
				AvatarItemId: row.AvatarItemId ?? null,
				EquipmentItemId: 0,
				ThumbnailImageName: row.ThumbnailImage ?? undefined,
			},
			Prices: [{ CurrencyType: CurrencyType.RecCenterTokens, Price: price }],
			SubscriberPrices: [
				{ CurrencyType: CurrencyType.RecCenterTokens, Price: subscriberPriceFor(price) },
			],
			IsFeatured: false,
			NewUntil: null,
			AvailableAt: row.CreatedAt ?? null,
			AvailableUntil: null,
			CanBeGifted: true,
			PurchasableItemId: row.PurchasableItemId,
		}
		return item
	})
	return [...items, ...additions]
}

/** Room-specific RRO shops whose themed inventory also belongs in the 2025 Watch store. */
const RRO_GENERAL_STOREFRONTS = [100, 101, 102, 103, 400, 500, 600] as const

/**
 * Stable identity for the thing a GiftDrop grants. Consumables take precedence because some old
 * captures also put a human sentence in AvatarItemDesc; treating that sentence as a wearable made
 * Root Beer and donuts appear twice under different purchase ids.
 */
function giftDropIdentity(drop: StoreGiftDrop): string | null {
	const consumable = drop.ConsumableItemDesc?.trim()
	if (consumable) return `consumable:${consumable}`
	const equipment = drop.EquipmentModificationGuid?.trim()
	if (equipment) return `equipment:${equipment}`
	const avatar = drop.AvatarItemDesc?.trim()
	return avatar ? `avatar:${avatar}` : null
}

/**
 * Add themed RRO shop items absent from the authentic 2025 Watch-store capture and catalog.
 *
 * Browsing and purchasing both pass through loadCachedStorefrontResponse, so the same synthetic
 * ids and token prices are used on both sides. The room-shop captures remain unchanged and keep
 * their activity-ticket prices; only their general-store copies are repriced in Rec Center tokens.
 */
async function withRroShopItems(c: Context<App>, items: StoreItem[]): Promise<StoreItem[]> {
	const identities = new Set(
		items
			.map(({ GiftDrop }) => giftDropIdentity(GiftDrop))
			.filter((id): id is string => id !== null)
	)
	const names = new Set(
		items
			.map(({ GiftDrop }) => GiftDrop.FriendlyName?.trim().toLowerCase())
			.filter((name): name is string => Boolean(name))
	)
	const usedIds = new Set(items.map(({ PurchasableItemId }) => PurchasableItemId))
	let nextId = 50_000
	const additions: StoreItem[] = []
	const storefronts = await Promise.all(
		RRO_GENERAL_STOREFRONTS.map(async (storefrontId) => {
			const response = await c.env.ASSETS.fetch(new URL(`/sf${storefrontId}.json`, c.req.url))
			return response.ok ? ((await response.json()) as Storefront) : null
		})
	)

	for (const storefront of storefronts) {
		if (!storefront || !Array.isArray(storefront.StoreItems)) continue
		for (const source of storefront.StoreItems) {
			const identity = giftDropIdentity(source.GiftDrop)
			const name = source.GiftDrop.FriendlyName?.trim().toLowerCase()
			if (identity === null || identities.has(identity) || (name && names.has(name))) continue
			while (usedIds.has(nextId)) nextId += 1
			const price = priceForRarity(source.GiftDrop.Rarity)
			additions.push({
				...source,
				GiftDrop: { ...source.GiftDrop, GiftDropId: nextId },
				PurchasableItemId: nextId,
				Prices: [{ CurrencyType: CurrencyType.RecCenterTokens, Price: price }],
				SubscriberPrices: [
					{ CurrencyType: CurrencyType.RecCenterTokens, Price: subscriberPriceFor(price) },
				],
			})
			identities.add(identity)
			if (name) names.add(name)
			usedIds.add(nextId)
			nextId += 1
		}
	}

	return additions.length === 0 ? items : [...items, ...additions]
}

interface StoreItem {
	GiftDrop: StoreGiftDrop
	Prices: StorePrice[]
	/**
	 * The subscriber price list, where the catalog has one (sf300's item 2263 lists 95 tokens
	 * in `Prices` and 85 in here). A subscriber's client renders and posts this as
	 * `RequestedPrice`, so checking their buy against `Prices` alone 409s it as "Price has
	 * changed". Treated as a FLOOR rather than the price to expect, because the client also
	 * posts the FULL price for items whose two lists agree (sf3's 2208, 150/150) — see
	 * {@link priceCheck}.
	 */
	SubscriberPrices?: StorePrice[] | null
	/** Optional listing metadata carried by current storefront snapshots. */
	NewUntil?: string | null
	AvailableAt?: string | null
	AvailableUntil?: string | null
	CanBeGifted?: boolean
	IsFeatured?: boolean
	PurchasableItemId: number
	Type?: number
	OnlyAvailableThroughCv2?: boolean
}

/**
 * The most Flux Rec+ can take off an item, in percent of the regular price.
 *
 * The client applies the discount ITSELF and posts the result as `RequestedPrice`, but it
 * does NOT apply it to everything: sf3's item 2208 is 150 tokens in both catalog lists and a
 * subscriber's client posts 150, while sf300's 2263 is 95/85 and posts 85. Only 144 of the
 * 1382 captured items carry a discounted `SubscriberPrices` at all, and whether the rest are
 * genuinely full price for a subscriber or were merely captured through a non-subscriber's
 * view isn't answerable from here. So the server doesn't predict the number: it accepts
 * anything from the regular price down to this much off (see {@link priceCheck}) and charges
 * what the client asked to pay. Deriving one exact subscriber price instead 409'd every buy
 * the client priced the other way.
 */
const SUBSCRIBER_DISCOUNT_PERCENT = 10

/** The lowest a subscriber's client can render an item whose regular price is `regular`. */
function subscriberFloor(regular: number): number {
	return Math.floor((regular * (100 - SUBSCRIBER_DISCOUNT_PERCENT)) / 100)
}

/**
 * The outcome of confirming a client's `RequestedPrice` against the catalog: the price to
 * actually charge, or why the line can't be sold.
 */
type PriceCheck =
	| { charge: number }
	/** The item isn't sold in the requested currency at all. */
	| 'no-currency'
	/** The catalog moved under a stale client, or the price was made up. */
	| 'mismatch'

/**
 * Confirms what the buyer's client rendered, and answers what to charge them.
 *
 * A non-subscriber pays the `Prices` entry, exactly. A subscriber pays whatever they asked to
 * pay within a BAND: the regular price at the top (their client posts it for items it doesn't
 * discount) down to the catalog's `SubscriberPrices` entry or
 * {@link SUBSCRIBER_DISCOUNT_PERCENT} off, whichever is lower.
 *
 * Charging `RequestedPrice` rather than a server-picked end of the band keeps the debit equal
 * to the price the buyer was shown. The floor is what bounds the discount: a modified client
 * can shave at most {@link SUBSCRIBER_DISCOUNT_PERCENT} off, and only while subscribed.
 */
function priceCheck(
	item: StoreItem,
	currencyType: number,
	subscriber: boolean,
	requestedPrice: unknown
): PriceCheck {
	const regular = item.Prices.find((p) => p.CurrencyType === currencyType)
	if (regular === undefined) return 'no-currency'
	if (!Number.isInteger(requestedPrice)) return 'mismatch'
	const requested = requestedPrice as number
	const salePercent = regular.StorefrontSaleData?.SalePercent ?? 0
	const finals = salePercent > 0 ? saleFinalPriceCandidates(regular.Price, salePercent) : [regular.Price]
	if (finals.includes(requested)) return { charge: requested }
	// Client may post the Price entry verbatim (pre-sale; sale pip is
	// display, server applies the sale). Accept it as confirmation but
	// charge the server final — never the pre-sale price. Also covers
	// small prices where the floored final equals pre-sale (10 @30%).
	if (salePercent > 0 && requested === regular.Price) {
		return { charge: salePrice(regular.Price, salePercent) }
	}
	if (!subscriber) return 'mismatch'
	const finalRegular = Math.min(...finals)
	const listed = item.SubscriberPrices?.find((p) => p.CurrencyType === currencyType)
	const listedSalePercent = listed?.StorefrontSaleData?.SalePercent ?? 0
	if (listed && listedSalePercent > 0 && requested === listed.Price) {
		return { charge: salePrice(listed.Price, listedSalePercent) }
	}
	const listedFinal = listed ? Math.min(...saleFinalPriceCandidates(listed.Price, listed.StorefrontSaleData?.SalePercent ?? 0)) : finalRegular
	const floor = Math.min(subscriberFloor(finalRegular), listedFinal)
	return requested >= floor && requested < finalRegular ? { charge: requested } : 'mismatch'
}

interface Storefront {
	StoreItems: StoreItem[]
}

/** The `Gift` block of a buyItem body — present when buying an item for another player. */
interface GiftRequest {
	ToPlayerId?: number
	Anonymous?: boolean
	Message?: string
	GiftContext?: number
}

/**
 * Storefront ids that are served ANOTHER storefront's catalog, because no capture of their
 * own exists yet. Placeholder: an alias here is a storefront this server hasn't got, not one
 * it has decided is a duplicate, so a line should come OUT again the moment `static/storefronts`
 * grows the real `sf{id}.json` — the alias silently wins over a file of that name.
 *
 * Resolved in {@link storefrontAssetPath} rather than at the route, so an aliased storefront
 * is aliased for BUYING too. Browsing and purchasing read the same catalog by id, and an
 * alias applied to only the browse side would show a page of items whose every purchase
 * 404s as "no such storefront".
 */
const STOREFRONT_ALIASES: Record<string, string> = {
	// Watch UI Store page requests "Storefront_Watch" — map it to the general store (sf3).
	Storefront_Watch: '3',
}

/**
 * Storefronts whose served file is not `sf{id}.json`, keyed by the id the
 * client asks for. `3` is the general store: `sf3-2026.json` holds every
 * sellable item and is the only general-store catalog served — the
 * legacy 2023 `sf3.json` is deleted, with no per-build selection.
 * Resolved in {@link storefrontAssetPath}, which BOTH the listing route
 * and {@link loadStorefront} go through, so browsing and buying always
 * read the same file.
 */
const STOREFRONT_FILE: Record<string, string> = {
	'3': 'sf3-2026',
}

// The March 2026 client logs AvatarParseException for these 52 CAI IDs while
// filtering the store. They came from a real Player.log after opening the store,
// not from guessed item ages.
const UNRENDERABLE_2026_AVATAR_IDS = new Set(unrenderable2026AvatarIds)

/**
 * The March 2026 client renders every avatar item as a custom avatar item (CAI): a gift box,
 * a store preview and the Backpack all read `CustomAvatarItemId` and log
 * "GetOutfitItemCustomAvatarItemId failed to find customAvatarItemId" (then "failed to load
 * item") when it is null. Legacy items in the captures carry the CAI they were migrated to under
 * `AvatarItemInfo.DownloadableAvatarItemId`; `2026-legacy-desc-to-cai.json` maps every legacy
 * `AvatarItemDesc` we serve to a CAI that exists in `2025-1-cai.json` (loaded into D1).
 */
const LEGACY_DESC_TO_CAI = legacyDescToCai as Record<string, string>
const KNOWN_CAI_IDS = new Set(Object.values(LEGACY_DESC_TO_CAI))

export function caiIdForDrop(drop: {
	CustomAvatarItemId?: string | null
	AvatarItemDesc?: string | null
	AvatarItemInfo?: { DownloadableAvatarItemId?: string | null } | null
} | null | undefined): string | null {
	if (!drop) return null
	if (typeof drop.CustomAvatarItemId === 'string' && drop.CustomAvatarItemId !== '')
		return drop.CustomAvatarItemId
	const dl = drop.AvatarItemInfo?.DownloadableAvatarItemId
	if (typeof dl === 'string' && KNOWN_CAI_IDS.has(dl.toLowerCase())) return dl.toLowerCase()
	const desc = drop.AvatarItemDesc
	if (typeof desc === 'string' && desc !== '') return LEGACY_DESC_TO_CAI[desc] ?? null
	return null
}

function with2026CustomAvatarItemIds(items: StoreItem[]): StoreItem[] {
	return items.map((item) => {
		const drop = item.GiftDrop
		if (!drop || drop.CustomAvatarItemId) return item
		const cai = caiIdForDrop(drop)
		return cai ? { ...item, GiftDrop: { ...drop, CustomAvatarItemId: cai } } : item
	})
}

function removeUnrenderable2026Items(items: StoreItem[]): StoreItem[] {
	return items.filter(({ GiftDrop: drop }) => {
		if (!drop) return true
		const ids = [drop.CustomAvatarItemId, drop.AvatarItemInfo?.DownloadableAvatarItemId]
		return !ids.some(
			(id) => typeof id === 'string' && UNRENDERABLE_2026_AVATAR_IDS.has(id.toLowerCase())
		)
	})
}

/** The captured Room Boost rows have the right ids and consumable descriptor,
 * but their token-price arrays are empty. Restore the published bundle prices
 * for the current client so they render in the store and can be purchased. */
function with2026RoomBoostPrices(items: StoreItem[]): StoreItem[] {
	const prices = new Map([
		[32322, 1500], // 3 boosts
		[32323, 4500], // 10 boosts
	])
	return items.map((item) => {
		const price = prices.get(item.PurchasableItemId)
		if (price === undefined || item.GiftDrop.ConsumableItemDesc !== 'wH7shWdU0E6xpw0d60ZdtA')
			return item
		return {
			...item,
			GiftDrop: {
				...item.GiftDrop,
				ThumbnailImageName: 'store/consumable-previews/room-boost.png',
			},
			Prices: [{ CurrencyType: CurrencyType.RecCenterTokens, Price: price }],
		}
	})
}

/**
 * The ASSETS path a storefront id reads from, following any
 * {@link STOREFRONT_ALIASES} / {@link STOREFRONT_FILE} entry. No caller
 * build is consulted: every caller gets the 2026 catalog.
 */
function storefrontAssetPath(id: string): string {
	const aliased = STOREFRONT_ALIASES[id] ?? id
	const file = STOREFRONT_FILE[aliased]
	return file !== undefined ? `/${file}.json` : `/sf${aliased}.json`
}

/**
 * Read a storefront catalog from the ASSETS binding — WHICH file depending on the caller's
 * build, see {@link storefrontAssetPath}. Null when there is no such storefront.
 *
 * Separate from {@link findStoreItem} so a caller resolving SEVERAL items from one
 * storefront reads (and parses) it once: sf3 alone is over a thousand items and the merged
 * sf3-2026 is four, and a bulk purchase carries up to `BULK_PURCHASE_CAP` lines.
 */
async function loadStorefront(
	c: Context<App>,
	storefrontType: number
): Promise<Storefront | null> {
	// The 2026 Rec Center live rotation: always-available food, potions,
	// films, KO icons, and the daily picks.
	if (storefrontType === 2) {
		const catalog = buildRecCenterStorefront() as unknown as Storefront
		const discount = await getStoreDiscountCached(c.env.DB)
		return Array.isArray(catalog.StoreItems)
			? {
					...catalog,
					StoreItems: applyPricePolicy(
						with2026CustomAvatarItemIds(
							removeUnrenderable2026Items(enrichWithThumbnails(catalog.StoreItems, true))
						),
						Date.now(),
						discount
					),
				}
			: null
	}
	const path = storefrontAssetPath(String(storefrontType))
	const response = await loadCachedStorefrontResponse(c, path)
	return response ? ((await response.json()) as Storefront) : null
}

/**
 * Cache variant for a storefront listing: every input the served catalog
 * varies by, as a memo key, plus the asset path/build needed to load it.
 * Null for the dynamic 2026 Rec Center storefront (type 2 on a 2026
 * build), whose daily rotation is generated per request and must not be
 * memoized. Identity is not an input: the catalog is the same for every
 * caller on the same build class, which is why bytes can be shared
 * in-isolate while the wire response stays `private`.
 */
async function storefrontCacheVariant(
	c: Context<App>,
	storefrontType: number
): Promise<{ key: string; path: string } | null> {
	// The dynamic 2026 Rec Center storefront (type 2) rotates daily and
	// must not be memoized.
	if (storefrontType === 2) return null
	const path = storefrontAssetPath(String(storefrontType))
	// The operator discount is a catalog input: its fingerprint is in the key
	// so setting/clearing a discount never serves pre-change bytes.
	const discount = await getStoreDiscountCached(c.env.DB)
	const key = [
		encodeURIComponent(c.env.SENTRY_RELEASE),
		path,
		'2026',
		isWeekendUtc() ? 'weekend' : 'weekday',
		encodeURIComponent(storeDiscountFingerprint(discount)),
	].join('/')
	return { key, path }
}

/**
 * Serialized full-catalog body for a listing, memoized in-isolate.
 * Skips the per-open `response.json()` parse + `c.json()` stringify of
 * the multi-megabyte catalog (see storefront-bytes.ts).
 */
async function loadStorefrontBody(
	c: Context<App>,
	variant: { key: string; path: string }
): Promise<string | null> {
	return storefrontBytes.getOrSet(`${variant.key}/full`, async () => {
		const response = await loadCachedStorefrontResponse(c, variant.path)
		return response ? await response.text() : null
	})
}

/**
 * Read and normalize a static storefront catalog through the Workers Cache API.
 * The 2025 main store is several megabytes and is requested repeatedly by the Watch
 * store and purchase routes. Cache the normalized JSON at the edge per deployed
 * release and catalog file so repeat opens do not reparse and re-enrich thousands
 * of items on every request. The short TTL also covers deployments that do not set
 * a release id (for example local preview builds).
 */
async function loadCachedStorefrontResponse(
	c: Context<App>,
	path: string
): Promise<Response | null> {
	const is2026Store = path === '/sf3-2026.json'
	// Every storefront (pop-up shops in RRO rooms included) drops the CAIs the 2026 client
	// cannot parse; shown, they render as the "Update your game" shirt.
	// Bump this segment when storefront enrichment changes so a deployment cannot keep
	// serving a cached pre-fix catalog under the same SENTRY_RELEASE value.
	const discount = await getStoreDiscountCached(c.env.DB)
	const cacheKey = new Request(
		new URL(
			`/__storefront-cache/v8/${encodeURIComponent(c.env.SENTRY_RELEASE)}/2026/${isWeekendUtc() ? 'weekend' : 'weekday'}/${encodeURIComponent(storeDiscountFingerprint(discount))}/${encodeURIComponent(path)}`,
			c.req.url
		),
		{ method: 'GET' }
	)
	const cache = typeof caches === 'undefined' ? null : caches.default
	if (cache) {
		try {
			const cached = await cache.match(cacheKey)
			if (cached) return cached
		} catch {
			// Cache failures must never make the store unavailable; fall through to ASSETS.
		}
	}

	const res = await c.env.ASSETS.fetch(new URL(path, c.req.url))
	if (!res.ok) return null
	const catalog = (await res.json()) as Storefront
	// Re-price potion/film items stuck in dead activity currencies so the
	// purchase path sees the same token prices the listing routes serve.
	if (Array.isArray(catalog.StoreItems)) {
		catalog.StoreItems = repriceDeadCurrencyItems(catalog.StoreItems)
		if (is2026Store) catalog.StoreItems = with2026RoomBoostPrices(catalog.StoreItems)
		if (path === '/sf3-2026.json') {
			catalog.StoreItems = withCatalogWearables(catalog.StoreItems)
			catalog.StoreItems = await withRroShopItems(c, catalog.StoreItems)
		}
		// Same enrichment the listing routes apply (thumbnails + real catalog descs),
		// so what is bought is what was browsed and the grant keys the inventory row
		// by the catalog's AvatarItemDesc.
		catalog.StoreItems = enrichWithThumbnails(catalog.StoreItems, true)
		if (path === '/sf3-2026.json') {
			catalog.StoreItems = withFiveStarUniqueBox(catalog.StoreItems)
		}
		catalog.StoreItems = with2026CustomAvatarItemIds(
			removeUnrenderable2026Items(catalog.StoreItems)
		)
		// Price policy last, so every enrichment above (boost packs, RRO items,
		// catalog wearables) is cut/saled the same way browse and buy see it.
		catalog.StoreItems = applyPricePolicy(catalog.StoreItems, Date.now(), discount)
	}
	const response = new Response(JSON.stringify(catalog), {
		headers: {
			// Internal Cache API entry only: this response is parsed or
			// served as bytes by the listing route, which sets its own
			// private wire headers. The synthetic key already encodes
			// release/build-class/weekend/path, so the entry itself must
			// be storable — `private` + `Vary: Authorization` here could
			// make cache.put/match silently never hit, re-running ASSETS
			// + enrichment (incl. D1) on every store open.
			// v88: 300s, not 60 — at 60s the entry expired between store
			// opens and the next opener paid ASSETS fetch + multi-MB parse
			// + enrichment (incl. D1) synchronously. The key already encodes
			// release/build-class/weekend, so only RRO shop-item edits lag,
			// by at most five minutes.
			'Cache-Control': 'public, max-age=0, s-maxage=300',
			'Content-Type': 'application/json; charset=utf-8',
		},
	})
	if (cache) {
		try {
			c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()))
		} catch {
			// Cache failures must never make the store unavailable; the request still succeeds.
		}
	}
	return response
}

function recCenterFallbackItems(
	discount?: Awaited<ReturnType<typeof getStoreDiscountCached>>
): StoreItem[] {
	// Buy-by-id fallback only: keep the consumables the clothing storefront no
	// longer lists, so a food-court purchase naming storefront 2 still resolves.
	const catalog = buildRecCenterStorefront(Date.now(), {
		includeConsumables: true,
	}) as unknown as Storefront
	return Array.isArray(catalog.StoreItems)
		? applyPricePolicy(enrichWithThumbnails(catalog.StoreItems, true), Date.now(), discount)
		: []
}

/**
 * Look up a store item by (storefront type, purchasable item id), reading the catalog
 * from the ASSETS binding (`sf{type}.json`). Returns null when there is no such
 * storefront or no item with that id in it.
 */
async function findStoreItem(
	c: Context<App>,
	storefrontType: number,
	purchasableItemId: number
): Promise<StoreItem | null> {
	const storefront = await loadStorefront(c, storefrontType)
	const item =
		storefront?.StoreItems.find((it) => it.PurchasableItemId === purchasableItemId) ?? null
	if (item !== null || storefrontType !== 2) return item
	return (
		recCenterFallbackItems(await getStoreDiscountCached(c.env.DB)).find(
			(it) => it.PurchasableItemId === purchasableItemId
		) ?? null
	)
}

/**
 * How one item may be bought, as `POST /api/items/purchaseInfos` answers it. The store row
 * holds ids only, so everything a price tag needs comes from here.
 *
 * `ItemId` re-uses the request's reference verbatim — camelCase members under a PascalCase
 * key. It reads like a mistake and is not one: the client's decoder names the members that
 * way on both legs, and PascalCasing them here loses the id.
 *
 * `PurchaseMethodId` names WHICH listing sells the item, and is a tagged union of the two
 * kinds of id a listing can have: `Type` 1 carries a `Guid` (a UGC item, keyed by its own
 * guid) and leaves `NumberId` null; a storefront's numbered `PurchasableItemId` would be the
 * other side. Nothing here sells anything under a second listing, so the guid is the item's own.
 */
interface ItemPurchaseInfo {
	ItemId: { itemType: number; itemId: string }
	PurchaseMethodId: { Type: number; NumberId: number | null; Guid: string | null }
	Prices: Array<{
		CurrencyType: number
		Price: number
		StorefrontSaleData: {
			SalePercent: number
			SaleStartDate: string | null
			SaleEndDate: string | null
		} | null
	}>
	NewUntil: string | null
	AvailableAt: string | null
	AvailableUntil: string | null
	CanBeGifted: boolean
	CanApplySubscriberDiscount: boolean
	SubscribersOnly: boolean
	IsFeatured: boolean
}

/** The `PurchaseMethodId.Type` that carries a `Guid` rather than a `NumberId`. */
const PURCHASE_METHOD_TYPE_GUID = 1

/**
 * The purchase-info projection of a custom avatar item.
 *
 * The price is in `RecCenterTokens` because that is what a UGC item costs: the creation UI's
 * floor (`api`'s `/api/customAvatarItems/v1/minPriceForPublicItem`) is a token price, and the
 * `price` column it writes is the same number. It must NOT be a room currency — those are
 * scoped to a room this endpoint knows nothing about, and the client holds no balance to pay
 * one with, so the item would draw a price it can never meet.
 *
 * The rest is what the row can honestly say:
 *  - `AvailableAt` is the item's creation — the moment it began being sellable. There is no
 *    scheduled listing here, so `AvailableUntil` is null: on sale until the creator pulls it.
 *  - `NewUntil` is null rather than derived from `CreatedAt`: nothing has ever defined how long
 *    “new” lasts here, and guessing draws the pip on items that are not.
 *  - `StorefrontSaleData` is a zero-percent sale rather than null: a
 *    present-but-empty sale is the shape the client reads. It must NOT carry
 *    the operator percent — the price beside it is already discounted, and
 *    the client applies SalePercent itself, so stamping it double-discounted
 *    and bulkpurchase rejected every discounted custom item (Dec 31, 2026).
 *  - `SubscribersOnly`/`CanApplySubscriberDiscount` are false: subscriber pricing is a
 *    storefront-catalog feature (`sf{N}.json`'s `SubscriberPrices`) and no UGC item has one.
 *  - `IsFeatured` is the row's own flag, the same one the featured feed reads.
 *
 * `CanBeGifted` is true and the bulk-purchase path honours it (Dec 31, 2026): a guid line
 * carrying a `Gift` block grants the item to the recipient, boxes it, and pushes the
 * arrival notification, exactly like a catalog gift.
 */
function toItemPurchaseInfo(
	item: CustomAvatarItem,
	discount?: StoreDiscount | null
): ItemPurchaseInfo {
	const sale = customItemSalePrice(item.Price, discount)
	return {
		ItemId: { itemType: UGC_ITEM_TYPE_CUSTOM_AVATAR_ITEM, itemId: item.CustomAvatarItemId },
		PurchaseMethodId: {
			Type: PURCHASE_METHOD_TYPE_GUID,
			NumberId: null,
			Guid: item.CustomAvatarItemId,
		},
		Prices: [
			{
				CurrencyType: CurrencyType.RecCenterTokens,
				Price: item.Price,
				StorefrontSaleData: {
					SalePercent: sale.salePercent,
					SaleStartDate: sale.saleStartDate,
					SaleEndDate: sale.saleEndDate,
				},
			},
		],
		NewUntil: null,
		AvailableAt: item.CreatedAt,
		AvailableUntil: null,
		CanBeGifted: true,
		CanApplySubscriberDiscount: false,
		SubscribersOnly: false,
		IsFeatured: item.IsFeatured,
	}
}

function toStorefrontItemPurchaseInfo(
	item: StoreItem,
	itemId: { itemType: number; itemId: string }
): ItemPurchaseInfo {
	const canApplySubscriberDiscount = (item.SubscriberPrices ?? []).some((subscriber) =>
		item.Prices.some(
			(regular) =>
				regular.CurrencyType === subscriber.CurrencyType && subscriber.Price < regular.Price
		)
	)
	return {
		ItemId: itemId,
		PurchaseMethodId: {
			Type: 0,
			NumberId: item.PurchasableItemId,
			Guid: null,
		},
		// applyPricePolicy already discounted Price and nulled the sale stamp
		// (the client applies SalePercent itself — stamping the reduced price
		// double-discounted and broke purchases); carry that through as-is.
		Prices: item.Prices.map((price) => ({
			CurrencyType: price.CurrencyType,
			Price: price.Price,
			StorefrontSaleData: price.StorefrontSaleData ?? null,
		})),
		NewUntil: item.NewUntil ?? null,
		AvailableAt: item.AvailableAt ?? null,
		AvailableUntil: item.AvailableUntil ?? null,
		// All items/clothing are giftable (see applyPricePolicy); never echo a
		// capture's missing/false flag back as a hidden gift button.
		CanBeGifted: true,
		CanApplySubscriberDiscount: canApplySubscriberDiscount,
		SubscribersOnly: item.GiftDrop.SubscribersOnly ?? false,
		IsFeatured: item.IsFeatured ?? false,
	}
}

/** Build the owned avatar-item DTO granted into the buyer's inventory from a gift-drop. */
function toAvatarItem(giftDrop: StoreGiftDrop): AvatarItem {
	return {
		AvatarItemType: giftDrop.AvatarItemType,
		AvatarItemDesc: giftDrop.AvatarItemDesc,
		PlatformMask: -1,
		FriendlyName: giftDrop.FriendlyName,
		Tooltip: giftDrop.Tooltip ?? '',
		Rarity: giftDrop.Rarity,
	}
}

/** Build the owned equipment DTO granted into the buyer's inventory from a gift-drop. */
function toEquipment(giftDrop: StoreGiftDrop): Equipment {
	return {
		ModificationGuid: giftDrop.EquipmentModificationGuid,
		PrefabName: giftDrop.EquipmentPrefabName,
		FriendlyName: giftDrop.FriendlyName,
		Tooltip: giftDrop.Tooltip ?? '',
		Rarity: giftDrop.Rarity,
		PlatformMask: -1,
		Favorited: false,
	}
}

/** Quantity of a consumable granted per purchase — our storefront catalogs don't specify one. */
const CONSUMABLE_GRANT_COUNT = 1

/** The "Coach" system account — the sender a self-buy or anonymous gift is attributed to. */
const COACH_ACCOUNT_ID = 1

/** What a box says when the buyer wrote nothing — a self-purchase, or a gift sent bare. */
const DEFAULT_GIFT_MESSAGE = 'A gift for you <3'

/**
 * The most a gift note may carry — the same 150 the client's own input field stops typing at,
 * so a longer one is a client that ignored its own limit rather than a longer note.
 */
const MAX_GIFT_MESSAGE_LENGTH = 150

/**
 * The note a gift box carries: capped at {@link MAX_GIFT_MESSAGE_LENGTH}, then masked the way
 * every other string a player typed is.
 *
 * The buyer writes this and someone ELSE reads it — off the box, out of the hub frame, and
 * for as long as the box goes unopened — so a gift is a way to put text in front of a player
 * who never chose to hear from you. That is why both rules are re-applied here: nothing
 * obliges a client to have called `POST /api/sanitize/v1` first, or to have honoured its own
 * character limit, and this is the last point before the note is stored. `chat` censors its
 * messages again for the same reason.
 *
 * Trimming and masking (rather than refusing) matches the rest of this server: the purchase
 * goes through, the swear comes out as asterisks, the overrun is dropped, and the buyer is
 * never told their gift was rejected. Blocked characters are deliberately left alone, as in
 * chat — a note is emoji-carrying text, and stripping format characters would break the
 * joiners inside a multi-person emoji.
 *
 * The cap is applied FIRST so what gets filtered is what gets stored: cutting a word in half
 * can leave a swear where there wasn't one ("assassin" ending as "ass"), and cutting after
 * the mask would leave a half-masked word instead. Both counts are UTF-16 units, as the
 * client's are — a trailing lone surrogate is dropped rather than stored as half a character.
 */
function giftMessage(gift: GiftRequest | null): string {
	if (typeof gift?.Message !== 'string') return DEFAULT_GIFT_MESSAGE
	return censorSwears(truncateGiftMessage(gift.Message))
}

/** `message` cut to the cap, never through the middle of a surrogate pair. */
function truncateGiftMessage(message: string): string {
	if (message.length <= MAX_GIFT_MESSAGE_LENGTH) return message
	const cut = message.slice(0, MAX_GIFT_MESSAGE_LENGTH)
	const last = cut.charCodeAt(cut.length - 1)
	// A high surrogate at the end lost its partner to the cut, and alone it is not a
	// character at all — the client would draw the replacement glyph for it.
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

/**
 * Build the stored gift-box content (the client's rendered "gift box") from a resolved
 * gift-drop.
 *
 * `fromPlayerId` and `giftContext` are stamped on because the box outlives the request that
 * made it: a gift's receiver may well be offline and meets it in `GET /api/avatar/v2/gifts`,
 * with nothing but the row to say who sent it or why. They default to Coach and the drop's
 * own context — a box the server handed over on nobody's behalf.
 *
 * The box carries everything it needs to grant itself when it is opened
 * (`GrantOnOpen`): the exact avatar-item / equipment rows to insert and the consumable
 * (desc + count) to stack. Nothing is granted here — opening does that, exactly once.
 */
function toGiftContent(
	giftDrop: StoreGiftDrop,
	message: string,
	consumableCount: number,
	grantedAvatarItem: GrantedGiftAvatarItem | null,
	grantedEquipment: GrantedGiftEquipment | null,
	fromPlayerId = COACH_ACCOUNT_ID,
	giftContext: number | null = null
): GiftContent {
	return {
		FromPlayerId: fromPlayerId,
		GiftContext: giftContext ?? giftDrop.Context,
		GrantOnOpen: true,
		GrantedAvatarItem: grantedAvatarItem,
		GrantedEquipment: grantedEquipment,
		ConsumableItemDesc: giftDrop.ConsumableItemDesc,
		...consumablePreviewFor(giftDrop.ConsumableItemDesc),
		ConsumableCount: consumableCount,
		AvatarItemDesc: giftDrop.AvatarItemDesc,
		AvatarItemType: giftDrop.AvatarItemType,
		CurrencyType: giftDrop.CurrencyType,
		Currency: giftDrop.Currency,
		Xp: giftDrop.Xp ?? 0,
		PackageType: 0,
		Message: message,
		EquipmentPrefabName: giftDrop.EquipmentPrefabName,
		EquipmentModificationGuid: giftDrop.EquipmentModificationGuid,
		GiftRarity: giftDrop.Rarity,
		CustomAvatarItemId: caiIdForDrop(giftDrop),
		Platform: -1,
		PlatformsToSpawnOn: -1,
		BalanceType: null,
	}
}

/**
 * Push a GiftPackageReceivedImmediate notification for a gift box the player didn't ask
 * for, mirroring the reference's
 * `HubSendToPlayer(accountID, NotifFrame(GiftPackageReceivedImmediate, {...}))` — the
 * client pops the "you got something" panel from it instead of waiting for the next read of
 * `GET /api/avatar/v2/gifts`.
 *
 * The payload is the reference's field-for-field: the stored box's contents plus its `Id`,
 * a `FromGiftDropId` of 0 (the reference never populates it either) and the
 * platform/balance constants. `Xp` is the drop's, so a game reward's box announces the XP it
 * paid; `Level` is 0, since nothing levels a player up yet.
 *
 * "Immediate" (31) rather than GiftPackageReceived (30) is what the reference sends for a
 * box handed over by the server: a purchase gifted to another player, an admin token grant,
 * a report reward. This is the same case — the player is being handed a box they never
 * clicked for. Best-effort: a hub failure is logged and swallowed, since the gift itself is
 * already granted and stored.
 */
async function pushGiftReceived(
	c: Context<App>,
	accountId: number,
	gift: GrantedGift,
	message: string,
	fromPlayerId: number,
	giftContext: number | null = null
): Promise<void> {
	const payload = {
		Id: gift.id,
		FromGiftDropId: 0,
		FromPlayerId: fromPlayerId,
		ConsumableItemDesc: gift.drop.ConsumableItemDesc,
		...consumablePreviewFor(gift.drop.ConsumableItemDesc),
		AvatarItemDesc: gift.drop.AvatarItemDesc,
		AvatarItemType: gift.drop.AvatarItemType ?? 0,
		EquipmentPrefabName: gift.drop.EquipmentPrefabName,
		EquipmentModificationGuid: gift.drop.EquipmentModificationGuid,
		CurrencyType: gift.drop.CurrencyType,
		Currency: gift.drop.Currency,
		Xp: gift.drop.Xp ?? 0,
		Level: 0,
		Platform: -1,
		PlatformsToSpawnOn: -1,
		BalanceType: ALL_PLATFORMS,
		PackageType: 0,
		CustomAvatarItemId: caiIdForDrop(gift.drop),
		GiftContext: giftContext ?? gift.drop.Context,
		GiftRarity: gift.drop.Rarity,
		Message: message,
	}
	try {
		// Econ calls the hub directly, so it needs the same reset retry used by the notify
		// worker's internal endpoint. A reset aborts the RPC before its durable write/send;
		// retries use a fresh stub and prevent an already-persisted box losing its arrival.
		let lastError: unknown
		for (let attempt = 0; attempt <= GIFT_NOTIFICATION_HUB_RETRIES; attempt++) {
			try {
				await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
					accountId,
					NotificationType.GiftPackageReceivedImmediate,
					payload
				)
				return
			} catch (err) {
				if (!isRetryableGiftNotificationError(err)) throw err
				lastError = err
				logger.warn('gift-arrival notification hub reset, retrying', {
					accountId,
					giftId: gift.id,
					attempt: attempt + 1,
					of: GIFT_NOTIFICATION_HUB_RETRIES + 1,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
		throw lastError
	} catch (err) {
		logger.error('failed to push GiftPackageReceivedImmediate notification', {
			accountId,
			giftId: gift.id,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Push a PlayerProgressionLevelUpdate so the client's level bar moves when XP lands, instead
 * of waiting for its next progression read. `XP` is the progress into the current level (the
 * ladder spends the rest on the level-ups), which is what the bar draws against the
 * `LevelProgressionMaps` the client is served.
 *
 * Best-effort: the XP is already banked, so a hub failure costs a bar animation, not the
 * reward.
 */
async function pushProgressionUpdate(
	c: Context<App>,
	accountId: number,
	progression: Progression
): Promise<void> {
	try {
		await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE).notifyPlayer(
			accountId,
			NotificationType.PlayerProgressionLevelUpdate,
			{ PlayerId: progression.PlayerId, Level: progression.Level, XP: progression.XP }
		)
	} catch (err) {
		logger.error('failed to push PlayerProgressionLevelUpdate notification', {
			accountId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * The catalog a query drop rolls from: sf3, the general store. It is the only catalog with
 * a real pool at every rarity (1161 items against 8–40 in the themed ones), it's where the
 * "Random box" family itself sells, and a box promising "a random 4-star item" plainly
 * means the whole item universe rather than whichever seasonal shelf it was bought from.
 */
const ROLL_STOREFRONT_TYPE = 3

/**
 * Every item a roll or a weekly gift may draw, or `[]` if it can't be read (a roll then yields
 * nothing).
 *
 * The storefront PLUS every equipment skin, which no storefront sells: skins are awarded from
 * weekly challenges rather than bought, so they were taken out of sf3 — and the weekly gift pool
 * is exactly the equipment in this list, which would otherwise be empty. They come from the
 * `catalog` table, whose skins are the same rows `static/db/skins.json` holds.
 *
 * Being in this list does NOT make an item purchasable. `findStoreItem` and the bulk bag resolve
 * a purchase against the storefront file, never against this.
 */
async function loadRollCatalog(c: Context<App>): Promise<StoreItem[]> {
	const storefront = await loadStorefront(c, ROLL_STOREFRONT_TYPE)
	const { results } = await c.env.DB.prepare(
		`SELECT * FROM catalog WHERE kind = ?1 AND catalog_id IS NOT NULL`
	)
		.bind(CatalogKind.Skin)
		.all<CatalogRow>()
	return [...(storefront?.StoreItems ?? []), ...results.map(toSkinStoreItem)]
}

/**
 * One catalog skin as a STORE ITEM, so the roll catalog and the weekly gift pool can read it the
 * same way they read a storefront entry.
 *
 * Keyed the way a gift-drop keys equipment (`EquipmentPrefabName` + `EquipmentModificationGuid`)
 * rather than as an avatar item — that guid is what marks an entry as equipment, and what the
 * gift pool filters on. Priced at zero: nothing sells these, and a price here would be a number
 * no surface ever shows.
 */
function toSkinStoreItem(row: CatalogRow): StoreItem {
	return {
		GiftDrop: {
			FriendlyName: row.friendly_name,
			Tooltip: row.tooltip ?? '',
			ConsumableItemDesc: '',
			AvatarItemDesc: '',
			AvatarItemType: 0,
			EquipmentPrefabName: row.prefab_name ?? '',
			EquipmentModificationGuid: row.item_key,
			Rarity: row.rarity,
			Context: 0,
			Currency: 0,
			CurrencyType: 0,
		},
		Prices: [],
		PurchasableItemId: row.catalog_id as number,
	}
}

/**
 * Equipment prefabs a weekly gift is never drawn from, matched on the prefix of
 * `EquipmentPrefabName`.
 *
 * `[Sandbox_D4]` … `[Sandbox_D20]` are the sandbox dice — 24 skins across six prefabs, a sixth
 * of the whole pool. Theming a week on "Sandbox D8 (Pewter)" spends the week's headline reward
 * on a die recolour, so they are excluded and the pool is the 248 that remain.
 */
const WEEKLY_GIFT_EXCLUDED_PREFABS = ['[Sandbox_']

/**
 * The equipment a weekly challenge gift can be drawn from: every roll-catalog item carrying an
 * `EquipmentModificationGuid`, less {@link WEEKLY_GIFT_EXCLUDED_PREFABS}. Weekly rewards are
 * equipment — the captured rotation's is a camera skin — and that guid is exactly what marks an
 * entry as equipment.
 *
 * The pool comes from the catalog's SKINS now rather than from sf3, which no longer sells
 * equipment at all: skins are awarded here, not bought. See {@link loadRollCatalog}.
 *
 * `GiftDropId` comes off `PurchasableItemId`, which for a skin is its `catalog_id`.
 */
function toEquipmentGiftPool(catalog: StoreItem[]): EquipmentGift[] {
	return catalog
		.filter(
			(item) =>
				item.GiftDrop.EquipmentModificationGuid !== '' &&
				!WEEKLY_GIFT_EXCLUDED_PREFABS.some((prefix) =>
					item.GiftDrop.EquipmentPrefabName.startsWith(prefix)
				)
		)
		.map((item) => ({
			GiftDropId: item.PurchasableItemId,
			EquipmentPrefabName: item.GiftDrop.EquipmentPrefabName,
			EquipmentModificationGuid: item.GiftDrop.EquipmentModificationGuid,
			Rarity: item.GiftDrop.Rarity,
			// Carried so the rotation can theme the week on the item it rolled; the grant path
			// resolves the same name from this entry when it hands the item over.
			FriendlyName: item.GiftDrop.FriendlyName,
		}))
}

/**
 * The same pool, memoised for the life of the isolate. `getCurrent` needs it on every call
 * just to show the week's reward, and sf3 is a megabyte and a half of JSON to fetch and parse
 * — but it is a bundled asset, so it cannot change under a running isolate and a deploy
 * builds new ones. A failed read is deliberately NOT cached: it would pin an empty pool (and
 * so the static fallback gift) until the next deploy.
 */
let cachedGiftPool: EquipmentGift[] | null = null
async function loadEquipmentGiftPool(c: Context<App>): Promise<EquipmentGift[]> {
	if (cachedGiftPool !== null) return cachedGiftPool
	const pool = toEquipmentGiftPool(await loadRollCatalog(c))
	if (pool.length > 0) cachedGiftPool = pool
	return pool
}

/**
 * Whether the player already owns what a drop carries — the question a query drop's "an
 * item that you don't have" turns on, and the one that decides whether the weekly gift
 * hands over its item or rolls the fallback box instead.
 *
 * Ownership is boolean for avatar items and equipment, which is what makes "already have
 * it" meaningful. A drop carrying neither (a consumable, a currency drop, an empty query
 * box) counts as owned: there is nothing ownable to hand over, so callers offering a
 * fallback should take it.
 */
async function ownsGiftDrop(
	db: D1Database,
	accountId: number,
	giftDrop: StoreGiftDrop
): Promise<boolean> {
	if (typeof giftDrop.AvatarItemDesc === 'string' && giftDrop.AvatarItemDesc !== '') {
		const owned = await getInventory(db, accountId)
		return owned.some((item) => item.AvatarItemDesc === giftDrop.AvatarItemDesc)
	}
	if (
		typeof giftDrop.EquipmentModificationGuid === 'string' &&
		giftDrop.EquipmentModificationGuid !== ''
	) {
		const owned = await getEquipment(db, accountId)
		return owned.some((eq) => eq.ModificationGuid === giftDrop.EquipmentModificationGuid)
	}
	return true
}

/**
 * buyItem idempotency for owned-once drops (avatar items / equipment skins).
 *
 * A purchase whose response is lost (connection reset after the debit landed —
 * observed live 2027-01-02) invites a client retry, and buyItem used to charge
 * again for the same item: the grant upserts, so the player paid twice for one
 * row. The guard is two layers, both checked BEFORE any debit:
 *
 *  1. Ownership: the receiver already owns the item, has it sitting in an
 *     unopened gift box, or it is a default item everyone owns — refuse 409
 *     "Already owned", charge nothing. This covers every sequential retry and
 *     every re-buy of an item bought before this guard existed.
 *  2. An atomic claim row (`buy_item_claim`, one per receiver+item) inserted
 *     with INSERT OR IGNORE before charging, so two CONCURRENT duplicates
 *     cannot both pass layer 1: exactly one insert wins, the loser is refused
 *     uncharged. The claim is released if the debit then fails (insufficient
 *     balance), so earning tokens and retrying still works; it is kept once
 *     paid, which is correct while the item is owned-once and no path removes
 *     it from an inventory or expires its box.
 *
 * Consumables stack and query boxes roll a random prize, so neither is
 * claimed — re-buying those is legitimate and unchanged. A drop carrying a
 * consumable alongside an avatar/equipment field is likewise left alone:
 * refusing it would break a stacking purchase to protect a field the grant
 * may not even be about.
 */
function buyItemClaimKey(receiverId: number, giftDrop: StoreGiftDrop): string | null {
	if (giftDrop.IsQuery === true) return null
	if (typeof giftDrop.ConsumableItemDesc === 'string' && giftDrop.ConsumableItemDesc !== '') {
		return null
	}
	if (typeof giftDrop.AvatarItemDesc === 'string' && giftDrop.AvatarItemDesc !== '') {
		return `${receiverId}:avatar:${giftDrop.AvatarItemDesc}`
	}
	if (
		typeof giftDrop.EquipmentModificationGuid === 'string' &&
		giftDrop.EquipmentModificationGuid !== ''
	) {
		return `${receiverId}:equipment:${giftDrop.EquipmentModificationGuid}`
	}
	return null
}

// Once per isolate; failure clears the memo so the next call retries (the
// creator-support / store-discount lazy-DDL pattern on the shared D1).
let buyItemClaimTableReady: Promise<void> | null = null

function ensureBuyItemClaimTable(db: D1Database): Promise<void> {
	if (buyItemClaimTableReady === null) {
		buyItemClaimTableReady = db
			.prepare(
				`CREATE TABLE IF NOT EXISTS buy_item_claim (
					claim_key TEXT PRIMARY KEY,
					buyer_id INTEGER NOT NULL,
					receiver_id INTEGER NOT NULL,
					created_at TEXT NOT NULL
				)`
			)
			.run()
			.then(() => undefined)
			.catch((err: unknown) => {
				buyItemClaimTableReady = null
				throw err
			})
	}
	return buyItemClaimTableReady
}

/**
 * Claim an owned-once buyItem drop for its receiver, or report it already
 * had. Returns the claim key when this call won the claim (release it if the
 * debit fails), `null` when the drop is not owned-once (no guard applies),
 * and `'already-owned'` when the receiver already owns / is already getting
 * the item and the purchase must be refused uncharged.
 */
async function claimBuyItemDrop(
	db: D1Database,
	buyerId: number,
	receiverId: number,
	giftDrop: StoreGiftDrop
): Promise<string | null | 'already-owned'> {
	const claimKey = buyItemClaimKey(receiverId, giftDrop)
	if (claimKey === null) return null
	// Default items are owned by everyone (see DEFAULT_OWNED_DESCS below);
	// selling one back to its owner is the same double-charge.
	if (
		typeof giftDrop.AvatarItemDesc === 'string' &&
		DEFAULT_OWNED_DESCS.has(giftDrop.AvatarItemDesc)
	) {
		return 'already-owned'
	}
	if (await ownsGiftDrop(db, receiverId, giftDrop)) return 'already-owned'
	// Bought but not yet opened: the item is the receiver's already, it just
	// has not landed in the inventory table — the exact state a lost-response
	// retry arrives in.
	const pending = await getPendingGifts(db, receiverId)
	const inPendingBox = pending.some(
		(box) =>
			(typeof giftDrop.AvatarItemDesc === 'string' &&
				giftDrop.AvatarItemDesc !== '' &&
				box.AvatarItemDesc === giftDrop.AvatarItemDesc) ||
			(typeof giftDrop.EquipmentModificationGuid === 'string' &&
				giftDrop.EquipmentModificationGuid !== '' &&
				box.EquipmentModificationGuid === giftDrop.EquipmentModificationGuid)
	)
	if (inPendingBox) return 'already-owned'
	await ensureBuyItemClaimTable(db)
	const inserted = await db
		.prepare(
			'INSERT OR IGNORE INTO buy_item_claim (claim_key, buyer_id, receiver_id, created_at) VALUES (?1, ?2, ?3, ?4)'
		)
		.bind(claimKey, buyerId, receiverId, new Date().toISOString())
		.run()
	return (inserted.meta?.changes ?? 0) > 0 ? claimKey : 'already-owned'
}

/** Release a claim whose debit failed, so a later retry can buy the item. */
async function releaseBuyItemClaim(db: D1Database, claimKey: string): Promise<void> {
	await db.prepare('DELETE FROM buy_item_claim WHERE claim_key = ?1').bind(claimKey).run()
}

/** How a query drop is rolled — what it may land on, and whose catalog copy to use. */
interface RollOptions {
	/**
	 * Restrict the roll to avatar items, leaving equipment skins out of the pool. Off by
	 * default: a bought box says "a random item", and the catalog's own boxes mean both.
	 */
	avatarItemsOnly?: boolean
	/**
	 * The roll catalog, when the caller has already read it — it's the big one (sf3), and a
	 * caller granting several boxes at once shouldn't re-read it per box.
	 */
	rollCatalog?: StoreItem[]
}

/**
 * Roll a query drop: pick, uniformly at random, one item of `rarity` from the roll catalog
 * that the player doesn't already own. Returns null when the pool is empty — an unreadable
 * catalog, a rarity nothing is published at, or a player who owns every item of that tier.
 *
 * The pool is deliberately narrow. Other query drops are excluded (a box that rolls a box
 * would either loop or hand over an unopenable one), and so is everything that isn't an
 * avatar item or a piece of equipment: "an item you don't have" only means anything for
 * things owned once, and consumables stack, so a consumable would be rollable forever and
 * would crowd out the real prizes.
 *
 * `avatarItemsOnly` narrows it further to things worn on the avatar, leaving equipment
 * skins out — a level-up prize should be something the player can see on themselves, not a
 * skin for a weapon they may not own. It also skips the equipment read entirely, since
 * nothing in the pool can match it.
 */
async function rollQueryDrop(
	c: Context<App>,
	accountId: number,
	rarity: number,
	options: RollOptions = {}
): Promise<StoreGiftDrop | null> {
	const [catalog, ownedItems, ownedEquipment, pending] = await Promise.all([
		options.rollCatalog ?? loadRollCatalog(c),
		getInventory(c.env.DB, accountId),
		options.avatarItemsOnly === true ? [] : getEquipment(c.env.DB, accountId),
		getPendingGifts(c.env.DB, accountId),
	])
	const haveItem = new Set(ownedItems.map((item) => item.AvatarItemDesc))
	const haveEquipment = new Set(ownedEquipment.map((eq) => eq.ModificationGuid))
	// A prize sitting in an unopened box counts as had: the box grants it on open, so
	// rolling it again would hand the player a duplicate of something they already won.
	for (const box of pending) {
		if (typeof box.AvatarItemDesc === 'string' && box.AvatarItemDesc !== '') {
			haveItem.add(box.AvatarItemDesc)
		}
		if (typeof box.EquipmentModificationGuid === 'string' && box.EquipmentModificationGuid !== '') {
			haveEquipment.add(box.EquipmentModificationGuid)
		}
	}
	const pool = catalog.filter(({ GiftDrop: drop }) => {
		if (drop.IsQuery === true || drop.Rarity !== rarity) return false
		if (typeof drop.AvatarItemDesc === 'string' && drop.AvatarItemDesc !== '') {
			return !haveItem.has(drop.AvatarItemDesc)
		}
		if (options.avatarItemsOnly === true) return false
		if (
			typeof drop.EquipmentModificationGuid === 'string' &&
			drop.EquipmentModificationGuid !== ''
		) {
			return !haveEquipment.has(drop.EquipmentModificationGuid)
		}
		return false
	})
	const rolled = pool[Math.floor(Math.random() * pool.length)]
	return rolled?.GiftDrop ?? null
}

/**
 * A gift box that was just created, and the drop it ended up holding. The drop is the
 * RESOLVED one — what a query drop rolled, not the box that promised it — so a caller
 * announcing the gift names the item the player actually won.
 *
 * `id` is 0 when no box was created (`skipGiftBox`) — the drop was still granted.
 */
interface GrantedGift {
	id: number
	drop: StoreGiftDrop
}

/** How a drop is handed over: how a query one rolls, plus how it is wrapped. */
interface GrantOptions extends RollOptions {
	/**
	 * How many of the drop to hand over in ONE box — a bulk line's `DuplicateItemCount`.
	 * Only a consumable stacks, so this multiplies the consumable count and nothing else;
	 * callers must refuse a count above 1 for anything owned once. Defaults to 1.
	 */
	copies?: number
	/**
	 * Grant the drop without creating the gift box that renders it — what a bulk purchase's
	 * `BypassGiftPackages` asks for. With no box to open, the grant is immediate (and the id
	 * answers 0); a caller setting it is saying its own UI announces the items.
	 */
	skipGiftBox?: boolean
	/**
	 * Who the box says it is from, and why it exists — a purchase gifted to another player
	 * carries the buyer (or Coach, when they sent it anonymously) and the `Gift` block's
	 * `GiftContext`. Default: Coach and the drop's own context, i.e. a box from the server.
	 */
	fromPlayerId?: number
	giftContext?: number | null
}

/**
 * Pick a random consumable from the roll catalog — the reward the published level table
 * hands out for the early levels.
 *
 * Unlike a clothing roll this one has no rarity and no ownership filter: the table names no
 * star tier for a consumable, and consumables STACK, so "one you don't have" is meaningless
 * (a second Confetti Cannon is a fine prize). Returns a concrete drop rather than a query
 * one, so the grant path just grants it.
 */
function rollConsumableDrop(catalog: StoreItem[]): StoreGiftDrop | null {
	const pool = catalog.filter(
		({ GiftDrop: drop }) =>
			drop.IsQuery !== true &&
			typeof drop.ConsumableItemDesc === 'string' &&
			drop.ConsumableItemDesc !== ''
	)
	return pool[Math.floor(Math.random() * pool.length)]?.GiftDrop ?? null
}

/**
 * Hand a gift-drop to a player: grant whatever it turns out to carry (an avatar item, an
 * equipment skin, a consumable, or none of these — currency/xp drops aren't granted yet)
 * and create the gift box that renders it.
 *
 * A query drop is ROLLED here first, so what gets granted — and what the box shows — is the
 * item the player actually won, not the box that promised it. A roll with nothing left to
 * give falls through with the box itself, which grants nothing: no worse than not rolling,
 * and the warning says which rarity ran dry.
 * Both faucets share this — a storefront purchase and the weekly-challenge reward — so a
 * drop lands in a player's inventory the same way whichever one it came from.
 *
 * The box grants its contents when it is OPENED, not here: the resolved drop's exact
 * avatar-item / equipment rows (and the consumable desc + count) are stored on the box
 * (`GrantOnOpen`), and opening inserts them in the same transaction that deletes the
 * box — exactly once, even under a racing double-open. `skipGiftBox` (BypassGiftPackages:
 * no box exists to open) still grants immediately and answers id 0.
 */
async function grantGiftDrop(
	c: Context<App>,
	accountId: number,
	drop: StoreGiftDrop,
	message: string,
	options: GrantOptions = {}
): Promise<GrantedGift> {
	let giftDrop = drop
	if (drop.IsQuery === true) {
		const rarity = drop.QueryRedirectRarity ?? drop.Rarity
		const rolled = await rollQueryDrop(c, accountId, rarity, options)
		if (rolled === null) {
			logger.warn('query gift-drop rolled nothing', {
				accountId,
				rarity,
				friendlyName: drop.FriendlyName,
			})
		} else {
			giftDrop = rolled
		}
	}
	const db = c.env.DB
	const hasAvatarItem =
		typeof giftDrop.AvatarItemDesc === 'string' && giftDrop.AvatarItemDesc !== ''
	const hasEquipment =
		typeof giftDrop.EquipmentModificationGuid === 'string' &&
		giftDrop.EquipmentModificationGuid !== ''
	const isConsumable =
		typeof giftDrop.ConsumableItemDesc === 'string' && giftDrop.ConsumableItemDesc !== ''
	const dropCount =
		Number.isInteger(giftDrop.ItemCount) && (giftDrop.ItemCount ?? 0) > 0
			? giftDrop.ItemCount!
			: CONSUMABLE_GRANT_COUNT
	const consumableCount = isConsumable ? dropCount * (options.copies ?? 1) : 0
	// The 2026 client looks the item up by its CAI, so own the CAI too (idempotent).
	const caiId = caiIdForDrop(giftDrop)
	if (caiId) await grantCustomAvatarItem(db, accountId, caiId)
	// No box to open: grant everything now, exactly as the purchase used to.
	if (options.skipGiftBox === true) {
		if (hasAvatarItem) await grantItem(db, accountId, toAvatarItem(giftDrop))
		if (hasEquipment) await grantEquipment(db, accountId, toEquipment(giftDrop))
		if (isConsumable) {
			await grantConsumable(db, accountId, giftDrop.ConsumableItemDesc, consumableCount)
		}
		return { id: 0, drop: giftDrop }
	}
	const { id } = await createGift(
		db,
		accountId,
		toGiftContent(
			giftDrop,
			message,
			consumableCount,
			hasAvatarItem ? toAvatarItem(giftDrop) : null,
			hasEquipment ? toEquipment(giftDrop) : null,
			options.fromPlayerId,
			options.giftContext
		)
	)
	return { id, drop: giftDrop }
}

/**
 * What opening a gift box did — null when there is no box to open (it never existed,
 * is already gone, or belongs to another player; the route sorts those out).
 */
export interface OpenGiftResult {
	/** The avatar item the open granted, when the box carried one. */
	grantedAvatarItem: AvatarItem | null
	/** The equipment the open granted, when the box carried one. */
	grantedEquipment: Equipment | null
	/** The new consumable row's id, when the box carried a consumable. */
	consumableMappingId: number | null
	/** The player's total of that consumable before this open granted it. */
	consumablePreExistingCount: number
	/** The consumable the box carried (desc + count), when it carried one. */
	consumable: { itemDesc: string; count: number } | null
	/** Progression after this open's XP landed, when the box carried XP. The route
	 * pushes it so watch/nametag move now, not on the next room switch. */
	progression: Progression | null
}

/**
 * Open a player's gift box: grant its contents and delete the box, exactly once.
 *
 * Boxes written with `GrantOnOpen` carry their resolved contents, and the grants plus
 * the delete commit in ONE D1 batch: each grant is an `INSERT ... SELECT ... FROM
 * received_gift WHERE id=? AND account_id=?` that only fires while the box row still
 * exists, and the box is deleted last. A concurrent second opener finds no row, so its
 * SELECTs return nothing and its delete removes nothing — the contents are granted by
 * exactly one opener. The grants are upserts, so even a pathological double-fire
 * writes the same rows rather than duplicating them.
 *
 * Legacy boxes (no `GrantOnOpen` marker) had their contents granted at creation;
 * opening one just deletes it, as before.
 *
 * Returns null when the box doesn't exist or isn't the caller's.
 */
export async function openGiftBox(
	db: D1Database,
	accountId: number,
	giftId: number
): Promise<OpenGiftResult | null> {
	const row = await db
		.prepare('SELECT data FROM received_gift WHERE id = ?1 AND account_id = ?2')
		.bind(giftId, accountId)
		.first<{ data: string }>()
	if (!row) return null
	const content = JSON.parse(row.data) as GiftContent
	const consumable =
		typeof content.ConsumableItemDesc === 'string' &&
		content.ConsumableItemDesc !== '' &&
		(content.ConsumableCount ?? 0) > 0
			? { itemDesc: content.ConsumableItemDesc, count: content.ConsumableCount }
			: null

	// Legacy box: contents were granted at creation — just delete it. The mapping id
	// and pre-existing count stamped at purchase still drive the open notification.
	if (content.GrantOnOpen !== true) {
		await consumeGift(db, accountId, giftId)
		return {
			grantedAvatarItem: null,
			grantedEquipment: null,
			consumableMappingId: consumable ? (content.ConsumableMappingId ?? 0) : null,
			consumablePreExistingCount: content.ConsumablePreExistingCount ?? 0,
			consumable,
			progression: null,
		}
	}

	const stmts: D1PreparedStatement[] = []
	// The player's consumable total BEFORE this open grants — read first, so the
	// insert below can't inflate it.
	if (consumable) {
		stmts.push(
			db
				.prepare(
					'SELECT COALESCE(SUM(count), 0) AS total FROM consumable WHERE account_id = ?1 AND consumable_item_desc = ?2'
				)
				.bind(accountId, consumable.itemDesc)
		)
	}
	const item = content.GrantedAvatarItem ?? null
	if (item) {
		const s = grantItemStatement(item as AvatarItem)
		stmts.push(
			db
				.prepare(
					`INSERT INTO inventory (account_id, avatar_item_desc, data)
					SELECT ?1, ?2, ?3 FROM received_gift WHERE id = ?4 AND account_id = ?1
					ON CONFLICT (account_id, avatar_item_desc) DO UPDATE SET data = ?3`
				)
				.bind(accountId, s.params[0], s.params[1], giftId)
		)
	}
	const equipment = content.GrantedEquipment ?? null
	if (equipment) {
		const s = grantEquipmentStatement(equipment as Equipment)
		stmts.push(
			db
				.prepare(
					`INSERT INTO equipment (account_id, equipment_modification_guid, data)
					SELECT ?1, ?2, ?3 FROM received_gift WHERE id = ?4 AND account_id = ?1
					ON CONFLICT (account_id, equipment_modification_guid) DO UPDATE SET
					  data = json_set(?3, '$.Favorited',
					    json(CASE WHEN json_extract(equipment.data, '$.Favorited') THEN 'true' ELSE 'false' END))`
				)
				.bind(accountId, s.params[0], s.params[1], giftId)
		)
	}
	if (consumable) {
		const s = grantConsumableStatement(consumable.itemDesc, consumable.count)
		stmts.push(
			db
				.prepare(
					`INSERT INTO consumable (account_id, consumable_item_desc, count, created_at)
					SELECT ?1, ?2, ?3, ?4 FROM received_gift WHERE id = ?5 AND account_id = ?1
					RETURNING id`
				)
				.bind(accountId, s.params[0], s.params[1], s.params[2], giftId)
		)
	}
	// Currency and XP: the box's promised tokens/XP are credited here, atomically
	// with the other grants. Without these statements a GrantOnOpen box's Currency/Xp
	// fields were silently dropped on open.
	const currencyAmount =
		typeof content.Currency === 'number' &&
		Number.isInteger(content.Currency) &&
		content.Currency > 0
			? content.Currency
			: 0
	const currencyType =
		typeof content.CurrencyType === 'number' && Number.isInteger(content.CurrencyType)
			? content.CurrencyType
			: 2
	if (currencyAmount > 0) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO balance (account_id, currency_type, amount)
					 SELECT ?1, ?2, ?3 FROM received_gift WHERE id = ?4 AND account_id = ?1
					 ON CONFLICT (account_id, currency_type) DO UPDATE SET amount = amount + ?3`
				)
				.bind(accountId, currencyType, currencyAmount, giftId)
		)
	}
	const xpAmount =
		typeof content.Xp === 'number' && Number.isInteger(content.Xp) && content.Xp > 0
			? content.Xp
			: 0
	if (xpAmount > 0) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO progression (account_id, level, xp)
					 SELECT ?1, 1, ?2 FROM received_gift WHERE id = ?3 AND account_id = ?1
					 ON CONFLICT (account_id) DO UPDATE SET xp = progression.xp + excluded.xp`
				)
				.bind(accountId, xpAmount, giftId)
		)
		// Level-ups are applied after the batch via addXp's logic; the raw XP increment
		// above is the atomic part. The xp_history log keeps xpEarnedToday accurate.
		stmts.push(
			db
				.prepare(
					`INSERT INTO xp_history (account_id, xp_delta)
					 SELECT ?1, ?2 FROM received_gift WHERE id = ?3 AND account_id = ?1`
				)
				.bind(accountId, xpAmount, giftId)
		)
	}
	// Deleted LAST: while this row exists every guard above may fire; once it's gone
	// nothing can.
	stmts.push(
		db
			.prepare('DELETE FROM received_gift WHERE id = ?1 AND account_id = ?2')
			.bind(giftId, accountId)
	)
	const results = await db.batch(stmts)

	// A racing opener may have taken the box between our read and this batch — then
	// the delete removed nothing and none of the grants fired. That's the harmless
	// no-op re-open, not a grant to perform.
	const deleted = results[results.length - 1]?.meta?.changes ?? 0
	if (deleted === 0) {
		return {
			grantedAvatarItem: null,
			grantedEquipment: null,
			consumableMappingId: null,
			consumablePreExistingCount: 0,
			consumable: null,
			progression: null,
		}
	}

	// Apply level-ups if XP was granted: the batch incremented raw XP, but the
	// stored level needs recalculation via the level ladder.
	let progression: Progression | null = null
	if (xpAmount > 0) {
		const progRow = await db
			.prepare('SELECT level, xp FROM progression WHERE account_id = ?1')
			.bind(accountId)
			.first<{ level: number; xp: number }>()
		if (progRow) {
			const leveled = applyLevelUps(progRow.level, progRow.xp)
			if (leveled.level !== progRow.level || leveled.xp !== progRow.xp) {
				await db
					.prepare('UPDATE progression SET level = ?2, xp = ?3 WHERE account_id = ?1')
					.bind(accountId, leveled.level, leveled.xp)
					.run()
			}
			progression = { PlayerId: accountId, Level: leveled.level, XP: leveled.xp }
		}
	}

	let at = 0
	const preExistingCount = consumable
		? Number((results[at++] as D1Result<{ total: number }>)?.results?.[0]?.total ?? 0)
		: 0
	if (item) at++
	if (equipment) at++
	const consumableMappingId = consumable
		? Number((results[at++] as D1Result<{ id: number }>)?.results?.[0]?.id ?? 0) || null
		: null
	// Currency/XP/xp_history INSERTs occupy result slots but carry no data to read;
	// the DELETE is always last, read via results[results.length - 1] above.
	return {
		grantedAvatarItem: item ? (item as AvatarItem) : null,
		grantedEquipment: equipment ? (equipment as Equipment) : null,
		consumableMappingId,
		consumablePreExistingCount: preExistingCount,
		consumable,
		progression,
	}
}

/**
 * One `BalanceUpdates[].Data` entry: the gift-drop a player RECEIVED, as both purchase
 * endpoints report it. `granted.drop` is the resolved drop — the rolled prize for a query
 * box, not the box that promised it — or a query purchase answers with every item field
 * empty and the client draws an empty box.
 *
 * It carries no FriendlyName or consumable count (the count is a getUnlocked concept; each
 * box is one instance). `giftContext` is the requesting `Gift` block's, when it named one;
 * otherwise the drop's own.
 */
function toBalanceUpdateData(
	granted: GrantedGift,
	fromPlayerId: number,
	message: string,
	giftContext: number | null
): Record<string, unknown> {
	const drop = granted.drop
	return {
		Id: granted.id,
		FromPlayerId: fromPlayerId,
		ConsumableItemDesc: drop.ConsumableItemDesc,
		...consumablePreviewFor(drop.ConsumableItemDesc),
		AvatarItemDesc: drop.AvatarItemDesc,
		AvatarItemType: drop.AvatarItemType ?? 0,
		EquipmentPrefabName: drop.EquipmentPrefabName,
		EquipmentModificationGuid: drop.EquipmentModificationGuid,
		CurrencyType: drop.CurrencyType,
		Currency: drop.Currency,
		Xp: drop.Xp ?? 0,
		Level: 0,
		Platform: -1,
		PlatformsToSpawnOn: -1,
		BalanceType: ALL_PLATFORMS,
		GiftContext: giftContext ?? drop.Context,
		GiftRarity: drop.Rarity,
		PackageType: 0,
		CustomAvatarItemId: null,
		Message: message,
	}
}

/**
 * `Econ.BulkPurchaseCap` — the most copies one bulk purchase may carry. The client reads
 * the same 200 out of its game config (apps/api/static/gameconfigs-v1-all.json) and caps
 * the bag with it, so this is the server side of a limit the client already knows; a
 * request over it is a client that ignored its own config, not a bigger shopping trip.
 */
const BULK_PURCHASE_CAP = 200

/**
 * `UpdateResponse` — the outcome of ONE `BalanceUpdates` entry, from the client's own enum.
 * This is where a bulk purchase reports per line: the bag answers one entry per REQUESTED
 * item, and `AllowPartialSuccess` is what lets some of them come back non-OK while the
 * envelope's `Success` stays true. (buyItem's single `UpdateResponse: 0` is this same OK.)
 *
 * The members this server can produce are the ones a catalog purchase can fail on;
 * `TooManyRequests`, `PlayerNotEligible`, `RequestCannotBeRefunded` and `PlayerNotApproved`
 * belong to rate limiting, entitlements and refunds, none of which exist here. `AlreadyOwned`
 * is used by custom (guid) lines whose recipient already owns the item; buyItem now refuses
 * the same case for catalog avatar/equipment drops with a 409 (see claimBuyItemDrop), so a
 * lost-response retry cannot double-charge. Catalog bulk lines still allow re-buying an
 * owned item — aligning them is a separate change, not silently folded into this one.
 */
const UpdateResponse = {
	OK: 0,
	TooManyRequests: 1,
	NotEnoughCredit: 2,
	AlreadyOwned: 3,
	NoItemAvailable: 4,
	CouponNotApplicable: 5,
	RequestedPriceDoesNotMatch: 6,
	RequestedAmountNotAllowed: 7,
	PlayerNotEligible: 8,
	RequestCannotBeRefunded: 9,
	PlayerNotApproved: 10,
} as const

/** The discriminated item id a bulk-purchase line names its item by. */
interface PurchaseMethodId {
	Type: number
	NumberId: number | null
	Guid: string | null
}

/** One line of a `POST /api/items/bulkpurchase` body. */
interface PurchaseItemRequest {
	ItemPurchaseMethodId?: Partial<PurchaseMethodId> | null
	RequestedPrice?: number
	Gift?: GiftRequest | null
	CouponConsumablePlayerMappingId?: number | null
	DuplicateItemCount?: number
}

/**
 * A line that could not be bought: the `UpdateResponse` its entry carries, and the message
 * that fills the envelope's single `Error` when the bag as a whole is refused.
 */
interface BulkLineFailure {
	method: PurchaseMethodId
	code: number
	error: string
}

/** A line that resolved to a catalog item, with the catalog's own price. */
interface BulkCatalogLine {
	kind: 'catalog'
	method: PurchaseMethodId
	item: StoreItem
	/** The UNIT price from the catalog — `count` copies cost `price * count`. */
	price: number
	count: number
	gift: GiftRequest | null
}

/**
 * A line that resolved to a CUSTOM avatar item — a guid-keyed line, the `Guid` being the
 * item's `CustomAvatarItemId` — at the item's own `Price`. Owned once, so `count` is one; the
 * price goes to the item's creator rather than nowhere, which is what makes it a sale.
 */
interface BulkCustomLine {
	kind: 'custom'
	method: PurchaseMethodId
	custom: CustomAvatarItem
	price: number
	count: 1
	/** The line's `Gift` block when buying it for another player, else null. */
	gift: GiftRequest | null
}

/** A line that resolved to something buyable. */
type BulkPurchaseLine = BulkCatalogLine | BulkCustomLine

/**
 * One `BalanceUpdates[].Data` — what a single requested item turned into. Unlike buyItem's,
 * it NAMES the purchase rather than describing the drop: the client already has the catalog
 * entry for `PurchasableItemId`, so the only thing it can't reconstruct is the box.
 *
 * `CustomAvatarItem` is the UGC counterpart of `PurchasableItemId`: the whole item record on
 * a guid-keyed line that sold, which the client has nothing else to render it from. Both it
 * and `GiftPackage` are null on a line that didn't sell, and a custom item comes without a
 * box — it is granted straight into `inventory_custom` rather than wrapped.
 */
interface BulkPurchaseData {
	GiftPackage: Record<string, unknown> | null
	PurchasableItemId: number | null
	CustomAvatarItem: CustomAvatarItem | null
}

/** `ItemPurchaseMethodId.Type` for a numeric (storefront `PurchasableItemId`) id. */
const PURCHASE_METHOD_NUMBER_ID = 0

/**
 * The gift box as `GiftPackage` carries it — the same DTO family as buyItem's
 * `BalanceUpdates[].Data` entry, but with the four keys that shape doesn't carry
 * (`PlayerId`, `CustomAvatarItemId`, `Signature`, `IsSignatureValid`) and without its
 * `Level`. Twenty keys, in the order the client's own member list names them.
 *
 * `Platform`/`PlatformsToSpawnOn` are the platform MASK (-1, all) — the balance bucket is
 * the separate `BalanceType` beside them, unlike the envelope's `Value.Platform`, which IS
 * a renamed `BalanceType`. `Signature` is null and `IsSignatureValid` false: a box the
 * server minted was never signed for peer-to-peer transfer.
 */
function toGiftPackage(
	granted: GrantedGift,
	playerId: number,
	fromPlayerId: number,
	message: string,
	giftContext: number | null
): Record<string, unknown> {
	const drop = granted.drop
	return {
		Id: granted.id,
		PlayerId: playerId,
		FromPlayerId: fromPlayerId,
		ConsumableItemDesc: drop.ConsumableItemDesc,
		...consumablePreviewFor(drop.ConsumableItemDesc),
		AvatarItemType: drop.AvatarItemType ?? 0,
		AvatarItemDesc: drop.AvatarItemDesc,
		CustomAvatarItemId: caiIdForDrop(drop),
		EquipmentPrefabName: drop.EquipmentPrefabName,
		EquipmentModificationGuid: drop.EquipmentModificationGuid,
		CurrencyType: drop.CurrencyType,
		Currency: drop.Currency,
		Xp: drop.Xp ?? 0,
		GiftContext: giftContext ?? drop.Context,
		GiftRarity: drop.Rarity,
		Message: message,
		Signature: null,
		IsSignatureValid: false,
		Platform: -1,
		PlatformsToSpawnOn: -1,
		BalanceType: ALL_PLATFORMS,
		PackageType: 0,
	}
}

/**
 * Normalise the id a line named its item by. A line that sent no id at all still resolves
 * to something, so this never returns null — the checks in {@link resolveBulkLine} are what
 * reject it.
 */
function toPurchaseMethodId(raw: Partial<PurchaseMethodId> | null | undefined): PurchaseMethodId {
	const id = typeof raw === 'object' && raw !== null ? raw : {}
	return {
		Type: Number.isInteger(id.Type) ? (id.Type as number) : PURCHASE_METHOD_NUMBER_ID,
		NumberId: Number.isInteger(id.NumberId) ? (id.NumberId as number) : null,
		Guid: typeof id.Guid === 'string' ? id.Guid : null,
	}
}

/**
 * Catalog rows as STORE ITEMS, so a bag can be resolved against the `catalog` table the same
 * way it is resolved against an `sf{N}.json` file.
 *
 * The generated storefront (`sf3-2026.json`) is built from these very rows with this very
 * pricing, so an item bought here costs exactly what that file lists it at. That is not a
 * nicety: `priceCheck` refuses a line whose posted `RequestedPrice` doesn't match, so two
 * pricings would 409 every purchase the client made from the page it was shown.
 *
 * Mostly redundant now that the merged store carries every sellable AVATAR ITEM — a newer
 * build's bag resolves those straight out of the file. What it still reaches that the file does
 * not is SKINS, which the generator leaves out, keyed the way a gift-drop keys equipment
 * (`EquipmentPrefabName` +
 * `EquipmentModificationGuid`) rather than as an avatar item — which is what lets a skin be
 * bought at all, since no generated storefront file lists one.
 *
 * {@link isSellableRarity} is applied here as well as in the generator: the developer tier is
 * absent from the file, and resolving a bag straight off the table would otherwise sell items
 * the store never offered.
 */
async function catalogStoreItems(db: D1Database, catalogIds: number[]): Promise<StoreItem[]> {
	if (catalogIds.length === 0) return []
	const placeholders = catalogIds.map((_, i) => `?${i + 1}`).join(', ')
	const { results } = await db
		.prepare(`SELECT * FROM catalog WHERE catalog_id IN (${placeholders})`)
		.bind(...catalogIds)
		.all<CatalogRow>()

	return results
		.filter(
			(row) =>
				row.catalog_id !== null &&
				row.kind === CatalogKind.AvatarItem &&
				isSellableRarity(row.rarity)
		)
		.map((row) => {
			const price = priceForRarity(row.rarity)
			return {
				GiftDrop: {
					FriendlyName: row.friendly_name,
					// The client's field is a string; the catalog keeps NULL and "" apart.
					Tooltip: row.tooltip ?? '',
					ConsumableItemDesc: '',
					// `item_key` IS the `AvatarItemDesc` for an avatar item — that is what makes it the
					// key. The equipment fields stay empty: only avatar items reach here.
					AvatarItemDesc: row.item_key,
					AvatarItemType: row.avatar_item_type ?? 0,
					EquipmentPrefabName: '',
					EquipmentModificationGuid: '',
					Rarity: row.rarity,
					Context: 0,
					Currency: 0,
					CurrencyType: 0,
				},
				Prices: [{ CurrencyType: CurrencyType.RecCenterTokens, Price: price }],
				SubscriberPrices: [
					{ CurrencyType: CurrencyType.RecCenterTokens, Price: subscriberPriceFor(price) },
				],
				CanBeGifted: true,
				PurchasableItemId: row.catalog_id as number,
			}
		})
}

/**
 * Resolve one line against the bag's catalog: what it wants, how many, and at what price.
 * Returns the failure — with the `UpdateResponse` its entry will carry — instead when the
 * line can't be bought.
 *
 * Pure — the catalog and the buyer's subscriber status are passed in — so the whole bag
 * resolves from ONE storefront read and ONE token read. The price check is buyItem's, per
 * line: `RequestedPrice` is the UNIT price the client rendered (for a subscriber, anywhere in
 * the discount band — see {@link priceCheck}), and a mismatch means the catalog moved under a
 * stale client rather than that the player agreed to today's price.
 */
function resolveBulkLine(
	line: PurchaseItemRequest,
	storefront: Storefront | null,
	currencyType: number,
	subscriber: boolean,
	custom: CustomBagContext
): BulkPurchaseLine | BulkLineFailure {
	const method = toPurchaseMethodId(line.ItemPurchaseMethodId)
	// Nothing issues coupons, so a line claiming one would otherwise be charged full price
	// for a discount it thinks it applied.
	if (
		line.CouponConsumablePlayerMappingId !== null &&
		line.CouponConsumablePlayerMappingId !== undefined
	) {
		return {
			method,
			code: UpdateResponse.CouponNotApplicable,
			error: 'Coupons are not supported',
		}
	}
	const count = line.DuplicateItemCount ?? 1
	if (!Number.isInteger(count) || count < 1) {
		return {
			method,
			code: UpdateResponse.RequestedAmountNotAllowed,
			error: 'DuplicateItemCount must be a positive integer',
		}
	}
	// A guid-keyed line names a CUSTOM avatar item, resolved against the `custom_avatar_item`
	// table rather than the bag's catalog.
	if (method.Type === PURCHASE_METHOD_TYPE_GUID) {
		return resolveCustomLine(line, method, count, currencyType, custom)
	}
	if (method.Type !== PURCHASE_METHOD_NUMBER_ID || method.NumberId === null) {
		return {
			method,
			code: UpdateResponse.NoItemAvailable,
			error: 'Only storefront item ids and custom avatar item guids can be bought',
		}
	}
	if (storefront === null) {
		return { method, code: UpdateResponse.NoItemAvailable, error: 'No such storefront' }
	}
	const item = storefront.StoreItems.find((it) => it.PurchasableItemId === method.NumberId)
	if (item === undefined) {
		return { method, code: UpdateResponse.NoItemAvailable, error: 'Item not found' }
	}
	// Only a consumable stacks. An avatar item or an equipment skin is owned once, so a
	// second copy would grant nothing while charging for it — and the bag answers ONE entry
	// (one box) per requested item, which is the same statement from the wire's side.
	if (count > 1 && item.GiftDrop.ConsumableItemDesc === '') {
		return {
			method,
			code: UpdateResponse.RequestedAmountNotAllowed,
			error: 'This item can only be bought once per line',
		}
	}
	const checked = priceCheck(item, currencyType, subscriber, line.RequestedPrice)
	if (checked === 'no-currency') {
		return {
			method,
			code: UpdateResponse.NoItemAvailable,
			error: 'Currency type not available for this item',
		}
	}
	if (checked === 'mismatch') {
		return {
			method,
			code: UpdateResponse.RequestedPriceDoesNotMatch,
			error: !Number.isInteger(line.RequestedPrice)
				? 'RequestedPrice is required'
				: 'Price has changed',
		}
	}
	const gift = typeof line.Gift === 'object' && line.Gift !== null ? line.Gift : null
	return { kind: 'catalog', method, item, price: checked.charge, count, gift }
}

/**
 * What a bag's guid-keyed lines resolve against, read ONCE for the bag: the custom avatar
 * items it names (keyed by lowercased id — a GUID's case is not part of its identity, and the
 * client is not consistent about it) and which of them the buyer already owns.
 */
interface CustomBagContext {
	buyerId: number
	items: Map<string, CustomAvatarItem>
	/**
	 * Which of the bag's custom items each relevant account already owns, keyed
	 * by account id: the buyer AND every recipient a guid line's `Gift` block
	 * names. Ownership is checked against whoever will RECEIVE the item — the
	 * giver already owning it must never block gifting it (Dec 31, 2026).
	 */
	ownedByAccount: Map<number, Set<string>>
	/** `guid:recipientId` pairs already resolved in this bag (owned once — a second line would double-charge for one grant). */
	seenCustom: Set<string>
	/** The live operator discount, read once for the bag (see customItemSalePrice). */
	discount: StoreDiscount | null
}

/**
 * Resolve a guid-keyed line to the custom avatar item it names, or the failure its entry will
 * carry. The rules are buyInvention's, per line: the item must exist and be published
 * (`Accessibility` 0 is a draft, visible to its creator alone), the buyer must not be its
 * creator (who owns it already — and would be paying themself) nor own it already, and the
 * posted `RequestedPrice` must be the item's effective price (its `Price` with any
 * covering operator discount off — the same number purchaseInfos showed) — no
 * subscriber band, since a custom
 * item has no `SubscriberPrices`. Custom items are priced in RecCenterTokens only, as the
 * store lists them, so a bag in another currency cannot buy one. Owned once, so a count above
 * one is refused as it is for an avatar item.
 *
 * Giftable like everything else (Dec 31, 2026): a `Gift` block routes the grant (and its
 * box + arrival push) to the named recipient while the buyer pays and the creator is still
 * paid. The ownership/creator checks therefore run against the RECIPIENT, never the giver:
 * owning the item yourself is the normal reason to gift it, and refusing that was the
 * "Already owned" error players hit. A recipient who already owns it (or created it) fails
 * just this line with AlreadyOwned — with AllowPartialSuccess the rest of the bag still
 * sells, and the line is never charged. The one self-dealing case left is the creator
 * gifting their own item: debit and creator payout cancel out, so it is a free gift of
 * their own work, which is allowed on purpose.
 */
function resolveCustomLine(
	line: PurchaseItemRequest,
	method: PurchaseMethodId,
	count: number,
	currencyType: number,
	custom: CustomBagContext
): BulkCustomLine | BulkLineFailure {
	const guid = method.Guid?.toLowerCase() ?? null
	const item = guid === null ? undefined : custom.items.get(guid)
	if (guid === null || item === undefined || item.Accessibility === 0) {
		return { method, code: UpdateResponse.NoItemAvailable, error: 'Item not found' }
	}
	const gift = typeof line.Gift === 'object' && line.Gift !== null ? line.Gift : null
	const recipientId = Number.isInteger(gift?.ToPlayerId)
		? (gift?.ToPlayerId as number)
		: custom.buyerId
	const gifting = recipientId !== custom.buyerId
	if (item.CreatorAccountId === recipientId) {
		return gifting
			? {
				method,
				code: UpdateResponse.AlreadyOwned,
				error: 'Recipient already owns this item',
			}
			: {
				method,
				code: UpdateResponse.PlayerNotEligible,
				error: 'Cannot buy your own item',
			}
	}
	const seenKey = `${guid}:${recipientId}`
	if (custom.seenCustom.has(seenKey)) {
		return {
			method,
			code: UpdateResponse.AlreadyOwned,
			error: gifting ? 'Recipient already owns this item' : 'Already owned',
		}
	}
	if (custom.ownedByAccount.get(recipientId)?.has(guid)) {
		return {
			method,
			code: UpdateResponse.AlreadyOwned,
			error: gifting ? 'Recipient already owns this item' : 'Already owned',
		}
	}
	if (currencyType !== CurrencyType.RecCenterTokens) {
		return {
			method,
			code: UpdateResponse.NoItemAvailable,
			error: 'Currency type not available for this item',
		}
	}
	if (count !== 1) {
		return {
			method,
			code: UpdateResponse.RequestedAmountNotAllowed,
			error: 'This item can only be bought once per line',
		}
	}
	const sale = customItemSalePrice(item.Price, custom.discount)
	// Accept list Price verbatim (pre-sale) and charge the sale final,
	// same convention as priceCheck; final candidates still accepted.
	const postedListPrice = line.RequestedPrice === item.Price && sale.salePercent > 0
	const effectivePrice = postedListPrice
		? sale.price
		: Number.isInteger(line.RequestedPrice) && saleFinalPriceCandidates(item.Price, sale.salePercent).includes(line.RequestedPrice as number) ? (line.RequestedPrice as number) : sale.price
	if (!postedListPrice && line.RequestedPrice !== effectivePrice) {
		return {
			method,
			code: UpdateResponse.RequestedPriceDoesNotMatch,
			error: !Number.isInteger(line.RequestedPrice)
				? 'RequestedPrice is required'
				: 'Price has changed',
		}
	}
	// The creator is paid the effective (discounted) price the buyer paid —
	// paying the full list price on a discounted sale would mint the
	// difference on every alt-account purchase.
	custom.seenCustom.add(seenKey)
	return { kind: 'custom', method, custom: item, price: effectivePrice, count: 1, gift }
}

/** Whether a resolved line is buyable or is already a failure. */
function isBulkLine(resolved: BulkPurchaseLine | BulkLineFailure): resolved is BulkPurchaseLine {
	return 'kind' in resolved
}

/**
 * XP paid for a claimed game reward. One flat amount for every reward type, matching the
 * one flat cooldown they share — "First Game of the Day" and "Activity completed!" are the
 * same size of pat on the back until there's reason to price them apart.
 *
 * Deliberately smaller than the 10 XP the first level costs: a single action shouldn't be a
 * level-up, let alone two of them. At 5 it takes two rewards to reach level 2, and the early
 * levels are paced by the hourly cooldown rather than cleared in one match.
 */
const GAME_REWARD_XP = 5

/**
 * `GiftContext.GameRewards` — what the box says it came from, so the client files it under
 * gameplay rewards rather than a purchase or a player's gift. (`51` is the tokens variant,
 * for when a reward pays currency instead of XP.)
 */
const GIFT_CONTEXT_GAME_REWARDS = 50

/** Shown on the box when the client asks for a reward without saying what to call it. */
const DEFAULT_GAME_REWARD_MESSAGE = 'Reward earned!'

/**
 * The gift-drop a claimed game reward hands over: XP in a box, no item. Every item field is
 * empty on purpose — this is not a purchase and not a roll, so `grantGiftDrop` grants
 * nothing into the inventory and only creates the box. The XP is banked in `progression`;
 * the copy here is what the box and its notification display.
 */
function toGameRewardDrop(): StoreGiftDrop {
	return {
		FriendlyName: '',
		Tooltip: '',
		ConsumableItemDesc: '',
		AvatarItemDesc: '',
		AvatarItemType: null,
		EquipmentPrefabName: '',
		EquipmentModificationGuid: '',
		Rarity: 0,
		Context: GIFT_CONTEXT_GAME_REWARDS,
		Currency: 0,
		CurrencyType: 0,
		Xp: GAME_REWARD_XP,
	}
}

/**
 * One row of `static/quest-rewards.json`: the reward table of the live game's activities,
 * keyed by the `giftContext` the client posts with a game-reward ask (`Dodgeball`,
 * `Quest_Goblin_S`, `Paintball_Dam`, …). Each row is the gift-drop as the game's own reward
 * server shaped it — a comma-laden `AvatarItemDesc` (the catalog's `item_key`), or for the
 * Laser Tag entry a currency payout — with `GiftRarity` and the activity's own `Context`
 * (8000 for dodgeball, 4003 for the goblin quest's S rank) spelled the way the client's box
 * reads them. Untyped fields (`Id`, `Level`, `Message`) are carried but unused.
 */
interface QuestReward {
	AvatarItemDesc: string
	ConsumableItemDesc: string
	EquipmentPrefabName: string
	EquipmentModificationGuid: string
	CurrencyType: number
	Currency: number
	Xp: number
	GiftRarity: number
	Context: number
}

const QUEST_REWARDS: Record<string, QuestReward[]> = questRewards

/**
 * The reward an activity pays, when `giftContext` names an entry in `quest-rewards.json`:
 * one row drawn at random from that key's list, among the rows the player DOESN'T ALREADY
 * OWN — the table is "what this activity can give you", and handing over a duplicate gives
 * nothing (the inventory is a set). A currency row is never "owned", so it always stays in
 * the pool.
 *
 * Null for a context the table doesn't know (or one whose every reward the player already
 * has), which the caller pays as the plain XP box — the cooldown key is the same string
 * either way, so an unknown or exhausted context is still rate-limited.
 */
async function pickQuestReward(
	db: D1Database,
	accountId: number,
	giftContext: string
): Promise<QuestReward | null> {
	if (!Object.hasOwn(QUEST_REWARDS, giftContext)) return null
	const rows = QUEST_REWARDS[giftContext] ?? []
	if (rows.length === 0) return null
	const ownedItems = new Set((await getInventory(db, accountId)).map((i) => i.AvatarItemDesc))
	const ownedGuids = new Set((await getEquipment(db, accountId)).map((e) => e.ModificationGuid))
	const pool = rows.filter(
		(r) =>
			!(r.AvatarItemDesc !== '' && ownedItems.has(r.AvatarItemDesc)) &&
			!(r.EquipmentModificationGuid !== '' && ownedGuids.has(r.EquipmentModificationGuid))
	)
	if (pool.length === 0) {
		logger.info('quest rewards exhausted for player', { accountId, giftContext })
		return null
	}
	return pool[Math.floor(Math.random() * pool.length)] ?? null
}

/**
 * A quest reward as the gift-drop `grantGiftDrop` hands over. The item fields come off the
 * row, so the item IS granted — unlike {@link toGameRewardDrop}'s empty box. The catalog
 * row for the item, when it resolves, supplies what the table doesn't carry (name, tooltip,
 * `AvatarItemType`), so the inventory entry reads like a bought one rather than blank.
 * The XP is the flat game-reward amount, not the row's (always 0): the reward is the item,
 * and the XP is the same pat on the back every claim gets.
 */
function toQuestRewardDrop(reward: QuestReward, catalog: CatalogRow | null): StoreGiftDrop {
	return {
		FriendlyName: catalog?.friendly_name ?? '',
		Tooltip: catalog?.tooltip ?? '',
		ConsumableItemDesc: reward.ConsumableItemDesc,
		AvatarItemDesc: reward.AvatarItemDesc,
		AvatarItemType: catalog?.avatar_item_type ?? null,
		EquipmentPrefabName: reward.EquipmentPrefabName,
		EquipmentModificationGuid: reward.EquipmentModificationGuid,
		Rarity: reward.GiftRarity,
		Context: reward.Context,
		Currency: reward.Currency,
		CurrencyType: reward.CurrencyType,
		Xp: GAME_REWARD_XP,
	}
}

/**
 * The box a CLOTHING level-up hands over: a query drop at the level's own tier, rolled from
 * AVATAR ITEMS only. The published table calls these levels "N-Star Clothing", so the prize
 * has to be something the player can wear and be seen in — never an equipment skin for a
 * weapon they may not own. This is the one roll that narrows the pool that far.
 */
function toLevelUpDrop(rarity: number): StoreGiftDrop {
	return {
		FriendlyName: '',
		Tooltip: '',
		ConsumableItemDesc: '',
		AvatarItemDesc: '',
		AvatarItemType: null,
		EquipmentPrefabName: '',
		EquipmentModificationGuid: '',
		Rarity: rarity,
		Context: GIFT_CONTEXT_GAME_REWARDS,
		Currency: 0,
		CurrencyType: 0,
		IsQuery: true,
	}
}

/**
 * Hand over the rewards a run of level-ups earned — ONE PER LEVEL crossed, since the
 * published table names a reward for every level and a single grant can cross several (a
 * large enough grant could clear the first three levels at 10 XP each). Each arrives as a
 * gift box, announced like any other unasked-for gift.
 *
 * Which reward is per level, not per tier: the early levels pay CONSUMABLES and the rest pay
 * clothing at a rising star rating. The catalog is read once and shared across the boxes.
 * Best-effort as a whole: the XP is banked and the levels are already stored, so a failed
 * roll costs a prize, not the level.
 */
async function grantLevelUpGifts(
	c: Context<App>,
	accountId: number,
	grant: XpGrant
): Promise<void> {
	const levels = levelsReached(grant)
	if (levels.length === 0) return
	try {
		const rollCatalog = await loadRollCatalog(c)
		for (const level of levels) {
			const reward = randomizedLevelReward(accountId, level)
			if (reward === null) continue
			const message = `Level ${level}!`
			// A consumable is rolled to a concrete drop up front; clothing rides the query path,
			// which rolls it against what the player already owns.
			const drop =
				reward.kind === 'consumable'
					? rollConsumableDrop(rollCatalog)
					: toLevelUpDrop(reward.rarity)
			if (drop === null) {
				logger.warn('level up reward rolled nothing', { accountId, level, kind: reward.kind })
				continue
			}
			const granted = await grantGiftDrop(c, accountId, drop, message, {
				avatarItemsOnly: reward.kind === 'clothing',
				rollCatalog,
			})
			await pushGiftReceived(c, accountId, granted, message, COACH_ACCOUNT_ID)
			logger.info('level up gift granted', {
				accountId,
				level,
				kind: reward.kind,
				rarity: reward.kind === 'clothing' ? reward.rarity : null,
				giftId: granted.id,
				avatarItemDesc: granted.drop.AvatarItemDesc,
				consumableItemDesc: granted.drop.ConsumableItemDesc,
			})
		}
	} catch (err) {
		logger.error('failed to grant level up gift', {
			accountId,
			levels,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/** The message on the gift box the weekly reward arrives in. */
const CHALLENGE_GIFT_MESSAGE = 'Weekly challenge complete!'

/**
 * The star rating → `Rarity` ladder, indexed by stars - 1. Pinned by sf2's "Star Boxes"
 * item set, whose three members name their own tier and carry the rarity they roll at:
 * 2-Star → 10, 3-Star → 20, 4-Star → 30. The ends are extrapolated from sf3's parallel
 * "Random box" family (Common 0, Uncommon 10, Rare 20, Epic 30, Legendary 50), which is the
 * same ladder under the other naming.
 */
const STAR_RARITY = [0, 10, 20, 30, 50]

/** The tier a "4-Star Box" rolls at, used when a rotation's fallback name doesn't parse. */
const DEFAULT_FALLBACK_STARS = 4

/**
 * The rarity the rotation's `FallbackGiftName` promises, read off the leading star count
 * ("4-Star Box" → 30). That string is the whole specification of the consolation prize —
 * it is what the client renders when the gift resolves to a box rather than a named item —
 * so a rotation can retune the tier by renaming it, with no code change.
 */
function fallbackGiftRarity(rotation: WeeklyChallengeRotation): number {
	const stars = Number(/^(\d+)-star/i.exec(rotation.FallbackGiftName)?.[1])
	return STAR_RARITY[stars - 1] ?? STAR_RARITY[DEFAULT_FALLBACK_STARS - 1] ?? 0
}

/**
 * Translate the rotation's `Gift` block into the storefront gift-drop shape the grant path
 * reads. The renamed fields are the whole point — feeding one shape to the other's reader
 * silently drops the rarity and context.
 *
 * The reward carries no price, so `Currency`/`CurrencyType` are zero: the box shows an
 * item, not a payout. Display strings come from the block when it carries them; a block
 * that doesn't (the captured rotation names neither) borrows them from the catalog entry
 * selling the same item, so the granted item reads as itself — "Camera Skin (Comic)" rather
 * than the name of the box it might have arrived in.
 */
function toChallengeGiftDrop(
	rotation: WeeklyChallengeRotation,
	catalog: StoreItem[]
): StoreGiftDrop {
	const gift: ChallengeGiftBlock = rotation.Gift
	const sold = catalog.find(
		({ GiftDrop: drop }) =>
			(gift.EquipmentModificationGuid !== '' &&
				drop.EquipmentModificationGuid === gift.EquipmentModificationGuid) ||
			(gift.AvatarItemDesc !== '' && drop.AvatarItemDesc === gift.AvatarItemDesc)
	)?.GiftDrop
	return {
		FriendlyName: gift.FriendlyName ?? sold?.FriendlyName ?? rotation.FallbackGiftName,
		Tooltip: gift.Tooltip ?? sold?.Tooltip ?? '',
		ConsumableItemDesc: gift.ConsumableItemDesc,
		AvatarItemDesc: gift.AvatarItemDesc,
		AvatarItemType: gift.AvatarItemType,
		EquipmentPrefabName: gift.EquipmentPrefabName,
		EquipmentModificationGuid: gift.EquipmentModificationGuid,
		// The block's own `GiftRarity` is 0 in the captured rotation even though the item it
		// names sells at rarity 5, so the catalog's rarity wins where there is one.
		Rarity: sold?.Rarity ?? gift.GiftRarity,
		Context: gift.GiftContext,
		Currency: 0,
		CurrencyType: 0,
	}
}

/**
 * The consolation box: a query drop at the rarity `FallbackGiftName` promises, named after
 * it. Handed over instead of the rotation's item when that item would be a duplicate, which
 * is what the fallback name is for — the reward reads "the Camera Skin, or a 4-Star Box".
 */
function toChallengeFallbackDrop(rotation: WeeklyChallengeRotation): StoreGiftDrop {
	return {
		FriendlyName: rotation.FallbackGiftName,
		Tooltip: '',
		ConsumableItemDesc: '',
		AvatarItemDesc: '',
		AvatarItemType: null,
		EquipmentPrefabName: '',
		EquipmentModificationGuid: '',
		Rarity: fallbackGiftRarity(rotation),
		Context: rotation.Gift.GiftContext,
		Currency: 0,
		CurrencyType: 0,
		IsQuery: true,
	}
}

/**
 * How many of a rotation's challenges earn its gift. A week presents five and asks for
 * three: the reward is for playing most of the week's set, not for clearing all of it, so
 * the two a player can't reach (a quest they don't own, a mode they don't like) don't sink
 * the whole week.
 */
const CHALLENGES_REQUIRED_FOR_GIFT = 3

/**
 * How many completions this rotation's gift needs. `CompletedRequired` makes the set
 * all-or-nothing when it's true — the reading its name and the partial default suggest —
 * and a rotation shorter than the threshold can only ever ask for what it publishes.
 */
function challengesRequiredForGift(rotation: WeeklyChallengeRotation): number {
	const published = rotation.Challenges.length
	return rotation.CompletedRequired ? published : Math.min(CHALLENGES_REQUIRED_FOR_GIFT, published)
}

/**
 * Award the rotation's `Gift` if this player has just earned it, doing nothing otherwise.
 * Called after each completing progress report, since `updateProgress` is the only place a
 * challenge is ever finished — there is no separate claim endpoint, and the client never
 * asks for this reward.
 *
 * Earning it takes {@link challengesRequiredForGift} of the rotation's challenges, counted
 * from `challenge_status`. Only challenges the rotation still publishes count: a report can
 * carry an id this week's set no longer lists (an edited rotation under a live client), and
 * three of those shouldn't buy a gift the player never worked for.
 *
 * What lands is the `Gift` block's item — or, if the player already owns it, the box named
 * by `FallbackGiftName`, which rolls something they don't have at that tier. Finishing the
 * week can't be worth nothing, and the rotation's reward is one fixed item that plenty of
 * players will have bought already.
 *
 * A grant that throws is swallowed: the client is reporting gameplay progress, and failing
 * that report (which it would then retry with the same completion) is worse than missing
 * the reward — the claim row is already taken, so the miss is permanent but visible in the
 * logs. An empty rotation earns nothing: its threshold clamps to zero, which every player
 * would otherwise meet without playing.
 */
/** Tokens each completed weekly challenge pays, once per rotation. */
const CHALLENGE_TOKEN_REWARD = 150
/** Extra tokens for finishing the set (paid with the gift, once per rotation). */
const CHALLENGE_SET_TOKEN_BONUS = 500
/** Anticheat: payout needs dwell since first report + velocity cap. */
const challengeDwellMs = (c: Context<App>) =>
	intVar(c.env.ANTICHEAT_CHALLENGE_DWELL_MS, 5 * 60 * 1000)
const dwellSatisfied = (c: Context<App>, firstReportedAt?: string | null) =>
	firstReportedAt != null &&
	Date.now() - Date.parse(firstReportedAt) >= challengeDwellMs(c)

/** Credit game tokens and push the new balance, seeding the signup grant first. */
async function payChallengeTokens(
	c: Context<App>,
	accountId: number,
	tokens: number
): Promise<void> {
	const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
	await ensureStartingBalances(c.env.DB, accountId, startingTokens)
	const balance = await creditCurrency(
		c.env.DB,
		accountId,
		CurrencyType.RecCenterTokens,
		tokens,
		startingTokens
	)
	await pushBalanceUpdate(c, accountId, CurrencyType.RecCenterTokens, balance)
}

async function awardChallengeGift(c: Context<App>, accountId: number): Promise<void> {
	const rotation = buildRotation(new Date())
	try {
		if (rotation.Challenges.length === 0) return
		const statuses = await getChallengeStatuses(c.env.DB, accountId, rotation.ChallengeMapId)
		const done = rotation.Challenges.filter((ch) => {
			const st = statuses.get(ch.ChallengeId)
			return st?.complete === true && dwellSatisfied(c, st.firstReportedAt)
		}).length
		if (done < challengesRequiredForGift(rotation)) return
		// Claim first: this is what stops the next report paying out a second time.
		const claimed = await claimChallengeGift(c.env.DB, accountId, rotation.ChallengeMapId)
		if (!claimed) return
		await payChallengeTokens(c, accountId, CHALLENGE_SET_TOKEN_BONUS)
		// Only now is the catalog worth reading: it names the week's reward and is what the
		// grant path rolls a duplicate's replacement from.
		const catalog = await loadRollCatalog(c)
		const week = withWeeklyGift(rotation, toEquipmentGiftPool(catalog))
		const reward = toChallengeGiftDrop(week, catalog)
		const duplicate = await ownsGiftDrop(c.env.DB, accountId, reward)
		const granted = await grantGiftDrop(
			c,
			accountId,
			duplicate ? toChallengeFallbackDrop(week) : reward,
			CHALLENGE_GIFT_MESSAGE,
			{ rollCatalog: catalog }
		)
		// Nobody asked for this box, so the client has no reason to re-read the gifts list:
		// the notification is what makes the reward show up at the moment the set is finished.
		// From "Coach", the same system sender a self-buy is attributed to — the rotation is
		// the server handing something over, not another player.
		await pushGiftReceived(c, accountId, granted, CHALLENGE_GIFT_MESSAGE, COACH_ACCOUNT_ID)
		logger.info('weekly challenge gift granted', {
			accountId,
			challengeMapId: rotation.ChallengeMapId,
			giftId: granted.id,
			fallbackRoll: duplicate,
			challengesComplete: done,
		})
	} catch (err) {
		logger.error('failed to grant weekly challenge gift', {
			accountId,
			challengeMapId: rotation.ChallengeMapId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * The default NUX checklist for a brand-new account. `Objective` is an `ObjectiveType`
 * ordinal (from the client's `ProgressionManager`) that the client matches its own
 * progress events against — the names below are what those ordinals mean.
 */
const DEFAULT_CHECKLIST = [
	{ Order: 0, Objective: 38, Count: 1, CreditAmount: 25 }, // SaveOutfitSlot
	{ Order: 1, Objective: 32, Count: 1, CreditAmount: 25 }, // VisitACustomRoom
	{ Order: 2, Objective: 2, Count: 1, CreditAmount: 25 }, // AddAFriend
	{ Order: 3, Objective: 30, Count: 1, CreditAmount: 25 }, // GoToRecCenter
	{ Order: 4, Objective: 6, Count: 1, CreditAmount: 25 }, // CheerAPlayer
]

/** The `UpdateResponse` context a checklist reward is reported under. */
const CHECKLIST_REWARD_CONTEXT = 303

/**
 * A concise `describeRoute` spec for a route that serves an opaque JSON array — either
 * a static catalog served verbatim or an empty-list stub. `auth` adds the bearer
 * requirement + a 401 response.
 */
function listRoute(summary: string, description: string, auth = false) {
	return describeRoute({
		tags: ['Econ'],
		summary,
		description,
		...(auth ? { security: AUTHED } : {}),
		responses: {
			200: json(JsonArray, description),
			...(auth ? { 401: UNAUTHORIZED_RESPONSE } : {}),
		},
	})
}

/**
 * A completed invention purchase: the invention that changed hands and the buyer's
 * RESULTING token balance (not the change — see the envelopes both routes build from it).
 */
interface SettledInventionPurchase {
	invention: SavedInvention
	balance: number
}

/**
 * Settle an invention purchase — the whole of buyInvention except the envelope it is
 * announced in, shared by the `v2` GET and the `v3` POST. Every refusal is a `Response`
 * (the `{ error }` body both routes answer with); a sale is the bought invention and the
 * buyer's resulting balance, which each route then wraps in ITS OWN shape — the two
 * clients want different ones, so the money is shared and the projection is not.
 *
 * A priced invention is settled player-to-player: the buyer is debited its `Price` in
 * RecCenterTokens and the CREATOR is credited the same amount — no house cut, so the
 * tokens are moved rather than minted or burned. A free invention (`Price` 0) skips the
 * money entirely: nothing is debited and nobody is paid. The stored price is confirmed
 * against the price the client rendered first, so a stale or tampered client can’t buy
 * at a price the creator no longer offers (409), and an unaffordable one is a 400 —
 * the same "Insufficient balance" buyItem answers with.
 *
 * Ownership is recorded in `inventory_invention`; the creator is not sold their own
 * invention (they own it already, via CreatorPlayerId) and a re-buy is a 409 rather
 * than a second row. The invention’s `NumDownloads` counter is deliberately NOT
 * bumped: that column lives on the `invention` table the `api` worker owns, and this
 * worker only reads it.
 */
async function settleInventionPurchase(
	c: Context<App>,
	id: number,
	inventionId: number,
	requestedPrice: number
): Promise<SettledInventionPurchase | Response> {
	const invention = await getInventionById(c.env.DB, inventionId)
	if (invention === null) return c.json({ error: 'Invention not found' }, 404)
	// An unpublished invention is a draft: it isn't on sale, not even for free.
	if (!invention.IsPublished) return c.json({ error: 'Invention is not for sale' }, 403)
	if (invention.CreatorPlayerId === id) {
		return c.json({ error: 'Cannot buy your own invention' }, 400)
	}
	if (await ownsInvention(c.env.DB, id, inventionId)) {
		return c.json({ error: 'Already owned' }, 409)
	}

	// The price the client rendered must still be the stored one: a mismatch is a stale
	// catalog or a tampered request, never a sale.
	if (invention.Price !== requestedPrice) {
		return c.json({ error: 'Price has changed' }, 409)
	}

	const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
	// Inventions are priced in RecCenterTokens only — the store shows no other currency
	// for them, and `Price` carries no currency of its own to pick a different one from.
	const price = invention.Price
	if (price > 0) {
		// Debit the buyer atomically; false means they couldn't afford it and nothing
		// changed, so no ownership is recorded and the creator is not paid.
		const paid = await spendCurrency(
			c.env.DB,
			id,
			CurrencyType.RecCenterTokens,
			price,
			startingTokens
		)
		if (!paid) return c.json({ error: 'Insufficient balance' }, 400)
	}

	// Grant before paying out: these are three separate D1 writes with no transaction
	// around them, so order them by what a failure costs. A buyer who paid and got the
	// invention but left the creator unpaid is recoverable; a buyer charged for nothing
	// is not.
	await grantInvention(c.env.DB, id, inventionId)

	if (price > 0) {
		// Seed the creator's signup grant BEFORE crediting them: `creditCurrency` upserts
		// the balance row, and `ensureStartingBalances` is an INSERT OR IGNORE, so a
		// creator who had never touched their balance would otherwise have the row created
		// here and lose their starting tokens forever.
		await ensureStartingBalances(c.env.DB, invention.CreatorPlayerId, startingTokens)
		const creatorBalance = await creditCurrency(
			c.env.DB,
			invention.CreatorPlayerId,
			CurrencyType.RecCenterTokens,
			price,
			startingTokens
		)
		// The creator is a different, probably-online player with no response to read:
		// push the sale so it lands on their shown balance without a re-fetch. The frame
		// carries their resulting TOTAL (what `creditCurrency` returns), not the payout —
		// sending the payout would set their whole balance to it. A plain update rather
		// than a purchase frame: they sold, they didn't buy. Best-effort, as everywhere.
		await pushBalanceUpdate(
			c,
			invention.CreatorPlayerId,
			CurrencyType.RecCenterTokens,
			creatorBalance
		)
	}

	// Unlike buyItem — whose `Balance` is the change applied — the reference server
	// answers this one with the RESULTING total (a first read seeds the buyer's starting
	// grant, as everywhere else). The buyer's frame carries that same total, so the body
	// and the push land the client on one number.
	const balance = await getBalance(c.env.DB, id, CurrencyType.RecCenterTokens, startingTokens)
	// A free invention moved nothing, so there is no purchase to report.
	if (price > 0) {
		await pushBalancePurchase(c, id, CurrencyType.RecCenterTokens, -price, balance)
	}
	return { invention, balance }
}

/** One `false` per account id in a form or JSON body (`accountIds=1&accountIds=2`). */
async function falsePerAccount(req: Request): Promise<boolean[]> {
	const raw = await req.clone().text().catch(() => '')
	let ids: unknown[] = []
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | unknown[]
		ids = Array.isArray(parsed) ? parsed : ((parsed.accountIds ?? parsed.AccountIds ?? []) as unknown[])
	} catch {
		const form = new URLSearchParams(raw)
		ids = form.getAll('accountIds').concat(form.getAll('accountIds[]'))
		if (ids.length === 1 && String(ids[0]).includes(',')) ids = String(ids[0]).split(',')
	}
	return Array.isArray(ids) ? ids.map(() => false) : []
}

/** Real ownership for the Customize/profile item checks. The 2026 client asks these
 * before equipping an item; answering false made every owned item and default body
 * type open the purchase popup. Only the caller's own inventory is ever read. */
const DEFAULT_OWNED_DESCS: Set<string> = new Set(
    [...(defaultAvatarItems as unknown as Array<Record<string, unknown>>), ...(defaultBaseAvatarItems as unknown as Array<Record<string, unknown>>)]
        .map((item) => (typeof item?.AvatarItemDesc === 'string' ? item.AvatarItemDesc : ''))
        .filter((desc) => desc !== '')
)
function collectItemStrings(value: unknown, out: string[], depth = 0): void {
    if (depth > 4 || value === null || value === undefined) return
    if (typeof value === 'string') { if (value.length > 0 && value.length < 300 && !/^[0-9]+$/.test(value)) out.push(value); return }
    if (Array.isArray(value)) { for (const entry of value) collectItemStrings(entry, out, depth + 1); return }
    if (typeof value === 'object') { for (const entry of Object.values(value as Record<string, unknown>)) collectItemStrings(entry, out, depth + 1) }
}
function avatarDescFromValue(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) return ''
    const catalog = avatarItemCatalog as unknown as Array<Record<string, unknown>>
    if (catalog.some((item) => item.AvatarItemDesc === trimmed)) return trimmed
    const byId = catalog.find((item) => String(item.AvatarItemId ?? '') === trimmed)
    return typeof byId?.AvatarItemDesc === 'string' ? byId.AvatarItemDesc : trimmed
}
async function callerOwnsAvatarItem(c: Context<App>, accountId: number, values: string[]): Promise<boolean> {
    const descs = values.map(avatarDescFromValue).filter((value) => value !== '')
    // Default items are owned by everyone, and the client also asks by the
    // bare guid (the form OutfitSelections stores) — e.g. full-body pants
    // desc "7baec8d2-…,ead47c94-…" asked as "7baec8d2-…". Match any desc
    // segment for DEFAULT items only; inventory matching stays exact.
    if (descs.some((desc) => DEFAULT_OWNED_DESCS.has(desc) ||
        [...DEFAULT_OWNED_DESCS].some((owned) => owned.split(',').includes(desc)))) return true
    try {
        const owned = await getInventory(c.env.DB, accountId)
        const have = new Set(owned.map((item) => item.AvatarItemDesc))
        return descs.some((desc) => have.has(desc))
    } catch { return false }
}
async function callerOwnsEquipment(c: Context<App>, accountId: number, values: string[]): Promise<boolean> {
    try {
        const owned = await getEquipment(c.env.DB, accountId)
        const have = new Set(owned.map((item) => item.ModificationGuid))
        return values.some((value) => have.has(value.trim()))
    } catch { return false }
}
async function ownershipBulk(c: Context<App>, kind: 'avatar' | 'equipment'): Promise<Response> {
    const caller = await validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
    const raw = await c.req.text().catch(() => '')
    const strings: string[] = []
    let ids: number[] = []
    try {
        const parsed = JSON.parse(raw) as unknown
        collectItemStrings(parsed, strings)
        const body = (Array.isArray(parsed) || parsed === null ? {} : parsed) as Record<string, unknown>
        const rawIds = (body.accountIds ?? body.AccountIds ?? body.playerIds ?? body.PlayerIds ?? []) as unknown
        // collectItemStrings drops pure-numeric strings (so account ids are
        // not mistaken for items), but an explicit desc field may carry a
        // numeric AvatarItemId ("4321") — bulk must answer like single does.
        for (const key of ['avatarItemDesc', 'AvatarItemDesc', 'equipmentModificationGuid', 'EquipmentModificationGuid', 'itemDesc', 'desc']) {
            const v = body[key]
            if (typeof v === 'string' && v !== '') strings.push(v)
            else if (typeof v === 'number') strings.push(String(v))
        }
        if (Array.isArray(rawIds)) ids = rawIds.map((entry) => Number(entry)).filter((entry) => Number.isInteger(entry))
    } catch {
        const form = new URLSearchParams(raw)
        ids = form.getAll('accountIds').concat(form.getAll('accountIds[]'), form.getAll('playerIds'), form.getAll('PlayerIds')).flatMap((value) => String(value).split(',')).map((value) => Number(value.trim())).filter((entry) => Number.isInteger(entry))
        for (const [key, value] of form.entries()) if (!/id(s)?$/i.test(key)) strings.push(value)
    }
    const qIds = [...(c.req.queries('accountIds') ?? []), ...(c.req.queries('playerIds') ?? [])].flatMap((value) => String(value).split(',')).map((value) => Number(value.trim())).filter((entry) => Number.isInteger(entry))
    ids.push(...qIds)
    for (const key of ['avatarItemDesc', 'AvatarItemDesc', 'equipmentModificationGuid', 'EquipmentModificationGuid', 'itemDesc', 'desc']) {
        for (const value of c.req.queries(key) ?? []) strings.push(value)
        const single = c.req.query(key)
        if (single) strings.push(single)
    }
    if (ids.length === 0 && c.req.query('accountId')) ids.push(Number(c.req.query('accountId')))
    if (caller === null) return c.json(ids.map(() => false))
    const owned = kind === 'avatar' ? await callerOwnsAvatarItem(c, caller, strings) : await callerOwnsEquipment(c, caller, strings)
    return c.json(ids.map((id) => id === caller && owned))
}
async function ownershipSingle(c: Context<App>, kind: 'avatar' | 'equipment'): Promise<Response> {
    const caller = await validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
    if (caller === null) return c.json(false)
    const values = [c.req.param('a'), c.req.param('b')].filter((value): value is string => typeof value === 'string' && value.length > 0)
    const possible = values.map((value) => { try { return decodeURIComponent(value) } catch { return value } })
    const owned = kind === 'avatar' ? await callerOwnsAvatarItem(c, caller, possible) : await callerOwnsEquipment(c, caller, possible)
    return c.json(owned)
}

// Store catalog cache policy: the body is caller-independent — identity
// and client build are not inputs (storefrontAssetPath always serves the
// 2026 catalog; balances/ownership/Plus are separate endpoints, never in
// this body). The only variance is the storefront id + query slice, both
// in the URL, and weekend pricing, whose flip is bounded by the same
// 300s + SWR window clients already accepted. So the catalog is public:
// repeat Store opens across players can be served from the shared edge
// cache (scoped below) instead of re-parsing/enriching megabytes per open.
// Balances are realtime: no-store, always.
const STOREFRONT_CACHE = 'public, max-age=300, stale-while-revalidate=300'
function storefrontCacheHeaders(c: Context<App>) {
	c.header('Cache-Control', STOREFRONT_CACHE)
}

/**
 * Strong ETag for a serialized storefront body (SHA-256 of the exact bytes).
 * The main store catalog (sf3) is 4.4MB / 4006 items: without a validator,
 * every revalidation after the 300s freshness window re-downloads and
 * re-parses the whole catalog even when nothing changed. With one, a
 * conditional GET (`If-None-Match`) answers 304 with no body.
 *
 * Memoized on the body string itself (the in-isolate bytes memo hands back
 * the same string for repeat opens, so the identity/equality check is the
 * cheap path); only the last few bodies are kept, matching the bytes memo's
 * handful of live variants. A content hash — not release/weekend keying —
 * so a catalog change under the same release can never 304 a stale client.
 */
const storefrontEtags: Array<{ body: string; etag: string }> = []
async function storefrontEtag(body: string): Promise<string> {
	const hit = storefrontEtags.find((entry) => entry.body === body)
	if (hit) return hit.etag
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
	const etag = `"${Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')}"`
	storefrontEtags.unshift({ body, etag })
	if (storefrontEtags.length > 4) storefrontEtags.pop()
	return etag
}

/** Weak comparison of an `If-None-Match` header against a strong ETag (RFC 9110 §13.1.2). */
function ifNoneMatchMatches(c: Context<App>, etag: string): boolean {
	const header = c.req.header('if-none-match')
	if (!header) return false
	return header
		.split(',')
		.map((tag) => tag.trim().replace(/^W\//, ''))
		.some((tag) => tag === '*' || tag === etag)
}

/**
 * Serve a serialized storefront body with its ETag, answering a matching
 * conditional GET with 304 instead of re-sending megabytes the caller
 * already holds. Cache-Control is the caller's `storefrontCacheHeaders`.
 */
async function serveStorefrontBody(c: Context<App>, body: string) {
	const etag = await storefrontEtag(body)
	c.header('ETag', etag)
	if (ifNoneMatchMatches(c, etag)) return c.body(null, 304)
	return c.body(body, 200, { 'Content-Type': 'application/json' })
}

// strict: false so trailing-slash routes (e.g. `/gifts/consume/`, which the client
// posts with a trailing slash) match either form. Mirrors the `api` worker.
const app: Hono<App> = new Hono<App>({ strict: false })
	.use(
		'*',
		// middleware
		(c, next) =>
			useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
	)
	// Shared edge cache, scoped to the caller-independent storefront
	// catalog reads ONLY. Econ mixes those with per-player money/progress
	// reads (balance, buyInvention, challenge rotation — public only when
	// unauthenticated, per-player statuses when authed — adcarousel,
	// consumables), so this must never widen to a global '*': a URL-keyed
	// shared entry for any of those would serve one player's body to
	// another. The middleware additionally only stores GET 200s that
	// declare `public`.
	.use(
		'*',
		withPublicEdgeCache({
			fetchSelf: (request, env, ctx) => app.fetch(request, env as never, ctx as never),
			shouldCache: (c) =>
				/^\/api\/storefronts\/(v3\/giftdropstore\/[^/]+|v3\/(?!buyInvention$)[^/]+|v4\/room\/[^/]+)$/.test(
					c.req.path
				),
		})
	)

	.onError(withOnError())
	.notFound(withNotFound())

	// ---- 2026-client gaps ------------------------------------------------------------
	// Calls the May 2026 client makes on the Econ host that had no route, so they got the
	// JSON 404 envelope and the client logged "Malformed Response" (empty panels, dead
	// buttons). Each answers the type the client's RecNet wrapper deserializes.
	.get('/api/avatar/v1/lockeditems', (c) => c.json([]))
	.get('/api/CampusCard/PS5RecRoomPlusEnabledForAllPlayers', (c) => c.json(false))
	.get('/api/timeLimitedEvents', (c) => c.json([]))
	.get('/api/timeLimitedEvents/:id/myTeam', (c) => c.json([]))
	.get('/api/roomkeys/v1/owns', (c) => c.json(false))
	.post('/api/roomkeys/v1/owns/bulk', (c) => c.json([]))
	.get('/api/roomkeys/v1/purchased/:id', (c) => c.json(false))
	.get('/api/roomconsumables/v1/roomConsumable/:id/isOwned', (c) => c.json(false))
	.get('/api/roomcurrencies/v1/getBalance', (c) =>
		c.json({
			AccountId: Number(c.req.query('accountId') ?? 0) || 0,
			CurrencyId: c.req.query('currencyId') ?? '00000000-0000-0000-0000-000000000000',
			Balance: 0,
			ModifiedAt: new Date().toISOString(),
		})
	)
	// Gift / profile ownership checks: "does each of these players own item X". Answer one
	// bool per account asked about (all false: we don't expose other players' inventories).
    .post('/api/playeritems/v1/isavataritemowned/bulk', (c) => ownershipBulk(c, 'avatar'))
    .post('/api/playeritems/v1/isequipmentitemowned/bulk', (c) => ownershipBulk(c, 'equipment'))
    .get('/api/playeritems/v1/isavataritemowned/:a/:b', (c) => ownershipSingle(c, 'avatar'))
    .get('/api/playeritems/v1/isequipmentitemowned/:a/:b', (c) => ownershipSingle(c, 'equipment'))

	// Public consumable definitions used by the 2025 client to resolve backpack item
	// thumbnails and Unity models. Keep the serialized ConfigurationData intact: it carries
	// the Unity asset id and dependencies the client needs to load the actual model.
	.get(
		'/api/consumables/v1/all',
		describeRoute({
			tags: ['Consumables'],
			summary: 'All consumable definitions',
			description:
				'Public item definitions, including the Unity model configuration and local thumbnail fallback used by the 2025 client.',
			responses: { 200: json(JsonArray, 'Consumable item definitions') },
		}),
		(c) => {
			// Static definitions: let clients/edge cache instead of re-fetching
			// on every store open (Workers free-quota burn).
			c.header('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
			return c.json(
				consumableDefinitions.map((definition) => ({
					...definition,
					ThumbnailImageName: consumableThumbnailFor(definition),
				}))
			)
		}
	)
	.post(
		'/api/consumables/v1/query/bulk',
		describeRoute({
			tags: ['Consumables'],
			summary: 'Resolve consumable definitions in bulk',
			description:
				'Returns known consumable definitions for the requested item descriptors, preserving request order.',
			responses: { 200: json(JsonArray, 'Matching consumable item definitions') },
		}),
		async (c) => {
			const contentType = c.req.header('content-type') ?? ''
			let body: unknown
			if (contentType.includes('application/json')) {
				body = await c.req.json().catch(() => null)
			} else {
				body = await c.req.parseBody({ all: true }).catch(() => null)
			}
			const values = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
			const rawDescriptors =
				values.descriptors ??
				values['descriptors[]'] ??
				values.Descriptors ??
				values.ConsumableItemDesc ??
				values.ConsumableItemDescs ??
				values.ConsumableItemDescriptions
			const descriptors = Array.isArray(rawDescriptors)
				? rawDescriptors.filter((value): value is string => typeof value === 'string')
				: typeof rawDescriptors === 'string'
					? [rawDescriptors]
					: []
			return c.json(
				descriptors.flatMap((descriptor) => {
					const definition = consumableDefinitionsByDesc.get(descriptor)
					return definition
						? [{ ...definition, ThumbnailImageName: consumableThumbnailFor(definition) }]
						: []
				})
			)
		}
	)

	// A batch lookup of LOCKED avatar items — the client posts the descs it wants the locked
	// state for and expects the matching item records back, as a BARE ARRAY.
	//
	// Filtered by exact `AvatarItemDesc`, matching the reference implementation: it walks its
	// own item list and keeps the entries whose desc appears in the posted set. Two consequences
	// of copying that shape rather than the obvious one:
	//
	//  - Order is the CATALOGUE's, not the request's, because the filter iterates the catalogue.
	//    A caller must not read the response positionally against what it asked for.
	//  - The match is the WHOLE desc, not the base asset. `<base>,,,` and `<base>,<colour>,` are
	//    different items and only the one asked for comes back.
	//
	// An EMPTY or absent list means everything, again as the reference does — that is its "give
	// me the catalogue" case rather than a degenerate "match nothing".
	//
	// Unknown descs are simply absent from the response; a miss is not an error. Nothing records
	// a LOCK yet, so what comes back is the item records rather than a genuine locked answer.
	//
	// POST only, despite the reference declaring it `[HttpGet]` with a `[FromBody]` parameter —
	// a combination the fetch standard forbids, so a GET could never carry the descs it needs.
	//
	// NOTE: the `api` worker has a route of this same path that answers `[]`. The client asks
	// THIS host, so that one is unreached; they must be reconciled before either is taken for
	// real behaviour.
	.post(
		'/api/avatar/v1/lockeditems/bulk',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Locked avatar items in bulk',
			description: [
				'Resolves `AvatarItemDescriptions` against the bundled item catalogue and answers the',
				'matching records as a bare array. The match is on the WHOLE `AvatarItemDesc`, so a',
				'colourway is not found by its base asset alone.',
				'An empty or absent list answers the WHOLE catalogue, which is the reference’s own',
				'behaviour rather than a degenerate empty match.',
				'Results come back in CATALOGUE order, not request order — the filter walks the',
				'catalogue — so the response must not be read positionally. Unknown descs are simply',
				'absent; a miss is not an error.',
				'Nothing records a LOCK yet, so what comes back is the item records rather than a',
				'genuine locked/unlocked answer.',
			].join(' '),
			requestBody: jsonBody(LockedItemsBulkRequest, 'The descs to resolve'),
			responses: { 200: json(JsonArray, 'The matching items, in catalogue order') },
		}),
		async (c) => {
			const body = (await c.req.json().catch(() => null)) as {
				AvatarItemDescriptions?: unknown
			} | null
			const requested = Array.isArray(body?.AvatarItemDescriptions)
				? body.AvatarItemDescriptions.filter((d): d is string => typeof d === 'string')
				: []
			// Catalogue data is static per deploy: let the edge and the client cache it
			// instead of re-downloading 1.4 MB on every Customize open.
			c.header('Cache-Control', STATIC_CATALOG_CACHE)
			if (requested.length === 0) return c.json(avatarItemCatalog)

			// A Set rather than `Array.includes` per item: the client posts hundreds of descs
			// against a catalogue of thousands, and the reference's nested scan is quadratic.
			const wanted = new Set(requested)
			return c.json(avatarItemCatalog.filter((item) => wanted.has(item.AvatarItemDesc)))
		}
	)

	// Default-unlocked avatar items, served from the bundled static JSON.
	.get(
		'/api/avatar/v1/defaultunlocked',
		listRoute('Default-unlocked avatar items', 'The bundled default avatar-item catalog'),
		() => staticCatalogResponse(DEFAULT_AVATAR_ITEMS_JSON)
	)

	// The base items UGC clothing is built on top of — served from bundled static JSON,
	// separate from the `defaultunlocked` catalog. No auth.
	.get(
		'/api/avatar/v1/defaultbaseavataritems',
		listRoute('Default base avatar items', 'The bundled base items UGC clothing builds on'),
		() => staticCatalogResponse(DEFAULT_BASE_AVATAR_ITEMS_JSON)
	)

	// The player's avatar items — the items they've bought (from `buyItem`, stored in
	// the inventory table) prepended to the default catalog. A player who has bought
	// nothing gets just the catalog.
	.get(
		'/api/avatar/v4/items',
		describeRoute({
			tags: ['Avatar'],
			summary: 'The player’s avatar items',
			description: [
				'The items the player has bought (from buyItem, in the inventory table) prepended',
				'to the default catalog. A player who has bought nothing gets just the catalog.',
				'Both sources are projected into the camelCase v4 DTO — the sibling item endpoints',
				'(`defaultunlocked`, `defaultbaseavataritems`) serve their records raw instead.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(AvatarItemV4Dto.array(), 'Owned items followed by the default catalog'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const owned = await getInventory(c.env.DB, id)
			// Default half is a constant projection — computed once per isolate
			// (see DEFAULT_AVATAR_ITEMS_V4) instead of remapping the whole bundled
			// catalog behind every player's owned list.
			return c.json([...owned.map(toAvatarItemV4), ...DEFAULT_AVATAR_ITEMS_V4])
		}
	)

	// The player's owned custom avatar items. [Authorize]; the paginated envelope. What the
	// caller has BOUGHT through bulkpurchase (`inventory_custom`) plus what they CREATED, each
	// the whole `CustomAvatarItem` record out of the item table. The client downloads these
	// when custom-item creation is allowed; a 404 here surfaces as "Failed to download
	// unlocked avatar items".
	.get(
		'/econ/customAvatarItems/v1/owned',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Owned custom avatar items',
			description: [
				'The custom avatar items the caller owns — bought (`POST /api/items/bulkpurchase` with',
				'a guid-keyed line) or created (`CreatorAccountId`, drafts included) — each as its full',
				'`CustomAvatarItem` record out of the `custom_avatar_item` table, oldest first by when',
				'it became theirs, in the `{ Results, TotalResults }` envelope. No paging is applied',
				'(the client sends none), so `TotalResults` is the list’s length.',
				'`unityAssetTarget` 2 (Android/Oculus) serves each save’s `UnityAsset`/`UnityAsset2`',
				'under `quest/`, the Android build of the same assetbundle — the same switch `api`’s',
				'search and bulk reads make; 0 (PC), any other value, and none get the names as stored.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(CustomAvatarItemsResponse, 'The owned items'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// Legacy purchases predate CAI ownership: own each legacy item's mapped CAI too, so
			// the 2026 Backpack and store see them as owned. Only MISSING rows are
			// written: this used to INSERT OR IGNORE the player's whole legacy set
			// in serial 50-row batches on EVERY owned read (a write transaction
			// per Backpack/Store open, growing with their inventory). The existing
			// ids are read in parallel with the legacy inventory, so the common
			// already-backfilled case is two parallel reads and no writes.
			const [legacy, existingRows] = await Promise.all([
				getInventory(c.env.DB, id),
				c.env.DB.prepare(
					'SELECT custom_avatar_item_id FROM inventory_custom WHERE account_id = ?1'
				)
					.bind(id)
					.all<{ custom_avatar_item_id: string }>()
					.catch(() => ({ results: [] as Array<{ custom_avatar_item_id: string }> })),
			])
			const existing = new Set((existingRows.results ?? []).map((r) => r.custom_avatar_item_id))
			const backfill = [
				...new Set(
					legacy
						.map((item) => LEGACY_DESC_TO_CAI[item.AvatarItemDesc as string])
						.filter((cai): cai is string => typeof cai === 'string' && !existing.has(cai))
				),
			]
			if (backfill.length) {
				const now = new Date().toISOString()
				const stmt = c.env.DB.prepare(
					'INSERT OR IGNORE INTO inventory_custom (account_id, custom_avatar_item_id, acquired_at) VALUES (?1, ?2, ?3)'
				)
				for (let i = 0; i < backfill.length; i += 50) {
					await c.env.DB.batch(backfill.slice(i, i + 50).map((cai) => stmt.bind(id, cai, now)))
				}
			}
			const owned = await getOwnedCustomAvatarItems(c.env.DB, id)
			// The client renders what the player is WEARING from this list, and it is read before
			// any `api` lookup — so a Quest served PC names here downloads PC assetbundles however
			// the search and bulk reads answer.
			const Results = isQuestAssetTarget(c.req.query('unityAssetTarget'))
				? owned.map(toQuestCustomAvatarItem)
				: owned
			return c.json({ Results, TotalResults: Results.length })
		}
	)

	// Developer items (rarity -1 catalog rows) are never sold in storefronts — this grants
	// every one of them into the caller's inventory so the client's dev-only UI has items
	// to show. Gated to developer accounts; the grant upserts on
	// (account_id, avatar_item_desc), so re-calling refreshes the stored DTOs rather than
	// duplicating rows.
	.post(
		'/api/devitems/grant',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Grant developer items',
			description: [
				'Grants every developer/unreleased catalog row (rarity -1, kind avatar_item)',
				'into the caller’s inventory. These rows are excluded from every storefront, so',
				'this is the only way they land in an inventory. Requires the developer role —',
				'the account the revival operator plays on (account 1) always holds it.',
				'Idempotent: re-granting upserts the stored DTOs.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(DevItemsGrantResponse, 'The granted item keys'),
				401: UNAUTHORIZED_RESPONSE,
				403: { description: 'The caller is not a developer (empty body)' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// `getAccount` overlays the owner account's admin flags, so account 1 always passes.
			const account = await getAccount(c.env.DB, id)
			if (account?.isDeveloper !== true) return c.body(null, 403)
			const rows = await getDevCatalogItems(c.env.DB)
			const granted: string[] = []
			for (const row of rows) {
				const item = toCatalogAvatarItem(row)
				await grantItem(c.env.DB, id, {
					AvatarItemType: item.AvatarItemType,
					AvatarItemDesc: item.AvatarItemDesc,
					PlatformMask: item.PlatformMask,
					FriendlyName: item.FriendlyName,
					Tooltip: item.Tooltip ?? '',
					Rarity: item.Rarity,
				})
				granted.push(row.item_key)
			}
			return c.json({ grantedCount: granted.length, granted })
		}
	)

	// The player's objectives progress. Serves a static JSON file verbatim with
	// no auth — same default for everyone until there's a DB binding to track
	// per-player progress.
	.get(
		'/api/objectives/v1/myprogress',
		describeRoute({
			tags: ['Econ'],
			summary: 'Objectives progress',
			description:
				'Per-player objective progress. Authenticated callers get their stored progress merged over the bundled default; unauthenticated get the default.',
			security: OPTIONAL_AUTHED,
			responses: { 200: json(JsonObject, 'The player’s objectives progress') },
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return c.json(myProgress)
			// Merge stored progress over the static default
			const [statuses, groupStatuses] = await Promise.all([
				getObjectiveStatuses(c.env.DB, accountId),
				getObjectiveGroupStatuses(c.env.DB, accountId),
			])
			if (statuses.size === 0 && groupStatuses.size === 0) return c.json(myProgress)
			return c.json({
				Objectives: (myProgress.Objectives as Array<Record<string, unknown>>).map((obj) => {
					const key = `${obj.Group}:${obj.Index}`
					const stored = statuses.get(key)
					if (!stored) return obj
					return {
						...obj,
						Progress: stored.progress,
						IsCompleted: stored.isCompleted,
						HasClaimedReward: stored.hasClaimedReward,
					}
				}),
				ObjectiveGroups: (myProgress.ObjectiveGroups as Array<Record<string, unknown>>).map(
					(grp) => {
						const stored = groupStatuses.get(Number(grp.Group))
						if (!stored) return grp
						return {
							...grp,
							IsCompleted: stored.isCompleted,
							ClearedAt: stored.clearedAt,
						}
					}
				),
			})
		}
	)

	// Clears a group of objectives. Deletes the player's progress for that group.
	// Accepts GET or POST since the client may use either.
	.on(
		['GET', 'POST'],
		'/api/objectives/v1/cleargroup',
		describeRoute({
			tags: ['Econ'],
			summary: 'Clear an objectives group',
			description: 'Deletes the player’s progress for the given group. Accepts GET or POST.',
			security: AUTHED,
			responses: { 200: json(z.object({ Group: z.number().int(), IsCompleted: z.boolean(), ClearedAt: z.string() }), 'Cleared objective group') },
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return c.json({ error: 'Unauthorized' }, 401)
			// Group may come from query or body
			const url = new URL(c.req.url)
			const groupParam = url.searchParams.get('group')
			let group = groupParam ? Number(groupParam) : 0
			if (!groupParam) {
				try {
					const body = await c.req.json<{ Group?: string | number }>()
					group = Number(body.Group) || 0
				} catch {
					// No body, use 0
				}
			}
			await clearObjectiveGroup(c.env.DB, accountId, group)
			// The 2026 client deserializes a single ObjectiveGroupProgress, not an array.
			// Clearing deletes the stored completion, so report its reset state.
			return c.json({ Group: group, IsCompleted: false, ClearedAt: new Date().toISOString() })
		}
	)

	// Complete an objectives group and claim the reward. The client calls this after
	// updateobjective returns isCompleted: true. Grants a gift box reward for completing
	// all daily objectives in the group.
	.post(
		'/api/objectives/v1/completegroup',
		describeRoute({
			tags: ['Econ'],
			summary: 'Complete an objectives group and claim reward',
			description: [
				'Marks the group as completed (if not already) and grants the daily reward.',
				'Returns the granted gift box details.',
			].join(' '),
			security: AUTHED,
			responses: { 200: json(JsonObject, 'The completion result with reward') },
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return c.json({ error: 'Unauthorized' }, 401)
			const body = await c.req
				.json<{ Group?: string | number; group?: string | number }>()
				.catch(() => ({}) as Record<string, never>)
			const group = Number(body.Group ?? body.group) || 0
			// Anticheat: group must exist in server config and every objective
			// in it must be complete in stored progress; reward claim is
			// once per UTC day and survives cleargroup.
			const groupObjectives = (myProgress.Objectives as Array<Record<string, unknown>>).filter(
				(o) => Number(o.Group) === group
			)
			const statuses = await getObjectiveStatuses(c.env.DB, accountId)
			const allComplete =
				groupObjectives.length > 0 &&
				groupObjectives.every(
					(o) => statuses.get(`${group}:${Number(o.Index)}`)?.isCompleted === true
				)
			if (!allComplete) {
				return c.json({ group, isCompleted: false, rewardGranted: false, message: 'Objectives not complete' })
			}
			await completeObjectiveGroup(c.env.DB, accountId, group)
			const wasFirst = await claimObjectiveGroupReward(c.env.DB, accountId, group)
			if (!wasFirst) {
				return c.json({
					group,
					isCompleted: true,
					rewardGranted: false,
					message: 'Group already completed',
				})
			}
			try {
				const rewardTokens = 500 // Daily completion bonus
				// Actually credit the tokens this response promises. Seed the signup
				// grant first so a never-touched balance keeps it (same rule as the
				// game-reward currency path), then push the new total.
				const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
				await ensureStartingBalances(c.env.DB, accountId, startingTokens)
				const balance = await creditCurrency(
					c.env.DB,
					accountId,
					CurrencyType.RecCenterTokens,
					rewardTokens,
					startingTokens
				)
				await pushBalanceUpdate(c, accountId, CurrencyType.RecCenterTokens, balance)
				return c.json({
					group,
					isCompleted: true,
					rewardGranted: true,
					rewardTokens,
					message: `Daily objectives complete! +${rewardTokens} tokens`,
				})
			} catch (e) {
				console.error('Failed to grant daily reward:', e)
				return c.json({
					group,
					isCompleted: true,
					rewardGranted: false,
					message: 'Group completed but reward grant failed',
				})
			}
		}
	)

	// Report one objective's progress. The client posts the whole objective as it now
	// sees it (Index/Group identify it within `myprogress`) and reads back the state of
	// the GROUP that objective belongs to — camelCase here, unlike the PascalCase body it
	// posted. Persists per-player progress; when all objectives in the group are complete,
	// marks the group completed so the reward-claim flow fires.
	.post(
		'/api/objectives/v1/updateobjective',
		describeRoute({
			tags: ['Econ'],
			summary: 'Report objective progress',
			description: [
				'Persists the player’s objective progress. When all objectives in the group are',
				'complete, marks the group completed (isCompleted: true) so the client’s',
				'reward-claim flow fires.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(UpdateObjectiveRequest, 'The objective as the client now sees it'),
			responses: { 200: json(UpdateObjectiveResponse, 'The group state after the update') },
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return c.json({ error: 'Unauthorized' }, 401)
			const body = await c.req
				.json<{
					Index?: number
					Group?: string | number
					Progress?: number
					VisualProgress?: number
					IsCompleted?: boolean
					HasClaimedReward?: boolean
				}>()
				.catch(() => ({}) as Record<string, never>)
			const group = Number(body.Group) || 0
			const index = Number(body.Index) || 0
			const progress = Number(body.Progress) || 0
			const isCompleted = body.IsCompleted === true
			const hasClaimedReward = body.HasClaimedReward === true
			// Anticheat: only server-configured objectives exist.
			const known = (myProgress.Objectives as Array<Record<string, unknown>>).some(
				(o) => Number(o.Group) === group && Number(o.Index) === index
			)
			if (!known) {
				return c.json({ group, isCompleted: false, clearedAt: new Date().toISOString() })
			}
			// Persist the objective progress
			await recordObjectiveProgress(
				c.env.DB,
				accountId,
				group,
				index,
				progress,
				isCompleted,
				hasClaimedReward
			)
			// Check if all objectives in this group are now complete
			// For now, we trust the client's isCompleted flag for this objective.
			// A full check would require knowing all objectives in the group from config.
			// If the client says this objective is complete, check if the group is done.
			let groupCompleted = false
			let clearedAt: string | null = null
			const groupObjectives = (myProgress.Objectives as Array<Record<string, unknown>>).filter(
				(o) => Number(o.Group) === group
			)
			const objStatuses = await getObjectiveStatuses(c.env.DB, accountId)
			const allComplete =
				groupObjectives.length > 0 &&
				groupObjectives.every(
					(o) => objStatuses.get(`${group}:${Number(o.Index)}`)?.isCompleted === true
				)
			if (allComplete) {
				await completeObjectiveGroup(c.env.DB, accountId, group)
				groupCompleted = true
				const groupStatuses = await getObjectiveGroupStatuses(c.env.DB, accountId)
				clearedAt = groupStatuses.get(group)?.clearedAt ?? new Date().toISOString()
				// If this was the first completion, the reward should be granted.
				// The client will call completegroup to claim it.
			} else {
				const groupStatuses = await getObjectiveGroupStatuses(c.env.DB, accountId)
				const status = groupStatuses.get(group)
				groupCompleted = status?.isCompleted ?? false
				clearedAt = status?.clearedAt ?? null
			}
			return c.json({
				group,
				isCompleted: groupCompleted,
				clearedAt: clearedAt ?? new Date().toISOString(),
			})
		}
	)

	// The player's avatar, stored as a JSON blob on their account row. Falls back
	// to the default outfit when they haven't saved one — the client's parser NREs
	// on an empty OutfitSelections (real RecNet never returns one).
	.get(
		'/api/avatar/v2',
		describeRoute({
			tags: ['Avatar'],
			summary: 'The player’s own avatar',
			description: [
				'The avatar JSON blob stored on the account row, or the default outfit when none is',
				'saved (the client NREs on an empty OutfitSelections).',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'The stored avatar blob (or the default)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json((await getAvatar(c.env.DB, id)) ?? defaultAvatar)
		}
	)

	// Save the player's avatar. [Authorize]. Stores the posted JSON payload verbatim
	// on the account row and echoes it back. 400 on a non-object body; 404 when the
	// caller has no account row to attach it to.
	.post(
		'/api/avatar/v2/set',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Save the player’s avatar',
			description: 'Stores the posted JSON blob verbatim on the account row and echoes it back.',
			security: AUTHED,
			requestBody: jsonBody(OpaqueJsonBody, 'The avatar blob'),
			responses: {
				200: json(JsonObject, 'The saved avatar (echoed back)'),
				400: { description: 'Body was not a JSON object (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
				404: { description: 'No account row to attach it to (empty body)' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const avatar = await postedObjectBody(c)
			if (avatar === null) {
				return c.body(null, 400)
			}
			if (!(await setAvatar(c.env.DB, id, avatar))) return c.body(null, 404)
			return c.json(avatar)
		}
	)

	// NUX checklist — the client fetches this on the econ host during load, on either
	// version path. A 404 here can abort the load orchestration before matchmake. We
	// serve the default brand-new-account list to everyone: nothing records per-player
	// checklist progress yet, so it never shrinks as steps are done.
	.on(
		'GET',
		['/api/checklist/v1/current', '/api/checklist/v2/current'],
		describeRoute({
			tags: ['Econ'],
			summary: 'NUX checklist',
			description:
				'The new-user checklist, as the default brand-new-account list — nothing records ' +
				'per-player progress yet, so the same rows come back however much the player has ' +
				'done. `Objective` is an `ObjectiveType` ordinal the client matches its own ' +
				'progress events against. v1 and v2 serve the same list.',
			security: AUTHED,
			responses: {
				200: json(ChecklistEntry.array(), 'The checklist rows, in `Order`'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json(DEFAULT_CHECKLIST)
		}
	)

	// Mark a checklist row done. [Authorize]. Records completion once-only per row
	// (idempotent via checklist_status table) and returns a zero-grant envelope.
	// No tokens, XP, or gift box are granted: no authentic reward contract exists
	// for NUX checklist completion (the 2025 game disabled the new-player checklist
	// server-side), so inventing a reward would fabricate game data.
	.on(
		'POST',
		['/api/checklist/v1/complete', '/api/checklist/v2/complete'],
		describeRoute({
			tags: ['Econ'],
			summary: 'Complete a checklist row',
			description:
				'Marks a NUX checklist row done, once-only per row (idempotent). Grants ' +
				'nothing — no authentic reward contract exists for checklist completion, ' +
				'so no tokens, XP, or gift box are invented. v1 and v2 behave alike.',
			security: AUTHED,
			requestBody: jsonBody(CompleteChecklistRequest, 'Which row was completed — `{ ItemIndex }`'),
			responses: {
				200: json(ChecklistCompleteResponse, 'The balance-update envelope with the grant'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// The body names the row (`{ ItemIndex: 1 }`, or `Id` as a fallback).
			const body = await c.req.json().catch(() => ({}))
			const itemIndex =
				typeof body.ItemIndex === 'number'
					? body.ItemIndex
					: typeof body.Id === 'number'
						? body.Id
						: -1
			if (itemIndex < 0) {
				return c.json({
					BalanceUpdates: [{ UpdateResponse: CHECKLIST_REWARD_CONTEXT, Data: [] }],
					Balance: 0,
					CurrencyType: CurrencyType.RecCenterTokens,
					BalanceType: -2,
				})
			}
			// Idempotency: check if already completed
			const db = c.env.DB
			const existing = await db
				.prepare('SELECT 1 FROM checklist_status WHERE account_id = ? AND item_index = ?')
				.bind(id, itemIndex)
				.first()
			if (existing) {
				// Already completed: return zero-grant envelope (idempotent)
				return c.json({
					BalanceUpdates: [{ UpdateResponse: CHECKLIST_REWARD_CONTEXT, Data: [] }],
					Balance: 0,
					CurrencyType: CurrencyType.RecCenterTokens,
					BalanceType: -2,
				})
			}
			// Record completion. No reward is granted here: no authentic contract
			// exists for checklist-completion rewards, so inventing tokens/XP (or a
			// gift box wrapping them) would fabricate game data.
			await db
				.prepare(
					'INSERT INTO checklist_status (account_id, item_index, completed_at) VALUES (?, ?, ?)'
				)
				.bind(id, itemIndex, new Date().toISOString())
				.run()
			return c.json({
				BalanceUpdates: [{ UpdateResponse: CHECKLIST_REWARD_CONTEXT, Data: [] }],
				Balance: 0,
				CurrencyType: CurrencyType.RecCenterTokens,
				BalanceType: -2,
			})
		}
	)

	// The caller's item wishlist. [Authorize]. Entries served as posted to /wishlist/add.
	.get(
		'/api/itemWishlists/v1/wishlist/me',
		listRoute('The player’s item wishlist', 'Entries as posted to /wishlist/add', true),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json(await getWishlist(c.env.DB, id))
		}
	)

	// Another player's item wishlist, by account id — what the client reads to show what
	// somebody else is hoping for (and to mark items in the store as already wished for).
	// Empty like `/me`: nothing stores wishlists, so there is nothing to show for anyone.
	//
	// Registered AFTER `/me` so that path stays its own route rather than being read as an
	// account id — the pattern here is digits-only, so it could not swallow `me`, but the
	// order also says which is the special case.
	.get(
		'/api/itemWishlists/v1/wishlist/:accountId{[0-9]+}',
		describeRoute({
			tags: ['Econ'],
			summary: 'Another player’s item wishlist',
			description: [
				'The wishlist of the account named in the path, as a bare array. Empty for now —',
				'nothing on this server stores wishlists, so every player’s is empty, and an empty',
				'list is what the client renders as “nothing wished for” where a 404 would read as a',
				'failed load.',
			].join(' '),
			security: AUTHED,
			parameters: [
				{
					name: 'accountId',
					in: 'path',
					required: true,
					description: 'The account whose wishlist to read',
					schema: { type: 'string', pattern: '^[0-9]+$' },
				},
			],
			responses: {
				200: json(JsonArray, 'That player’s wishlist — empty for now'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json(await getWishlist(c.env.DB, Number.parseInt(c.req.param('accountId'), 10)))
		}
	)

	// Wish for an item. [Authorize]. Form (or JSON) naming the item by whichever
	// id the store tile had; enveloped ack like the consume routes. This route
	// was missing entirely — the store's wishlist button posted into a 404.
	.post(
		'/api/itemWishlists/v1/wishlist/add',
		describeRoute({
			tags: ['Econ'],
			summary: 'Add an item to the caller’s wishlist',
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'Success envelope; value is the stored entry'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const entry = await addToWishlist(c.env.DB, id, await wishlistFields(c))
			return c.json({
				success: entry !== null,
				error: entry === null ? 'No item id in request' : '',
				value: entry,
			})
		}
	)

	// Un-wish an item. [Authorize]. A POST, not DELETE (the client's shape).
	.post(
		'/api/itemWishlists/v1/wishlist/remove',
		describeRoute({
			tags: ['Econ'],
			summary: 'Remove an item from the caller’s wishlist',
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'Success envelope'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			await removeFromWishlist(c.env.DB, id, await wishlistFields(c))
			return c.json({ success: true, error: '', value: null })
		}
	)

	// Per-player "has it wished for" booleans for one item. [Authorize]. Body
	// names the item plus AccountIds/PlayerIds (JSON array or comma list).
	.post(
		'/api/itemWishlists/v1/isonwishlist/bulk',
		describeRoute({
			tags: ['Econ'],
			summary: 'Which players have an item on their wishlist',
			security: AUTHED,
			responses: {
				200: json(JsonArray, '[{AccountId, IsOnWishlist}] in request order'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const fields = await wishlistFields(c)
			const rawIds = fields.AccountIds ?? fields.PlayerIds ?? fields.accountIds ?? []
			const accountIds = (Array.isArray(rawIds) ? rawIds : String(rawIds).split(','))
				.map((v) => Number.parseInt(String(v), 10))
				.filter((v) => Number.isInteger(v) && v > 0)
			return c.json(await isOnWishlistBulk(c.env.DB, accountIds, fields))
		}
	)

	// The player's saved outfits. [Authorize]. Served back as the client posted them
	// (see /saved/set); a player who has saved none gets [].
	.get(
		'/api/avatar/v3/saved',
		describeRoute({
			tags: ['Avatar'],
			summary: 'The player’s saved outfits',
			description: 'Served back as the client posted them (see /saved/set); [] when none.',
			security: AUTHED,
			responses: {
				200: json(JsonArray, 'Saved outfits (empty when none)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json(await getOutfits(c.env.DB, id))
		}
	)

	// Save an outfit into one of the player's slots. [Authorize]. The posted `Slot` is
	// the slot to write, and re-saving a slot overwrites it — that's the avatar screen's
	// "save over this outfit". The payload is stored verbatim and echoed back: its inner
	// fields (OutfitSelectionsV2, FaceFeatures, …) are JSON-in-a-string from the client's
	// own serializer, so re-encoding them risks handing back something it can't parse.
	//
	// A missing/non-integer `Slot` is a 400 rather than a default slot — guessing would
	// silently overwrite an outfit the player didn't mean to touch.
	//
	// v3 and v4 share this handler: newer clients POST to /v4/saved/set with the same
	// payload shape (Slot, PreviewImageName, OutfitSelections(V2), FaceFeatures, Skin/HairColor,
	// CustomAvatarItems) and expect the same slot-overwrite semantics, so they store into the
	// same outfit table and read back through /api/avatar/v3/saved.
	.post(
		'/api/avatar/v3/saved/set',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Save an outfit into a slot',
			description: [
				'Writes the posted outfit into the given `Slot` (overwriting it) and echoes it back.',
				'The payload is stored verbatim — its inner fields are JSON-in-a-string from the',
				'client’s own serializer. A missing/non-integer `Slot` is a 400 (guessing would',
				'silently overwrite another outfit).',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(SaveOutfitRequest, 'The outfit, with a target Slot'),
			responses: {
				200: json(JsonObject, 'The saved outfit (echoed back)'),
				400: { description: 'Non-object body or missing/non-integer Slot (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const result = await persistPostedOutfit(c)
			if (result instanceof Response) return result
			return c.json(result)
		}
	)

	// v4 of the save-outfit route. Same payload, table and slot-overwrite semantics as v3
	// (see above) — newer clients moved to /v4/saved/set. The one difference is the response:
	// v4 answers a lean `{ Success, Slot }` acknowledgement rather than echoing the whole
	// outfit back. The outfit is read back through /api/avatar/v3/saved either way.
	.post(
		'/api/avatar/v4/saved/set',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Save an outfit into a slot (v4)',
			description: [
				'Writes the posted outfit into the given `Slot` (overwriting it), same as',
				'`POST /api/avatar/v3/saved/set`, but answers a lean `{ Success, Slot }` ack instead',
				'of echoing the outfit. A missing/non-integer `Slot` is a 400.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(SaveOutfitRequest, 'The outfit, with a target Slot'),
			responses: {
				200: json(SaveOutfitV4Response, 'Save acknowledgement'),
				400: { description: 'Non-object body or missing/non-integer Slot (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const result = await persistPostedOutfit(c)
			if (result instanceof Response) return result
			return c.json({ Success: true, Slot: result.Slot })
		}
	)

	// Pending avatar gifts for the player — the unopened gift boxes from their purchases
	// (and, once gifting lands, from other players). [Authorize]. The client opens each
	// box and consumes it via the consume route below; the item itself was already
	// granted at purchase, so an unopened box is cosmetic.
	.get(
		'/api/avatar/v2/gifts',
		describeRoute({
			tags: ['Gifts'],
			summary: 'Pending gift boxes',
			description: [
				'The player’s unopened gift boxes from their purchases (and, later, from other',
				'players). The item was already granted at purchase, so an unopened box is cosmetic.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(JsonArray, 'Unopened gift boxes (empty when none)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const gifts = await getPendingGifts(c.env.DB, id)
			return c.json(
				gifts.map((gift) => {
					const g = gift as typeof gift & { CustomAvatarItemId?: string | null }
					if (g.CustomAvatarItemId) return gift
					const cai = caiIdForDrop(g as never)
					return cai ? { ...gift, CustomAvatarItemId: cai } : gift
				})
			)
		}
	)

	// Open (consume) a gift box. [Authorize]. The client posts this on the econ host after
	// the box animation, form-encoded as `Id=<giftId>&UnlockedLevel=<n>`. Opening just
	// deletes the box — the item was granted into the inventory at purchase, so there's
	// nothing to grant here — an avatar-item drop was granted into the inventory table and a
	// consumable drop into the consumable table, both at purchase. (`UnlockedLevel`, a
	// consumable-level hint, is unused.)
	//
	// Always answers 200 with the `{ error, success, value }` envelope — even with no token,
	// a zero id, or a box that is already gone. A captured real consume returns this envelope,
	// not an empty body: the client parses it to finish opening the box, so a bare 200 reads
	// as a failure and the consumable never finishes unlocking. Opening GRANTS the box's
	// contents (exactly once — the grants and the delete commit together) and the delete
	// is scoped to the caller's account, so an unauthenticated or mismatched call is
	// simply a no-op. Mirrors the same route on the `api` worker (the client may call
	// either host).
	.post(
		'/api/avatar/v2/gifts/consume',
		describeRoute({
			tags: ['Gifts'],
			summary: 'Open (consume) a gift box',
			description: [
				'Grants the box’s contents (exactly once) and deletes it. Always answers the',
				'`{ error, success, value }` envelope with HTTP 200 — even with no token, a zero id,',
				'or a box already gone — because the client parses it to finish opening the box. The',
				'open is scoped to the caller; opening someone else’s box is 403. Also served by',
				'the `api` worker.',
			].join(' '),
			requestBody: form(ConsumeGiftRequest, 'The gift-box id'),
			responses: {
				200: json(ConsumeEnvelope, 'Success envelope'),
				403: { description: 'The box belongs to another player (empty body)' },
			},
		}),
		async (c) => {
			const id = await authedId(c)
			const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
			const giftId = typeof body.Id === 'string' ? Number.parseInt(body.Id, 10) || 0 : 0
			if (id !== null && giftId !== 0) {
				// Boxes stored before CAI ids were carried: own the item's CAI as well.
				const before = await getGift(c.env.DB, giftId)
				if (before !== null && before.accountId === id) {
					const cai = caiIdForDrop(before.gift as never)
					if (cai) await grantCustomAvatarItem(c.env.DB, id, cai)
				}
				// Scoped open: grants the box's contents and deletes it, exactly once. A
				// returned result means it was theirs and is now consumed.
				const opened = await openGiftBox(c.env.DB, id, giftId)
				if (opened !== null) {
					// XP from the box moves the level bar/nametag NOW via hub push;
					// without it they stay stale until the next room switch re-reads.
					if (opened.progression !== null) {
						await pushProgressionUpdate(c, id, opened.progression)
					}
					// If the box carried a consumable, tell the client it now has it (so it shows
					// up in inventory without a refetch). Avatar-item boxes carry no ConsumableItemDesc.
					if (opened.consumable !== null && opened.consumableMappingId !== null) {
						await pushConsumableAdded(c, id, {
							mappingId: opened.consumableMappingId,
							consumableItemDesc: opened.consumable.itemDesc,
							count: opened.consumable.count,
							preExistingCount: opened.consumablePreExistingCount,
						})
					}
				} else {
					// Nothing was consumed: either the box is already gone (a harmless no-op —
					// re-opening your own consumed box still succeeds) or it belongs to another
					// player, which is forbidden.
					const other = await getGift(c.env.DB, giftId)
					if (other !== null && other.accountId !== id) return c.body(null, 403)
				}
			}
			return c.json({ error: '', success: true, value: null })
		}
	)

	// A player's avatar by account id, projected to the public render subset (used
	// to draw other players' avatars). No auth — like the accounts `/account/:id`
	// lookup. Falls back to the default outfit when the player hasn't saved one.
	// Registered after the static `/api/avatar/v2/*` routes so `:id` can't shadow them.
	.get(
		'/api/avatar/v2/:id',
		describeRoute({
			tags: ['Avatar'],
			summary: 'Another player’s avatar (render subset)',
			description: [
				'The public render subset used to draw another player’s avatar. No auth. Falls back',
				'to the default outfit when the player hasn’t saved one.',
			].join(' '),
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
				200: json(AvatarV2Dto, 'The render subset'),
				400: { description: 'Non-numeric id (empty body)' },
			},
		}),
		async (c) => {
			const accountId = Number.parseInt(c.req.param('id'), 10)
			if (Number.isNaN(accountId)) return c.body(null, 400)
			return c.json(toAvatarV2Dto((await getAvatar(c.env.DB, accountId)) ?? defaultAvatar))
		}
	)

	// Unlocked equipment. [Authorize]. The equipment skins the player has bought (from
	// `buyItem`, stored in the `equipment` table). A player who has bought none gets an
	// empty list.
	.get(
		'/api/equipment/v2/getUnlocked',
		listRoute('Unlocked equipment', 'The equipment skins the player has bought', true),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json(await getEquipment(c.env.DB, id))
		}
	)

	// 2026 asks for these live-ops contracts while constructing Play and Maker Pen.
	// Returning complete neutral DTOs prevents the client from retrying 404s every frame.
	.get(
		'/paintball-battle-pass/config',
		describeRoute({
			tags: ['Econ'],
			summary: 'Paintball battle-pass configuration',
			responses: { 200: json(JsonObject, 'A disabled, structurally valid season') },
		}),
		(c) =>
			c.json({
				BattlePassId: 0,
				Name: '',
				ValidRoomIds: [],
				StartTime: '0001-01-01T00:00:00Z',
				EndTime: '0001-01-01T00:00:00Z',
				Levels: [],
				EventXP: {},
				BoostConfig: {
					TemporaryBoostDurationInMinutes: 0,
					TemporaryBoostXpMultiplierPercentage: 0,
					PermanentBoostXpMultiplierPercentage: 0,
					SocialBoostXpMultiplierPercentage: 0,
					MaxBoostXpMultiplierPercentage: 0,
				},
				DailyParticipationBonusLimit: 0,
				MinimumParticipationTimeInSeconds: 0,
				PurchasableSkus: [],
				PermanentBoostTokenPrice: 0,
				LimitedTimeReward: null,
			})
	)
	.post(
		'/api/timedCurrencyGrants/update',
		describeRoute({
			tags: ['Econ'],
			summary: 'Update timed currency grants',
			responses: { 200: json(JsonObject, 'A disabled timed grant') },
		}),
		(c) =>
			c.json({
				TimedCurrencyGrantId: 0,
				Name: '',
				StartTime: '0001-01-01T00:00:00Z',
				EndTime: '0001-01-01T00:00:00Z',
				CurrencyType: 0,
				OfflineRatePerHour: 0,
				OnlineRatePerHour: 0,
				ActiveExperiment: null,
			})
	)
	.post(
		'/api/distanceMovedRewardTracks/distance',
		describeRoute({
			tags: ['Econ'],
			summary: 'Report distance moved',
			responses: { 200: { description: 'Accepted' } },
		}),
		(c) => c.body(null, 200)
	)
	.post(
		'/api/consumables/v1/updateActive',
		describeRoute({
			tags: ['Consumables'],
			summary: 'Update active consumable state',
			security: AUTHED,
			responses: {
				200: { description: 'Accepted' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			if ((await authedId(c)) === null) return unauthorized(c)
			await c.req.json().catch(() => null)
			return c.body(null, 200)
		}
	)

	// Favourite/un-favourite owned equipment. [Authorize]. The client sends the entries it
	// wants changed (one request can carry several) and reads nothing back. Only
	// `Favorited` is written — the rest of each entry is the client echoing what it was
	// served, and a guid the caller doesn't own matches no row and is dropped.
	//
	// PUT or POST: the client uses both spellings for this one call, with an identical body
	// either way, so they are the same route rather than two handlers. A 404 on the POST
	// leaves the star drawn on the item the client already redrew, and the favourite
	// silently doesn't stick.
	.on(
		['PUT', 'POST'],
		'/api/equipment/v1/update',
		describeRoute({
			tags: ['Equipment'],
			summary: 'Update owned equipment',
			description: [
				'Applies the posted `Favorited` flags to the caller’s owned equipment, matched by',
				'`ModificationGuid`. Everything else in each entry is ignored, and a guid the caller',
				'doesn’t own is silently skipped. Empty body on success. Accepts PUT or POST — the',
				'client uses both, with the same body.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(EquipmentUpdateRequest, 'The entries to update'),
			responses: {
				200: { description: 'Applied (empty body)' },
				400: { description: 'Body isn’t a JSON array (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const body = (await c.req.json().catch(() => null)) as unknown
			if (!Array.isArray(body)) return c.body(null, 400)
			const updates = body
				.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
				.filter((e) => typeof e.ModificationGuid === 'string' && e.ModificationGuid !== '')
				.map((e) => ({
					ModificationGuid: e.ModificationGuid as string,
					Favorited: e.Favorited === true,
				}))
			await setEquipmentFavorited(c.env.DB, id, updates)
			return c.body(null, 200)
		}
	)

	// A room's shop — the things it sells for its own currency. Public, like the room's
	// currencies: a shop is shown to everyone who walks in.
	.get(
		'/api/roomconsumables/v1/roomConsumable/room/:roomId',
		describeRoute({
			tags: ['Econ'],
			summary: 'A room’s consumables',
			description: [
				'Everything the room sells — a Health Potion for 25 tokens, a custom shirt for 500 —',
				'oldest first, which is the order its owner built the shop up in.',
				'',
				'`Price` and `PurchaseCurrencyId` are FLAT here, against the nested',
				'`PriceAndCurrency` the write takes: the client sends them nested and reads them',
				'flat, so the two shapes genuinely differ. `PurchaseCurrencyId` names one of the',
				'room’s own currencies and is not resolved or validated — a listing priced in a',
				'currency that has since been deleted still shows, at a price nobody can pay.',
				'',
				'Public, like `GET /api/roomcurrencies/v1/currencies`. A room that sells nothing, and',
				'an unknown room, are both an empty list — which the client reads as "no shop here"',
				'where a 404 would stall the room load.',
			].join('\n'),
			parameters: [
				{
					name: 'roomId',
					in: 'path',
					required: true,
					description: 'The room whose shop to list',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(RoomConsumableDto.array(), 'The room’s consumables, oldest first') },
		}),
		async (c) => {
			const roomId = Number.parseInt(c.req.param('roomId'), 10)
			if (!Number.isInteger(roomId)) return c.json([])
			return c.json(await getRoomConsumables(c.env.DB, roomId))
		}
	)

	// Give the CALLER some of a room's consumables. Auth-gated (401); everything else is
	// reported per entry, like the room-currency award.
	.post(
		'/api/roomconsumables/v1/roomConsumable/awardBulk',
		describeRoute({
			tags: ['Econ'],
			summary: 'Award room consumables to the caller',
			description: [
				'Adds to what the CALLER owns of a room’s consumables — the token says who is being',
				'given them, and there is no recipient in the body.',
				'',
				'`Requests` is a MAP keyed by consumable id, not a list: `{ "<id>": { "Quantity": 1,',
				'"ConcurrencyCodes": { … } } }`. `ConcurrencyCodes` is accepted and IGNORED — no',
				'optimistic concurrency is implemented, so `NewConcurrencyCode` is neither stored nor',
				'echoed and a stale `CurrentConcurrencyCode` does not refuse the write.',
				'',
				'The answer is one result per entry, in the order the keys appeared, each standing',
				'alone: an id naming no listing fails that entry and leaves the rest to land. Shaped',
				'after the room-currency bulk award rather than observed.',
				'',
				'`Quantity` may be negative, which takes items away; a player’s count floors at zero.',
				'`Quantity` on the result is the RESULTING total owned, never the change.',
				'',
				'Positive awards are gated to the room creator/co-owner and daily-capped (anticheat).',
			].join('\n'),
			security: AUTHED,
			requestBody: jsonBody(AwardRoomConsumablesRequest, 'The consumables to give the caller'),
			responses: {
				200: json(
					AwardRoomConsumableResultList,
					'One result per entry, in the order the keys appeared'
				),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = await c.req.json<{ Requests?: unknown }>().catch(() => null)
			const requests = body?.Requests
			// A body carrying no map of requests has no entries to report on, and the answer is
			// a list of entry results — so there is nothing to say but "none".
			if (typeof requests !== 'object' || requests === null || Array.isArray(requests)) {
				return c.json([])
			}

			const results = []
			for (const [consumableId, request] of Object.entries(requests as Record<string, unknown>)) {
				const quantity = Number(
					(typeof request === 'object' && request !== null
						? (request as { Quantity?: unknown }).Quantity
						: Number.NaN) ?? Number.NaN
				)
				if (!Number.isInteger(quantity)) {
					results.push({
						ConsumableId: consumableId,
						Success: false,
						Error: 'Invalid quantity',
						Response: null,
					})
					continue
				}

				// Checked before writing: an inventory row naming no listing would be a thing a
				// player owns that cannot be described.
				const consumable = await getRoomConsumable(c.env.DB, consumableId)
				if (!consumable) {
					results.push({
						ConsumableId: consumableId,
						Success: false,
						Error: 'No such consumable',
						Response: null,
					})
					continue
				}

				// Anticheat: positive awards only by room creator/co-owner, capped.
				if (quantity > 0) {
					const canManage = await canManageRoomById(c.env.DB, consumable.RoomId, accountId)
					if (!canManage) {
						results.push({ ConsumableId: consumableId, Success: false, Error: 'Not permitted', Response: null })
						continue
					}
					if (quantity > 10 || !(await claimConsumableAward(c.env.DB, accountId, consumableId, quantity))) {
						results.push({ ConsumableId: consumableId, Success: false, Error: 'Daily limit exceeded', Response: null })
						continue
					}
				}
				const owned = await awardRoomConsumable(c.env.DB, accountId, consumableId, quantity)
				results.push({
					ConsumableId: consumableId,
					Success: true,
					Error: null,
					Response: {
						PlayerId: accountId,
						ConsumableId: consumableId,
						Quantity: owned,
						AwardedAt: new Date().toISOString(),
					},
				})
			}

			return c.json(results)
		}
	)

	// Create a consumable, or replace one when the body names an existing id. Auth-gated (401)
	// and gated to the room's creator or a co-owner (403) — a shop is the room's to stock.
	.put(
		'/api/roomconsumables/v1/roomConsumable',
		describeRoute({
			tags: ['Econ'],
			summary: 'Create or replace a room consumable',
			description: [
				'Puts a thing in the room’s shop. JSON, with the price nested:',
				'`{ "RoomConsumableId": null, "RoomId": 1162, "Name": "…", "Description": "…",',
				'"ImageName": null, "PriceAndCurrency": { "Price": 50, "CurrencyId": "…" } }`.',
				'',
				'`RoomConsumableId` null (or absent) CREATES a listing and mints its id; naming an',
				'existing listing REPLACES it. A replace is a replace, not a merge — the client',
				'sends the whole form back, so an absent field is a cleared one. (The currency edit',
				'is the opposite: its body is genuinely partial.)',
				'',
				'On a create the room is the body’s `RoomId`. On a replace it is the STORED',
				'listing’s, and the body’s is ignored — an edit cannot move a listing into another',
				'room, and the permission check must not be pointed somewhere friendlier than where',
				'the thing actually lives.',
				'',
				'Gated to the room’s creator or a co-owner; a valid token from anyone else is a 403.',
				'`PriceAndCurrency` is collapsed into the flat `Price`/`PurchaseCurrencyId` the read',
				'serves. Answers the `{ Value, Success, Error, error_id }` envelope the room-currency',
				'writes use, or a 200 carrying `Success: false` when the body is unusable or the',
				'listing is unknown.',
			].join('\n'),
			security: AUTHED,
			requestBody: jsonBody(UpsertRoomConsumableRequest, 'The listing to create or replace'),
			responses: {
				200: json(
					RoomConsumableEnvelope,
					'The listing as stored, or a rejection with `Success: false`'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: { description: 'Not the room’s creator or a co-owner (empty body)' },
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = (await c.req.json<Record<string, unknown>>().catch(() => null)) as Record<
				string,
				unknown
			> | null
			if (!body) return roomConsumableEnvelope(c, null, SAVE_CONSUMABLE_FAILED)

			const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
			const int = (v: unknown, fallback: number): number =>
				typeof v === 'number' && Number.isInteger(v) ? v : fallback

			const name = str(body.Name)?.trim() ?? ''
			if (name === '') return roomConsumableEnvelope(c, null, SAVE_CONSUMABLE_FAILED)

			// On a replace the room comes off the STORED listing, never the body — the same rule
			// the currency edit follows. Otherwise a caller could name a listing in one room and
			// a room they happen to own, and have the check pass against the wrong one.
			const roomConsumableId = str(body.RoomConsumableId)
			let roomId: number
			if (roomConsumableId === null) {
				roomId = int(body.RoomId, Number.NaN)
				if (!Number.isInteger(roomId)) {
					return roomConsumableEnvelope(c, null, SAVE_CONSUMABLE_FAILED)
				}
			} else {
				const existing = await getRoomConsumable(c.env.DB, roomConsumableId)
				if (!existing) return roomConsumableEnvelope(c, null, SAVE_CONSUMABLE_FAILED)
				roomId = existing.RoomId
			}

			const canManage = await canManageRoomById(c.env.DB, roomId, accountId)
			if (canManage === null) return roomConsumableEnvelope(c, null, SAVE_CONSUMABLE_FAILED)
			if (!canManage) return c.body(null, 403)

			// One price in one currency, flattened out of the body's nested object.
			const priceAndCurrency = (
				typeof body.PriceAndCurrency === 'object' && body.PriceAndCurrency !== null
					? body.PriceAndCurrency
					: {}
			) as Record<string, unknown>

			const consumable = await upsertRoomConsumable(c.env.DB, roomConsumableId, {
				RoomId: roomId,
				// Masked like every other player-typed string: a shop's contents are shown to
				// everyone who walks into the room.
				Name: censorSwears(name),
				Description: censorSwears(str(body.Description) ?? ''),
				ImageName: str(body.ImageName),
				Price: int(priceAndCurrency.Price, 0),
				PurchaseCurrencyId: str(priceAndCurrency.CurrencyId),
				// The client has not been seen sending this, so it falls back to the CLR default
				// for an int rather than to a guess at what the shop should allow.
				MaximumCountPerPurchase: int(body.MaximumCountPerPurchase, 0),
			})
			return roomConsumableEnvelope(c, consumable)
		}
	)
	.get(
		'/api/roomconsumables/v1/roomConsumable/room/:roomId/me',
		listRoute('The caller’s room consumables', 'Empty stub'),
		(c) => c.json([])
	)
	// The custom currencies a room has minted. Public, like the room itself: a room's
	// currencies are shown to every player who walks into it, so the list is not a secret
	// the way its ban list is. A room with none — or an unknown room — is an empty list.
	.get(
		'/api/roomcurrencies/v1/currencies',
		describeRoute({
			tags: ['Econ'],
			summary: 'A room’s currencies',
			description: [
				'Every custom currency the room named by `roomId` has minted, oldest first — the',
				'order its owner built them up in.',
				'',
				'Public, like the room itself: a room’s currencies are shown to everyone who walks',
				'into it. A room with none, an unknown room, and a missing `roomId` are all the same',
				'empty list, which the client reads as "this room has no currency of its own".',
				'',
				'These are DEFINITIONS, not balances — what a player holds of one is',
				'`getAllBalances`, which is still a stub.',
			].join('\n'),
			parameters: [
				{
					name: 'roomId',
					in: 'query',
					required: false,
					description: 'The room whose currencies to list',
					schema: { type: 'string' },
				},
			],
			responses: { 200: json(RoomCurrencyDto.array(), 'The room’s currencies, oldest first') },
		}),
		async (c) => {
			const roomId = Number.parseInt(c.req.query('roomId') ?? '', 10)
			if (!Number.isInteger(roomId)) return c.json([])
			return c.json(await getRoomCurrencies(c.env.DB, roomId))
		}
	)

	// Mint a custom currency for a room. Auth-gated (401) and gated to the room's creator or
	// a co-owner (403) — the same owner-level check the `rooms` worker applies to its own
	// room-admin writes, reading the same room blob.
	.post(
		'/api/roomcurrencies/v1/createCurrency',
		describeRoute({
			tags: ['Econ'],
			summary: 'Create a room currency',
			description: [
				'Mints a custom currency for one room — its name, its description, its coin art and',
				'the most of it the room may award per day. Form-encoded',
				'(`RoomId=2511&Name=Devintokens&Description=…&Limit=100&Shape=0&Color=19`).',
				'',
				'Gated to the room’s CREATOR or a CO-OWNER — minting a currency is room',
				'administration, so it takes the same standing as the room’s other settings. A valid',
				'token from anyone else is a 403.',
				'',
				'`Name` and `Description` are masked by the same word list as every other string a',
				'player types, since a currency’s name is shown to everyone in the room.',
				'',
				'Answers the created currency inside the `{ Value, Success, Error, error_id }`',
				'envelope — PascalCase beside a lowercase `error_id`, which is the client’s own mixed',
				'casing. The client unwraps it and hands its callers `Value` alone. A recoverable',
				'refusal (an unusable `RoomId`, an empty `Name`, an unknown room) is a 200 carrying',
				'`Success: false`, a null `Value` and the reference’s own message; only the auth',
				'gates answer with a status of their own.',
				'',
				'`CurrencyId` is how the client names this currency everywhere afterwards.',
				'`CurrencyType` is always 300 (RoomCurrency) and `ImageName` is null until custom',
				'coin art can be uploaded.',
			].join('\n'),
			security: AUTHED,
			requestBody: form(CreateRoomCurrencyRequest, 'The currency to mint'),
			responses: {
				200: json(
					RoomCurrencyEnvelope,
					'The currency as created, or a rejection with `Success: false`'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: { description: 'Not the room’s creator or a co-owner (empty body)' },
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const str = (v: unknown): string => (typeof v === 'string' ? v : '')
			const int = (v: unknown, fallback: number): number => {
				const parsed = Number.parseInt(str(v), 10)
				return Number.isInteger(parsed) ? parsed : fallback
			}

			const roomId = int(body.RoomId, Number.NaN)
			if (!Number.isInteger(roomId)) return roomCurrencyEnvelope(c, null, CREATE_CURRENCY_FAILED)
			const name = str(body.Name).trim()
			if (name === '') return roomCurrencyEnvelope(c, null, CREATE_CURRENCY_FAILED)

			// The room is the `rooms` worker's, read here only to apply its owner check — the
			// same `canManageRoom` that worker gates its own room-admin writes on, so the two
			// can't drift into disagreeing about who runs a room. Null is no such room, which
			// answers differently from a room somebody else runs.
			const canManage = await canManageRoomById(c.env.DB, roomId, accountId)
			if (canManage === null) return roomCurrencyEnvelope(c, null, CREATE_CURRENCY_FAILED)
			if (!canManage) return c.body(null, 403)

			const currency = await createRoomCurrency(c.env.DB, {
				RoomId: roomId,
				// Masked like every other player-typed string (see the gift note above): a
				// currency's name is shown to everyone who walks into the room.
				Name: censorSwears(name),
				Description: censorSwears(str(body.Description)),
				Limit: int(body.Limit, 0),
				Shape: int(body.Shape, 0),
				Color: int(body.Color, 0),
			})

			await pushRoomCurrencyChange(c, currency, accountId, NotificationType.RoomCurrencyCreated)
			return roomCurrencyEnvelope(c, currency)
		}
	)

	// Edit a room currency. Auth-gated (401) and gated to the creator or a co-owner of the room
	// that MINTED it (403) — the currency names the room, so the caller doesn't get to say
	// which room's permissions apply. Answers the same envelope the create does.
	.post(
		'/api/roomcurrencies/v1/updateCurrency',
		describeRoute({
			tags: ['Econ'],
			summary: 'Edit a room currency',
			description: [
				'Changes a currency’s name, description, daily award limit or coin art. Form-encoded,',
				'naming the',
				'currency by `CurrencyId`',
				'(`CurrencyId=b9f41a7c-\u2026&Name=\u2026&Description=\u2026&Limit=330&Shape=9&Color=5`).',
				'',
				'The room is not in the body and cannot be: it is whichever room minted the currency,',
				'which is also the room whose creator/co-owner check applies. A valid token from',
				'anyone else is a 403.',
				'',
				'Every field but `CurrencyId` is optional, and one left out is left ALONE rather than',
				'reset — the client sends the whole form, so this only bites a partial request, and',
				'blanking a description because it went unmentioned is the worse reading. What can',
				'never change: the id, the room, the `CurrencyType`, and `CreatedAt`. `ModifiedAt`',
				'moves to now, which is what the client’s model carries both for.',
				'',
				'`Name` and `Description` are masked by the same word list as every other string a',
				'player types. Answers the created-currency envelope: the updated currency in',
				'`Value`, or a 200 carrying `Success: false` when there is no such currency or the',
				'body is unusable.',
				'',
				'Everyone standing in the room gets a `RoomCurrencyModified` frame — a renamed or',
				'recapped currency that only the editor hears about leaves the rest of the room',
				'spending the old one.',
			].join('\n'),
			security: AUTHED,
			requestBody: form(UpdateRoomCurrencyRequest, 'The currency and the fields to change'),
			responses: {
				200: json(
					RoomCurrencyEnvelope,
					'The currency as it now stands, or a rejection with `Success: false`'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: {
					description: 'Not the creator or a co-owner of the room that minted it (empty body)',
				},
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
			const int = (v: unknown): number | undefined => {
				const raw = str(v)
				if (raw === undefined) return undefined
				const parsed = Number.parseInt(raw, 10)
				return Number.isInteger(parsed) ? parsed : undefined
			}

			const currencyId = str(body.CurrencyId)?.trim() ?? ''
			if (currencyId === '') return roomCurrencyEnvelope(c, null, UPDATE_CURRENCY_FAILED)

			const existing = await getRoomCurrency(c.env.DB, currencyId)
			if (!existing) return roomCurrencyEnvelope(c, null, UPDATE_CURRENCY_FAILED)

			// The room comes off the CURRENCY, never the request: the caller names what to edit,
			// not whose permissions to check against. Same gate as minting one.
			const canManage = await canManageRoomById(c.env.DB, existing.RoomId, accountId)
			// A currency whose room has since been deleted is unowned and so uneditable by
			// anyone — a rejection rather than a 403, since nobody is being turned away.
			if (canManage === null) return roomCurrencyEnvelope(c, null, UPDATE_CURRENCY_FAILED)
			if (!canManage) return c.body(null, 403)

			// A name sent but blank is a bad edit, not an instruction to leave it alone: the
			// currency would be left nameless in every list that shows it.
			const name = str(body.Name)?.trim()
			if (name !== undefined && name === '') {
				return roomCurrencyEnvelope(c, null, UPDATE_CURRENCY_FAILED)
			}

			const updated = await updateRoomCurrency(c.env.DB, existing, {
				Name: name === undefined ? undefined : censorSwears(name),
				Description:
					str(body.Description) === undefined ? undefined : censorSwears(str(body.Description)!),
				Limit: int(body.Limit),
				Shape: int(body.Shape),
				Color: int(body.Color),
			})

			await pushRoomCurrencyChange(c, updated, accountId, NotificationType.RoomCurrencyModified)
			return roomCurrencyEnvelope(c, updated)
		}
	)

	// The purchase offers on one or more room currencies — a currency's shop, the ways a
	// player can BUY it. Public, like the currencies themselves: a shop is shown to everyone
	// who walks into the room.
	.get(
		'/api/roomcurrencies/v1/getPurchaseOffersBatch',
		describeRoute({
			tags: ['Econ'],
			summary: 'Purchase offers for room currencies',
			description: [
				'The offers on each currency named in `ids` — the ways a player can buy that',
				'currency, priced in another ("5 SuperTokens for 500 Rec Center Tokens").',
				'',
				'`ids` takes several currencies: comma-separated, repeated (`ids=a&ids=b`), or both.',
				'The answer is one GROUP per currency — `{ CurrencyId, PurchaseOffers }` — in the',
				'order the ids were given, each shop sorted by its offers’ `Order`. Grouped even',
				'though every offer carries its own `CurrencyId`, because the group is what says a',
				'currency was asked about: a currency with no shop still gets one, with an empty',
				'`PurchaseOffers`.',
				'',
				'An id naming no currency at all is omitted — there is no shop to report, empty or',
				'otherwise — the way the other batch lookups here treat an unknown id, and never an',
				'error for the whole call. No `ids` at all is an empty list.',
				'',
				'Public, like `GET /api/roomcurrencies/v1/currencies`. Nothing writes offers yet, so',
				'every currency answers empty until there is an endpoint that builds a shop.',
			].join('\n'),
			parameters: [
				{
					name: 'ids',
					in: 'query',
					required: false,
					description: 'Currency ids — comma-separated, repeated, or both',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(
					RoomCurrencyPurchaseOffersDto.array(),
					'One group per currency asked for, in the order given'
				),
			},
		}),
		async (c) => {
			// Both spellings, since nothing says which the client uses: `ids=a&ids=b` and
			// `ids=a,b` reach the same list, and blanks from a trailing comma are dropped.
			const ids = c.req
				.queries('ids')
				?.flatMap((value) => value.split(','))
				.map((value) => value.trim())
				.filter((value) => value !== '')

			// De-duplicated: an id sent twice is one shop, not the same shop twice.
			return c.json(await getPurchaseOffers(c.env.DB, [...new Set(ids ?? [])]))
		}
	)

	// Add a purchase offer to a room currency's shop. Auth-gated (401) and gated to the
	// creator or a co-owner of the room that minted the currency (403) — a shop is the room's
	// to build, and the room comes off the currency rather than the request.
	.post(
		'/api/roomcurrencies/v1/createPurchaseOffer',
		describeRoute({
			tags: ['Econ'],
			summary: 'Add a purchase offer to a room currency',
			description: [
				'Appends an offer to the currency named by `CurrencyId` — a way for players to buy',
				'that currency ("5 SuperTokens for 500 Rec Center Tokens"). Form-encoded',
				'(`CurrencyId=…&Name=…&Amount=5&Price=55&Order=0`).',
				'',
				'Note `Amount` in the body against `CurrencyAmount` on the offer it becomes: the',
				'body and the client’s model spell the same number differently, and the answer uses',
				'the model’s spelling.',
				'',
				'`CurrencyPurchaseOfferId` and `ModifiedAt` are minted here — the offer’s id is how',
				'the client names it afterwards. `Order` places it in the shop and defaults to 0;',
				'offers are served sorted by it, so several at 0 keep the order they were added in.',
				'',
				'Gated to the creator or a co-owner of the room that minted the currency. A valid',
				'token from anyone else is a 403. Answers the same',
				'`{ Value, Success, Error, error_id }` envelope the currency writes use, with the',
				'offer in `Value`, or a 200 carrying `Success: false` when the currency is unknown',
				'or the body unusable.',
			].join('\n'),
			security: AUTHED,
			requestBody: form(CreatePurchaseOfferRequest, 'The offer to add'),
			responses: {
				200: json(
					RoomCurrencyPurchaseOfferEnvelope,
					'The offer as created, or a rejection with `Success: false`'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: { description: 'Not the creator or a co-owner of the minting room (empty body)' },
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const str = (v: unknown): string => (typeof v === 'string' ? v : '')
			const int = (v: unknown, fallback: number): number => {
				const parsed = Number.parseInt(str(v), 10)
				return Number.isInteger(parsed) ? parsed : fallback
			}

			const currencyId = str(body.CurrencyId).trim()
			if (currencyId === '') return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)

			const amount = int(body.Amount, Number.NaN)
			const price = int(body.Price, Number.NaN)
			if (!Number.isInteger(amount) || !Number.isInteger(price)) {
				return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)
			}

			const currency = await getRoomCurrency(c.env.DB, currencyId)
			if (!currency) return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)

			// The room comes off the CURRENCY, never the request — the same gate minting and
			// editing one take. A shop is the room's to build.
			const canManage = await canManageRoomById(c.env.DB, currency.RoomId, accountId)
			if (canManage === null) return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)
			if (!canManage) return c.body(null, 403)

			const offer = await createPurchaseOffer(c.env.DB, currencyId, {
				// The body's `Amount` is the model's `CurrencyAmount`.
				CurrencyAmount: amount,
				Price: price,
				// Stored verbatim, NOT profanity-masked like a currency's name: the client has
				// been seen sending a GUID here, and the mask works on substrings — it would
				// happily corrupt an identifier that happened to contain a word. If this turns
				// out to be player-typed display text, it wants masking.
				Name: str(body.Name),
				Order: int(body.Order, 0),
			})
			return purchaseOfferEnvelope(c, offer)
		}
	)

	// Award room currency to players, several awards per call. Auth-gated (401); everything
	// else is reported PER ENTRY, including whether the caller may award that currency at all.
	.post(
		'/api/roomcurrencies/v1/awardCurrency/bulk',
		describeRoute({
			tags: ['Econ'],
			summary: 'Award room currency in bulk',
			description: [
				'Adds to what players hold of a room currency. The body is a JSON ARRAY, each entry',
				'naming its own `CurrencyId` and `RecipientId`, so one call can pay several players',
				'or one player in several currencies.',
				'',
				'The answer is a BARE ARRAY, one result per entry IN THE ORDER SENT, and each result',
				'stands alone: `Success` and `Error` are that entry’s, and `Response` carries the',
				'outcome or is null. So one entry failing neither fails the others nor the call —',
				'including an entry whose currency belongs to a room the caller cannot manage, which',
				'is that entry’s failure rather than a 403 for everything. Only a missing or invalid',
				'token is answered at the call level, with a 401.',
				'',
				'Each entry is authorised against the room that MINTED its currency: the caller must',
				'be that room’s creator or a co-owner. The room comes off the currency, never the',
				'request — a faucet a caller could point at any room would let anyone print another',
				'room’s money.',
				'',
				'`Amount` may be negative, which deducts. A balance floors at zero in the write',
				'itself — a player cannot owe a room currency — and `AmountAwarded` reports what',
				'actually landed, which is less than was asked for only when a deduction ran out of',
				'balance to take. `Balance` is the RESULTING total.',
				'',
				'The currency’s `Limit` is NOT applied here. It is the most a room may award PER DAY',
				'— a faucet rate, not a ceiling on holdings — and nothing tracks a day’s awards yet,',
				'so no award is refused for it.',
				'',
				'`TransactionId` deduplicates retries; the currency Limit caps positive awards per UTC day.',
			].join('\n'),
			security: AUTHED,
			requestBody: jsonBody(
				AwardRoomCurrencyRequest.array(),
				'The awards to apply, as a bare JSON array'
			),
			responses: {
				200: json(AwardRoomCurrencyResultList, 'One result per entry, in the order sent'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const parsed = await c.req.json<unknown>().catch(() => null)
			// A body that isn't a list of awards has no entries to report on, and the answer is
			// a list of entry results — so there is nothing to say but "none".
			if (!Array.isArray(parsed)) return c.json([])

			// Cached across entries, so paying twenty players in one currency is one currency
			// lookup and one permission check rather than twenty of each. `null` caches a
			// currency that doesn't exist; `false` one the caller may not award.
			const currencies = new Map<string, RoomCurrency | null | false>()
			const resolve = async (currencyId: string): Promise<RoomCurrency | null | false> => {
				const cached = currencies.get(currencyId)
				if (cached !== undefined) return cached

				const found = await getRoomCurrency(c.env.DB, currencyId)
				// The room comes off the CURRENCY, never the request — the same gate minting and
				// editing one take.
				const canManage = found && (await canManageRoomById(c.env.DB, found.RoomId, accountId))
				const resolved = !found || canManage === null ? null : canManage ? found : false
				currencies.set(currencyId, resolved)
				return resolved
			}

			const results = []
			for (const entry of parsed as Array<Record<string, unknown>>) {
				const currencyId = typeof entry?.CurrencyId === 'string' ? entry.CurrencyId.trim() : ''
				const playerId = Number(entry?.RecipientId)
				const amount = Number(entry?.Amount)

				// Every result names its entry even when the entry was unusable, so a caller can
				// line the answer up with what it sent.
				const fail = (error: string) => ({
					AccountId: Number.isInteger(playerId) ? playerId : 0,
					CurrencyId: currencyId,
					Success: false,
					Error: error,
					Response: null,
				})

				if (currencyId === '' || !Number.isInteger(playerId) || !Number.isInteger(amount)) {
					results.push(fail('Invalid award'))
					continue
				}

				const currency = await resolve(currencyId)
				if (currency === null) {
					results.push(fail('No such currency'))
					continue
				}
				if (currency === false) {
					results.push(fail('Not permitted'))
					continue
				}

				const txId =
					typeof entry?.TransactionId === 'string' && entry.TransactionId.trim() !== ''
						? entry.TransactionId.trim()
						: crypto.randomUUID()
				const tx = await reserveRoomCurrencyTx(
					c.env.DB, accountId, txId, currency.CurrencyId, playerId, amount, currency.Limit
				)
				if (tx.kind === 'daily-limit') {
					results.push(fail('Daily limit exceeded'))
					continue
				}
				if (tx.kind === 'duplicate') {
					results.push({
						AccountId: playerId, CurrencyId: currency.CurrencyId, Success: true, Error: null,
						Response: { AccountId: playerId, CurrencyId: currency.CurrencyId, Balance: tx.balance ?? 0, AmountAwarded: tx.amountAwarded ?? 0, AwardedAt: new Date().toISOString() },
					})
					continue
				}
				const { Balance, AmountAwarded } = await awardRoomCurrency(
					c.env.DB,
					currency.CurrencyId,
					playerId,
					amount
				)
				await completeRoomCurrencyTx(c.env.DB, accountId, txId, Balance, AmountAwarded)
				results.push({
					AccountId: playerId,
					CurrencyId: currency.CurrencyId,
					Success: true,
					Error: null,
					Response: {
						AccountId: playerId,
						CurrencyId: currency.CurrencyId,
						Balance,
						AmountAwarded,
						AwardedAt: new Date().toISOString(),
					},
				})
			}

			return c.json(results)
		}
	)

	// The purchase offers on one or more room currencies — a currency's shop, the ways a
	// player can BUY it. Public, like the currencies themselves: a shop is shown to everyone
	// who walks into the room.
	.get(
		'/api/roomcurrencies/v1/getPurchaseOffersBatch',
		describeRoute({
			tags: ['Econ'],
			summary: 'Purchase offers for room currencies',
			description: [
				'The offers on each currency named in `ids` — the ways a player can buy that',
				'currency, priced in another ("5 SuperTokens for 500 Rec Center Tokens").',
				'',
				'`ids` takes several currencies: comma-separated, repeated (`ids=a&ids=b`), or both.',
				'The answer is FLAT rather than grouped, because every offer carries its own',
				'`CurrencyId` — the client groups them itself, and one currency’s answer looks like',
				'twenty’s. Ordered by the ids as given, then by each offer’s `Order`, so a caller',
				'gets its own batch back in its own order with each shop in shop order.',
				'',
				'An id naming no currency contributes nothing, the way the other batch lookups here',
				'treat an unknown id: a shop that does not exist is an empty one, not an error for',
				'the whole call. No `ids` at all is an empty list.',
				'',
				'Public, like `GET /api/roomcurrencies/v1/currencies`. Nothing writes offers yet, so',
				'every currency answers empty until there is an endpoint that builds a shop.',
			].join('\n'),
			parameters: [
				{
					name: 'ids',
					in: 'query',
					required: false,
					description: 'Currency ids — comma-separated, repeated, or both',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(
					RoomCurrencyPurchaseOfferDto.array(),
					'The offers, flattened across the currencies asked for'
				),
			},
		}),
		async (c) => {
			// Both spellings, since nothing says which the client uses: `ids=a&ids=b` and
			// `ids=a,b` reach the same list, and blanks from a trailing comma are dropped.
			const ids = c.req
				.queries('ids')
				?.flatMap((value) => value.split(','))
				.map((value) => value.trim())
				.filter((value) => value !== '')

			// De-duplicated: an id sent twice is one shop, not the same shop twice.
			return c.json(await getPurchaseOffers(c.env.DB, [...new Set(ids ?? [])]))
		}
	)

	// Add a purchase offer to a room currency's shop. Auth-gated (401) and gated to the
	// creator or a co-owner of the room that minted the currency (403) — a shop is the room's
	// to build, and the room comes off the currency rather than the request.
	.post(
		'/api/roomcurrencies/v1/createPurchaseOffer',
		describeRoute({
			tags: ['Econ'],
			summary: 'Add a purchase offer to a room currency',
			description: [
				'Appends an offer to the currency named by `CurrencyId` — a way for players to buy',
				'that currency ("5 SuperTokens for 500 Rec Center Tokens"). Form-encoded',
				'(`CurrencyId=…&Name=…&Amount=5&Price=55&Order=0`).',
				'',
				'Note `Amount` in the body against `CurrencyAmount` on the offer it becomes: the',
				'body and the client’s model spell the same number differently, and the answer uses',
				'the model’s spelling.',
				'',
				'`CurrencyPurchaseOfferId` and `ModifiedAt` are minted here — the offer’s id is how',
				'the client names it afterwards. `Order` places it in the shop and defaults to 0;',
				'offers are served sorted by it, so several at 0 keep the order they were added in.',
				'',
				'Gated to the creator or a co-owner of the room that minted the currency. A valid',
				'token from anyone else is a 403. Answers the same',
				'`{ Value, Success, Error, error_id }` envelope the currency writes use, with the',
				'offer in `Value`, or a 200 carrying `Success: false` when the currency is unknown',
				'or the body unusable.',
			].join('\n'),
			security: AUTHED,
			requestBody: form(CreatePurchaseOfferRequest, 'The offer to add'),
			responses: {
				200: json(
					RoomCurrencyPurchaseOfferEnvelope,
					'The offer as created, or a rejection with `Success: false`'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: { description: 'Not the creator or a co-owner of the minting room (empty body)' },
			},
		}),
		async (c) => {
			const accountId = await authedId(c)
			if (accountId === null) return unauthorized(c)

			const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
			const str = (v: unknown): string => (typeof v === 'string' ? v : '')
			const int = (v: unknown, fallback: number): number => {
				const parsed = Number.parseInt(str(v), 10)
				return Number.isInteger(parsed) ? parsed : fallback
			}

			const currencyId = str(body.CurrencyId).trim()
			if (currencyId === '') return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)

			const amount = int(body.Amount, Number.NaN)
			const price = int(body.Price, Number.NaN)
			if (!Number.isInteger(amount) || !Number.isInteger(price)) {
				return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)
			}

			const currency = await getRoomCurrency(c.env.DB, currencyId)
			if (!currency) return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)

			// The room comes off the CURRENCY, never the request — the same gate minting and
			// editing one take. A shop is the room's to build.
			const canManage = await canManageRoomById(c.env.DB, currency.RoomId, accountId)
			if (canManage === null) return purchaseOfferEnvelope(c, null, CREATE_OFFER_FAILED)
			if (!canManage) return c.body(null, 403)

			const offer = await createPurchaseOffer(c.env.DB, currencyId, {
				// The body's `Amount` is the model's `CurrencyAmount`.
				CurrencyAmount: amount,
				Price: price,
				// Stored verbatim, NOT profanity-masked like a currency's name: the client has
				// been seen sending a GUID here, and the mask works on substrings — it would
				// happily corrupt an identifier that happened to contain a word. If this turns
				// out to be player-typed display text, it wants masking.
				Name: str(body.Name),
				Order: int(body.Order, 0),
			})
			return purchaseOfferEnvelope(c, offer)
		}
	)
	.get('/api/roomcurrencies/v1/getAllBalances', listRoute('Room balances', 'Empty stub'), (c) =>
		c.json([])
	)

	// The room-economy surface the client asks for on entering a room: the room's own
	// inventory/offers/gift-drop shops and the caller's slice of them. Nothing here is
	// stored yet, so every one is an empty list — the client reads that as "this room
	// sells nothing" and renders no shop, where a 404 stalls the room load instead.
	//
	// The `/player` and `purchaseCounts` variants are caller-scoped but deliberately
	// unauthed, matching the `roomConsumable/.../me` stub above: an empty list is the
	// same answer for every caller, so there's nothing to protect until something
	// writes here. Gate them when they start returning real data.
	.get(
		'/econ/roomInventory/room/:roomId',
		listRoute('A room’s inventory', 'Empty stub so the client doesn’t 404'),
		(c) => c.json([])
	)
	.get(
		'/econ/roomInventory/room/:roomId/player',
		listRoute('The caller’s inventory in a room', 'Empty stub'),
		(c) => c.json([])
	)
	.get(
		'/econ/roomInventoryItemTags/room/:roomId',
		listRoute('A room’s inventory item tags', 'Empty stub'),
		(c) => c.json([])
	)
	.get('/econ/roomOffer/room/:roomId', listRoute('A room’s offers', 'Empty stub'), (c) =>
		c.json([])
	)
	.get(
		'/econ/roomOffer/room/:roomId/purchaseCounts',
		describeRoute({
			tags: ['Econ'],
			summary: 'Per-offer purchase counts for a room',
			responses: {
				200: json(
					z.union([
						JsonArray,
						z.object({
							Value: JsonArray,
							Success: z.boolean(),
							Error: z.string().nullable(),
							error_id: z.string().nullable(),
						}),
					]),
					'2026 result envelope; older clients receive a list'
				),
			},
		}),
		async (c) =>
			c.json({ Value: [], Success: true, Error: null, error_id: null })
	)
	.get(
		'/econ/roomGiftDropShops/room/:roomId',
		listRoute('A room’s gift-drop shops', 'Empty stub'),
		(c) => c.json([])
	)

	// A room's economy config, asked for alongside the room-economy lists above. The only
	// setting is whether the room's shop UI groups its offers into sorting tabs; nothing
	// stores per-room config yet, so every room answers false and the client renders one
	// flat list. [Authorize] — unlike the empty-list stubs above this is a real answer the
	// client acts on, so it takes the same token the rest of the econ surface does.
	.get(
		'/econ/roomEconConfig/:roomId',
		describeRoute({
			tags: ['Econ'],
			summary: 'A room’s economy config',
			description: [
				'Whether the room’s shop groups offers into sorting tabs. No per-room config is',
				'stored, so this is always false; the `RoomId` is echoed from the path.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(RoomEconConfig, 'The room’s economy config'),
				400: { description: 'Non-numeric roomId (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const roomId = Number.parseInt(c.req.param('roomId'), 10)
			if (Number.isNaN(roomId)) return c.body(null, 400)
			return c.json({ RoomId: roomId, EnableSortingTabs: false })
		}
	)

	// The UGC items a room sells (the creator-made things on sale inside it). Same empty
	// stub as the room-economy routes above and asked for on the same room load: nothing
	// stores room UGC purchasables yet, and an empty list reads as "this room sells
	// nothing" where a 404 stalls the load.
	.get(
		'/api/ugcPurchasables/v1/items/room/:roomId',
		listRoute('A room’s UGC purchasables', 'Empty stub so the client doesn’t 404'),
		(c) => c.json([])
	)

	// Bulk lookup of UGC purchasables by `{ itemType, itemId }`. Only custom avatar items
	// (type 3) exist to resolve; they come off the api-owned `custom_avatar_item` table.
	.post(
		'/api/ugcPurchasables/v1/items/bulk',
		describeRoute({
			tags: ['Rooms'],
			summary: 'Look up UGC purchasables by id',
			description:
				'Resolves `Ids[]` (`{ itemType, itemId }`) against the `custom_avatar_item` table and ' +
				'answers the store-facing `UgcPurchasableItem` view of each, in request order. ' +
				'Only `itemType` 3 (custom avatar item) is served; other types and unknown ids are ' +
				'dropped. `RoomId` is echoed onto every item — what the client wants it for is ' +
				'not yet known. `PurchaseCurrencyId` is null until a currency exists.',
			security: AUTHED,
			requestBody: jsonBody(UgcPurchasableBulkRequest, 'The room and the ids to resolve'),
			responses: {
				200: json(UgcPurchasableItemList, 'The resolved items (unknown ids omitted)'),
				400: json(ErrorResponse, 'Malformed body'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
			if (!body || !Array.isArray(body.Ids)) return c.json({ error: 'Ids is required' }, 400)
			const roomId = typeof body.RoomId === 'number' ? body.RoomId : 0
			const ids = (body.Ids as unknown[]).flatMap((ref) => {
				if (!ref || typeof ref !== 'object') return []
				const { itemType, itemId } = ref as Record<string, unknown>
				return itemType === UGC_ITEM_TYPE_CUSTOM_AVATAR_ITEM && typeof itemId === 'string'
					? [itemId]
					: []
			})
			const items = await getCustomAvatarItems(c.env.DB, ids)
			// The displayed price is the effective price: an operator discount
			// covering custom items comes off here too, or this surface would
			// quote full price for an item purchaseInfos sells discounted.
			const discount = await getStoreDiscountCached(c.env.DB)
			return c.json(
				items.map((item) => ({
					...toUgcPurchasable(item, roomId),
					Price: customItemSalePrice(item.Price, discount).price,
				}))
			)
		}
	)

	// How the items in a store row may be BOUGHT — the counterpart of the bulk lookup above.
	// The row itself carries only ids; the client asks this for the price tag, the sale
	// banner, the “new” pip and whether the gift button is drawn. It answers one entry per
	// RESOLVED id, in request order, dropping ids it doesn't know exactly as the bulk lookup
	// does — an item with no purchase info renders as not-for-sale rather than at price zero.
	//
	// Two shapes meet in one object here and neither may be tidied into the other: the
	// request's `{ itemType, itemId }` reference is camelCase, and the response nests THAT
	// object, members unchanged, under a PascalCase `ItemId` beside PascalCase siblings.
	.post(
		'/api/items/purchaseInfos',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Purchase info for a bag of items',
			description: [
				'Resolves `Ids[]` (`{ itemType, itemId }`) against the build-aware storefront catalog for',
				'numbered items (type 0) and `custom_avatar_item` for custom avatar items (type 3). It',
				'answers price, availability, giftability and discount flags. Unknown ids and unsupported',
				'types are dropped; the response is one entry per RESOLVED id in request order, never a',
				'positional match for `Ids[]`.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(ItemPurchaseInfosRequest, 'The ids to price'),
			responses: {
				200: json(ItemPurchaseInfoList, 'The resolved items’ purchase info (unknown ids omitted)'),
				400: json(ErrorResponse, 'Malformed body'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
			if (!body || !Array.isArray(body.Ids)) return c.json({ error: 'Ids is required' }, 400)
			const refs = (body.Ids as unknown[]).flatMap((ref) => {
				if (!ref || typeof ref !== 'object') return []
				const { itemType, itemId } = ref as Record<string, unknown>
				return typeof itemType === 'number' && typeof itemId === 'string'
					? [{ itemType, itemId }]
					: []
			})
			const customIds = refs
				.filter((ref) => ref.itemType === UGC_ITEM_TYPE_CUSTOM_AVATAR_ITEM)
				.map((ref) => ref.itemId)
			const customItems = customIds.length ? await getCustomAvatarItems(c.env.DB, customIds) : []
			const customById = new Map(customItems.map((item) => [item.CustomAvatarItemId, item]))

			const hasStorefrontItems = refs.some((ref) => ref.itemType === 0)
			const storefront = hasStorefrontItems ? await loadStorefront(c, 3) : null
			const storeById = new Map(
				(storefront?.StoreItems ?? []).map((item) => [item.PurchasableItemId, item])
			)
			const missingRecCenterIds = new Set(
				refs.flatMap((ref) => {
					if (ref.itemType !== 0) return []
					const itemId = Number(ref.itemId)
					return Number.isSafeInteger(itemId) &&
						String(itemId) === ref.itemId &&
						!storeById.has(itemId)
						? [itemId]
						: []
				})
			)
			if (missingRecCenterIds.size > 0) {
				for (const item of recCenterFallbackItems(await getStoreDiscountCached(c.env.DB))) {
					if (missingRecCenterIds.has(item.PurchasableItemId)) {
						storeById.set(item.PurchasableItemId, item)
					}
				}
			}

			const discount = customIds.length ? await getStoreDiscountCached(c.env.DB) : null
			const purchaseInfos = refs.flatMap((ref) => {
				if (ref.itemType === UGC_ITEM_TYPE_CUSTOM_AVATAR_ITEM) {
					const item = customById.get(ref.itemId)
					return item ? [toItemPurchaseInfo(item, discount)] : []
				}
				if (ref.itemType === 0) {
					const id = Number(ref.itemId)
					if (!Number.isSafeInteger(id) || String(id) !== ref.itemId) return []
					const item = storeById.get(id)
					return item ? [toStorefrontItemPurchaseInfo(item, ref)] : []
				}
				return []
			})
			return c.json(purchaseInfos)
		}
	)

	// Unlocked consumables. [Authorize]. The consumables the player has bought (from
	// `buyItem`, stored in the `consumable` table), grouped by item into the client's
	// unlocked-consumable DTO. A player who has bought none gets an empty list.
	.get(
		'/api/consumables/v2/getUnlocked',
		describeRoute({
			tags: ['Consumables'],
			summary: 'Unlocked consumables',
			description: [
				'The consumables the player has bought (from buyItem, in the consumable table),',
				'grouped by item into the unlocked-consumable DTO (Ids/CreatedAts per instance,',
				'Count their sum). [] when they’ve bought none.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(JsonArray, 'Grouped unlocked consumables (empty when none)'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			// Consumable mappings change immediately after purchases and use. Do not let an
			// authenticated client or intermediary reuse an older inventory snapshot.
			c.header('Cache-Control', 'private, no-store, max-age=0')
			const unlocked = await getConsumables(c.env.DB, id)
			return c.json(
				unlocked.map((item) => ({
					...item,
					...consumablePreviewFor(item.ConsumableItemDesc),
					IsRRO: true,
				}))
			)
		}
	)

	// Consume a quantity of an owned consumable instance. [Authorize]. Body is JSON
	// `{ Id, DeltaCount }` where `Id` is the consumable row id. Reduces that instance's
	// count by DeltaCount, deleting the row once it hits zero. Scoped to the caller so
	// they can only consume their own. Envelope mirrors the gift-consume ack.
	.post(
		'/api/consumables/v1/consume',
		describeRoute({
			tags: ['Consumables'],
			summary: 'Consume a quantity of an owned consumable',
			description: [
				'Reduces the given consumable instance’s count by `DeltaCount` (default 1), deleting',
				'the row at zero. Scoped to the caller. Pushes a ConsumableMappingRemoved socket',
				'notification. Envelope mirrors the gift-consume ack.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(ConsumeConsumableRequest, 'The consumable id and delta'),
			responses: {
				200: json(ConsumeEnvelope, 'Success envelope'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const body = await c.req
				.json<{ Id?: unknown; DeltaCount?: unknown }>()
				.catch(() => ({}) as { Id?: unknown; DeltaCount?: unknown })
			const consumableId = typeof body.Id === 'number' ? body.Id : Number.NaN
			const delta = typeof body.DeltaCount === 'number' ? body.DeltaCount : 1
			if (Number.isSafeInteger(consumableId) && Number.isSafeInteger(delta) && delta > 0) {
				const owned = await c.env.DB.prepare('SELECT consumable_item_desc FROM consumable WHERE id = ?1 AND account_id = ?2')
					.bind(consumableId, id).first<{ consumable_item_desc: string }>()
				const isBoost = owned?.consumable_item_desc === ROOM_BOOST_DESC
				const consumed = isBoost
					? await consumeRoomBoost(c.env.DB, id, consumableId, delta)
					: await consumeConsumable(c.env.DB, id, consumableId, delta)
				if (isBoost && !consumed) return c.json({ error: 'Join a room and check your boost balance before applying a Room Boost.', success: false, value: null })
				// Notify the player so their client removes/updates the item in inventory.
				if (consumed !== null) await pushConsumableRemoved(c, id, consumed)
				if (consumed && 'roomId' in consumed && typeof consumed.roomId === 'number') {
					const roomId = consumed.roomId
					// Reward the room's creator per boost (not for self-boosts, which
					// would be a token farm): tokens + live balance push. Badge tier
					// rides the room DTO via BoostBadgeTier.
					const creatorId =
						'creatorAccountId' in consumed && typeof consumed.creatorAccountId === 'number'
							? consumed.creatorAccountId
							: null
					if (creatorId !== null && creatorId !== id) {
						c.executionCtx.waitUntil((async () => {
							try {
								const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
								await ensureStartingBalances(c.env.DB, creatorId, startingTokens)
								const balance = await creditCurrency(
									c.env.DB, creatorId, CurrencyType.RecCenterTokens,
									ROOM_BOOST_OWNER_REWARD_TOKENS * delta, startingTokens
								)
								await pushBalanceUpdate(c, creatorId, CurrencyType.RecCenterTokens, balance)
							} catch { logger.warn('Room Boost owner reward failed', { roomId, creatorId }) }
						})())
					}
					c.executionCtx.waitUntil((async () => {
						try {
							const room = await getRoomById(c.env.DB, roomId)
							if (!room) return
							const audience = new Set([id, ...await getPlayerIdsInRoom(c.env.DB, roomId)])
							if (creatorId !== null) audience.add(creatorId)
							await c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
							.notifyPlayers([...audience], NotificationType.SubscriptionUpdateRoom, { ...room })
						} catch { logger.warn('Room Boost committed but room notification failed', { roomId }) }
					})())
				}
			}
			return c.json({ error: '', success: true, value: null })
		}
	)

	// Currency balance. [Authorize]. The trailing int is a CurrencyType — the client
	// fetches `/balance/2` (RecCenterTokens) on load. Backed by the `balance` table; a
	// player who has never been granted gets their starting balance on this first read.
	//
	// An unknown or non-account-scoped currency (a room currency, ProgressionEvent,
	// Invalid) returns a 0 balance rather than 404: the client treats a failed balance
	// fetch as a load error, and "you have none of that" is the honest answer anyway.
	.get(
		'/api/storefronts/v4/balance/:currencyType',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Currency balance',
			description: [
				'The player’s balance in a CurrencyType (the client fetches `/balance/2`,',
				'RecCenterTokens, on load). A first read seeds their starting balance. An unknown or',
				'non-account currency returns a 0 balance rather than 404.',
			].join(' '),
			security: AUTHED,
			parameters: [
				{
					name: 'currencyType',
					in: 'path',
					required: true,
					description: 'CurrencyType integer; non-numeric is 400',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(BalanceEntry.array(), 'A single-entry balance array'),
				400: { description: 'Non-numeric currencyType (empty body)' },
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const currencyType = Number.parseInt(c.req.param('currencyType'), 10)
			if (Number.isNaN(currencyType)) return c.body(null, 400)
			const amount = isSpendable(currencyType)
				? await getBalance(
						c.env.DB,
						id,
						currencyType,
						intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
					)
				: 0
			c.header('Cache-Control', 'private, no-store, max-age=0')
			return c.json([{ CurrencyType: currencyType, Platform: ALL_PLATFORMS, Balance: amount }])
		}
	)

	// Gift-drop storefront. Serves `static/storefronts/sf{id}.json` for the requested
	// storefront id via the ASSETS binding; 404s when no such catalog exists. A few ids are
	// stand-ins for another storefront's catalog (see `STOREFRONT_ALIASES`) — resolved through
	// the same helper `buyItem` uses, so an aliased storefront can be bought from as well as
	// browsed.
	.get(
		'/api/storefronts/v3/giftdropstore/:id',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Gift-drop storefront catalog',
			description: [
				'Serves the `sf{id}.json` catalog via the ASSETS binding. 404 when none exists. An id',
				'with no capture of its own may stand in for another storefront’s catalog (see',
				'`STOREFRONT_ALIASES`, currently empty), and such an alias applies to purchases from',
				'that storefront too, not just to this listing. Storefront `3` serves `sf3-2026.json`',
				'(every sellable row of the item catalog) to every caller — no per-build selection.',
				'The same resolution applies to purchases, so what is browsed is what is charged.',
			].join(' '),
			parameters: [
				{
					name: 'id',
					in: 'path',
					required: true,
					description: 'Storefront id (selects sf{id}.json)',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(JsonObject, 'The storefront catalog'),
				304: { description: '`If-None-Match` matched the catalog ETag (no body)' },
				404: { description: 'No such storefront catalog' },
			},
		}),
		async (c) => {
			storefrontCacheHeaders(c)
			const id = c.req.param('id')
			// The 2026 Rec Center gets the generated rotation through the same loader used by
			// purchases. Older builds retain their captured storefront response below.
			// Every branch serves through serveStorefrontBody: these catalogs are
			// caller-independent and public-cached, so a revalidation after the
			// freshness window should answer 304, not re-send the catalog (the
			// v3/:id route already did; giftdropstore and v4/room did not).
			if (id === '2') {
				const catalog = await loadStorefront(c, 2)
				if (!catalog) return c.notFound()
				if (
					c.req.query('skip') === undefined &&
					c.req.query('offset') === undefined &&
					c.req.query('take') === undefined &&
					c.req.query('limit') === undefined
				) {
					return serveStorefrontBody(c, JSON.stringify(catalog))
				}
				const allItems = catalog.StoreItems
				const skip = Math.max(
					0,
					Number.parseInt(c.req.query('skip') ?? c.req.query('offset') ?? '0', 10) || 0
				)
				const takeRaw = c.req.query('take') ?? c.req.query('limit') ?? ''
				const take =
					takeRaw === '' ? allItems.length : Math.max(0, Number.parseInt(takeRaw, 10) || 0)
				return serveStorefrontBody(
					c,
					JSON.stringify({ ...catalog, StoreItems: allItems.slice(skip, skip + take) })
				)
			}
			const path = storefrontAssetPath(id)
			const response = await loadCachedStorefrontResponse(c, path)
			if (!response) return c.notFound()
			if (
				c.req.query('skip') === undefined &&
				c.req.query('offset') === undefined &&
				c.req.query('take') === undefined &&
				c.req.query('limit') === undefined
			) {
				// Internal catalog response carries storable Cache API
				// headers; never forward them to the wire. Serve the exact
				// bytes through the ETag path instead of streaming them raw.
				return serveStorefrontBody(c, await response.text())
			}
			const catalog = (await response.json()) as { StoreItems?: StoreItem[] }
			if (Array.isArray(catalog.StoreItems)) {
				const allItems = catalog.StoreItems
				const skip = Math.max(
					0,
					Number.parseInt(c.req.query('skip') ?? c.req.query('offset') ?? '0', 10) || 0
				)
				const takeRaw = c.req.query('take') ?? c.req.query('limit') ?? ''
				const take =
					takeRaw === '' ? allItems.length : Math.max(0, Number.parseInt(takeRaw, 10) || 0)
				return serveStorefrontBody(
					c,
					JSON.stringify({
						...catalog,
						StoreItems: allItems.slice(skip, skip + take),
					})
				)
			}
			return serveStorefrontBody(c, JSON.stringify(catalog))
		}
	)

interface PurchasableItemMaps {
	itemsByPurchasableId: Map<number, StoreItem>
	itemsByGiftDropId: Map<number, StoreItem>
}
let purchasableMapsCache: { key: string; expiresAt: number; maps: PurchasableItemMaps } | null = null

async function purchasableItemMaps(c: Context<App>): Promise<PurchasableItemMaps | null> {
	// The operator discount is a price input: without its fingerprint in the
	// key, setting/clearing a sale served pre-change prices from this memo
	// for up to a minute while every other surface had already moved.
	const discount = await getStoreDiscountCached(c.env.DB)
	const key = `${c.env.SENTRY_RELEASE}/2026/${isWeekendUtc() ? 'weekend' : 'weekday'}/${storeDiscountFingerprint(discount)}`
	if (purchasableMapsCache?.key === key && purchasableMapsCache.expiresAt > Date.now()) {
		return purchasableMapsCache.maps
	}
	const catalog = await loadStorefront(c, 3)
	if (!catalog || !Array.isArray(catalog.StoreItems)) return null
	const itemsByPurchasableId = new Map<number, StoreItem>()
	const itemsByGiftDropId = new Map<number, StoreItem>()
	const add = (item: StoreItem, onlyIfAbsent: boolean) => {
		if (!item || typeof item !== 'object') return
		if (!onlyIfAbsent || !itemsByPurchasableId.has(item.PurchasableItemId)) {
			itemsByPurchasableId.set(item.PurchasableItemId, item)
		}
		const giftId = item.GiftDrop?.GiftDropId
		if (typeof giftId === 'number' && (!onlyIfAbsent || !itemsByGiftDropId.has(giftId))) {
			itemsByGiftDropId.set(giftId, item)
		}
	}
	for (const item of catalog.StoreItems) add(item, false)
	// Room shop displays use the original activity storefront ids, whereas
	// the Watch catalog can assign new ids to copies of those same items.
	const roomCatalogs = await Promise.all(
		[2, 100, 101, 102, 103, 300, 400, 401, 402, 403, 404, 405, 406, 500, 600, 2000, 2001, 2002, 2003, 2004].map(
			(id) => loadStorefront(c, id).catch(() => null)
		)
	)
	for (const roomCatalog of roomCatalogs) {
		for (const item of Array.isArray(roomCatalog?.StoreItems) ? roomCatalog.StoreItems : []) {
			add(item, true)
		}
	}
	const maps = { itemsByPurchasableId, itemsByGiftDropId }
	purchasableMapsCache = { key, expiresAt: Date.now() + 60_000, maps }
	return maps
}

// Resolve the 2026 store's batched listing lookups against the exact catalog used by browse
// and purchase. The client zips this bare response array to the requested ids by position;
// an omitted row faults the whole Store refresh, so preserve order and include a safe fallback
// object for an unknown id rather than returning a short array.
app.post(
	'/api/storefronts/v1/purchasableitems',
	describeRoute({
		tags: ['Storefront'],
		summary: 'Resolve store listings by id',
		description:
			'Returns a bare array of purchasable GiftDrop records in the same order as the requested PurchasableItemIds or GiftDropIds.',
		requestBody: jsonBody(PurchasableItemsRequest, 'The listing ids to resolve'),
		responses: {
			200: json(JsonArray, 'One purchasable gift-drop record per requested id'),
			400: { description: 'Malformed request body or both id lists populated' },
			503: { description: 'The storefront catalog is unavailable' },
		},
	}),
	async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return c.json({ error: 'A JSON object is required' }, 400)
		}
		const parseIds = (value: unknown): number[] | null => {
			if (value === undefined || value === null) return []
			if (!Array.isArray(value) || value.some((id) => !Number.isSafeInteger(id))) return null
			return value as number[]
		}
		const purchasableIds = parseIds(body.PurchasableItemIds)
		const giftDropIds = parseIds(body.GiftDropIds)
		if (purchasableIds === null || giftDropIds === null) {
			return c.json({ error: 'Item id fields must be arrays of integers or null' }, 400)
		}
		if (purchasableIds.length > 0 && giftDropIds.length > 0) {
			return c.json({ error: 'Only one item id list may be populated per request' }, 400)
		}
		const byGiftDropId = giftDropIds.length > 0
		const requestedIds = byGiftDropId ? giftDropIds : purchasableIds
		if (requestedIds.length > 10_000) {
			return c.json({ error: 'Too many item ids in one request' }, 413)
		}
		if (requestedIds.length === 0) return c.json([])

		// Id->item maps over the main + room catalogs, memoized per isolate for
		// 60s. Unmemoized, every Store refresh re-parsed the multi-MB main
		// catalog to rebuild these maps, and ONE unknown id additionally loaded
		// and parsed all 20 room catalogs — the common case, since room-shop
		// ids are exactly what the main catalog misses.
		const maps = await purchasableItemMaps(c)
		if (!maps) {
			return c.json({ error: 'Store catalog is temporarily unavailable' }, 503)
		}
		const { itemsByPurchasableId, itemsByGiftDropId } = maps

		return c.json(
			requestedIds.map((id) => {
				const item = (byGiftDropId ? itemsByGiftDropId : itemsByPurchasableId).get(id)
				const giftDrop = item?.GiftDrop ?? {
					GiftDropId: id,
					FriendlyName: `Unavailable item ${id}`,
					Tooltip: '',
					TagList: '',
					ConsumableItemDesc: '',
					AvatarItemDesc: '',
					CustomAvatarItemId: null,
					AvatarItemType: null,
					EquipmentPrefabName: '',
					EquipmentModificationGuid: '',
					IsQuery: false,
					Unique: false,
					SubscribersOnly: false,
					Rarity: 0,
					CurrencyType: 0,
					Currency: 0,
					Context: 0,
					ItemCount: 1,
					ItemSetId: null,
					ItemSetFriendlyName: '',
					AvatarItemId: null,
					EquipmentItemId: null,
					ThumbnailImageName: '',
				}
				return {
					GiftDrop: giftDrop,
					PurchasableItemId: item?.PurchasableItemId ?? id,
					Type: item?.Type ?? 0,
					Prices: item?.Prices ?? [],
					SubscriberPrices: item?.SubscriberPrices ?? [],
					IsFeatured: item?.IsFeatured ?? false,
					AvailableAt: item?.AvailableAt ?? null,
					AvailableUntil: item?.AvailableUntil ?? null,
					NewUntil: item?.NewUntil ?? null,
					// Known item: giftable like everything else. Unknown id: the
					// fallback row is not a real item, so it stays un-giftable.
					CanBeGifted: item !== undefined,
					OnlyAvailableThroughCv2: item?.OnlyAvailableThroughCv2 ?? false,
				}
			})
		)
	}
)

// v3 storefront by id. The 2025 client calls GET /api/storefronts/v3/{id} when
// opening the main Store from the Watch menu (Storefront_Watch → id 3).
// This was missing → 404 → empty store. Serves the captured sf{id}.json catalogs.
app.get(
	'/api/storefronts/v3/:id',
	describeRoute({
		tags: ['Storefront'],
		summary: 'Storefront catalog by id (v3)',
		description:
			'Serves the storefront catalog for the given storefront id. Id 3 is the main Watch-menu store (sf3-2026.json).',
		parameters: [
			{
				name: 'id',
				in: 'path',
				required: true,
				description: 'Storefront id (3 = main store)',
				schema: { type: 'string' },
			},
		],
		responses: {
			200: json(JsonObject, 'The storefront catalog'),
			304: { description: '`If-None-Match` matched the catalog ETag (no body)' },
			404: { description: 'No storefront for this id' },
		},
	}),
	async (c) => {
		storefrontCacheHeaders(c)
		const id = c.req.param('id')
		// Consult the alias map first (e.g. 'Storefront_Watch' → '3') before parsing
		// as a number — the alias is a string id, not a numeric type.
		const aliased = (STOREFRONT_ALIASES as Record<string, string>)[id]
		const storefrontType = Number.parseInt(aliased ?? id, 10)
		if (!Number.isFinite(storefrontType)) {
			return c.json({ success: false, error: { message: 'not found' } }, 404)
		}
		// Serve serialized bytes from the in-isolate memo when the catalog
		// variant is cacheable; only a memo miss parses the catalog (for
		// view/pagination slices) or reads it from the Cache API (full).
		// Wire headers are the public catalog policy via storefrontCacheHeaders.
		const variant = await storefrontCacheVariant(c, storefrontType)
		const notFound = () => c.json({ success: false, error: { message: 'not found' } }, 404)
		const serveBody = (body: string) => serveStorefrontBody(c, body)
		if (c.req.query('view') === 'web') {
			const skip = Math.max(0, Number.parseInt(c.req.query('skip') ?? '0', 10) || 0)
			const takeRaw = Number.parseInt(c.req.query('take') ?? '', 10)
			const take = Number.isNaN(takeRaw) || takeRaw <= 0 ? 48 : Math.min(takeRaw, 100)
			const compute = async () => {
				const catalog = await loadStorefront(c, storefrontType)
				return catalog
					? JSON.stringify(
							webStorefront(
								catalog as unknown as Record<string, unknown>,
								String(skip),
								String(take)
							)
						)
					: null
			}
			const body =
				variant && skip <= 20_000
					? await storefrontBytes.getOrSet(`${variant.key}/web/${skip}/${take}`, compute)
					: await compute()
			return body === null ? notFound() : serveBody(body)
		}
		// Paginate store items if requested (skip/take or offset/limit).
		// Defaults to full catalog for backward compatibility.
		const hasPageParams =
			c.req.query('skip') !== undefined ||
			c.req.query('offset') !== undefined ||
			c.req.query('take') !== undefined ||
			c.req.query('limit') !== undefined
		if (!hasPageParams && variant) {
			const body = await loadStorefrontBody(c, variant)
			return body === null ? notFound() : serveBody(body)
		}
		const computePage = async () => {
			const catalog = await loadStorefront(c, storefrontType)
			if (!catalog) return null
			const _items = (catalog as any)?.StoreItems
			if (Array.isArray(_items)) {
				const _skip = Math.max(
					0,
					Number.parseInt(c.req.query('skip') ?? c.req.query('offset') ?? '0', 10) || 0
				)
				const _takeRaw = c.req.query('take') ?? c.req.query('limit') ?? ''
				const _take =
					_takeRaw === '' ? _items.length : Math.max(0, Number.parseInt(_takeRaw, 10) || 0)
				if (_skip !== 0 || _take !== _items.length) {
					return JSON.stringify({
						...(catalog as any),
						StoreItems: _items.slice(_skip, _skip + _take),
					})
				}
			}
			return JSON.stringify(catalog)
		}
		const _skipKey = Math.max(
			0,
			Number.parseInt(c.req.query('skip') ?? c.req.query('offset') ?? '0', 10) || 0
		)
		const _takeKeyRaw = c.req.query('take') ?? c.req.query('limit') ?? ''
		const _takeKey =
			_takeKeyRaw === '' ? 'all' : String(Math.max(0, Number.parseInt(_takeKeyRaw, 10) || 0))
		const pageBody =
			variant && _skipKey <= 20_000 && (_takeKey === 'all' || Number(_takeKey) <= 20_000)
				? await storefrontBytes.getOrSet(
						`${variant.key}/page/${_skipKey}/${_takeKey}`,
						computePage
					)
				: await computePage()
		return pageBody === null ? notFound() : serveBody(pageBody)
	}
)

// v4 room storefront. The 2023 client calls GET /api/storefronts/v4/room/{id} when
// opening the store in a room (Rec Center = room 2, bowling alley = 500, etc.).
// This was missing → 404 → empty store. Room 2 serves its captured sf2.json catalog;
// other original rooms return their captured sf{id}.json catalogs.
app
	.get(
		'/api/storefronts/v4/room/:id',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Room storefront catalog (v4)',
			description:
				'Serves the captured sf2.json Rec Center storefront for room 2, and room-specific catalogs for other original rooms: paintball (rooms 10-11 → sf400), quest stores (room 12 GoldenTrophy → sf102, room 14 TheRiseofJumbotron → sf101, room 15 CrimsonCauldron → sf103, room 16 IsleOfLostSkulls → sf100), bowling (rooms 39-40 → sf500), stunt runner (rooms 41-42 → sf600). The separate room-popup shop endpoints are not the same catalog.',
			parameters: [
				{
					name: 'id',
					in: 'path',
					required: true,
					description: 'Room id (2 = Rec Center)',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(JsonObject, 'The room storefront catalog'),
				304: { description: '`If-None-Match` matched the catalog ETag (no body)' },
				404: { description: 'No storefront for this room' },
			},
		}),
		async (c) => {
			storefrontCacheHeaders(c)
			const id = c.req.param('id')
			// Keep the Rec Center's own captured storefront (sf2.json). Do not swap in
			// the Watch-menu store: it is a different catalog with different item ids.
			if (id === '2') {
				const storefront = await loadStorefront(c, 2)
				if (!storefront) return c.notFound()
				// Keep the room's public storefront id on the response even though its
				// catalog (and purchase lookup) is aliased to the general store.
				return serveStorefrontBody(
					c,
					JSON.stringify({ ...storefront, StorefrontType: 2 })
				)
			}
			// Map original room IDs to their storefront catalog IDs. Room IDs and
			// storefront IDs are different namespaces (e.g., Bowling is room 39
			// but its storefront is sf500).
			//
			// Quest stores (sf100-103): each quest room has a themed store at its
			// start. The mapping is by theme:
			// - IsleOfLostSkulls (16, pirate quest) → sf100 (Scallywag/pirate items)
			// - CrimsonCauldron (15, witch quest) → sf103 (Witch Hunter items)
			// - GoldenTrophy (12, fantasy/castle quest) → sf102 (Knight/Royal items)
			// - TheRiseofJumbotron (14) → sf101 (Aristocrat items, by elimination)
			// If the original mapping is discovered to differ, update these lines.
			const ROOM_TO_STOREFRONT: Record<string, string> = {
				'10': '400', // Paintball
				'11': '400', // PaintballVR
				'12': '102', // GoldenTrophy (Knight/Royal quest store)
				'14': '101', // TheRiseofJumbotron (Aristocrat quest store)
				'15': '103', // CrimsonCauldron (Witch Hunter quest store)
				'16': '100', // IsleOfLostSkulls (Scallywag/pirate quest store)
				'39': '500', // Bowling (food + shirts)
				'40': '500', // BowlingAlley (food + shirts)
				'41': '600', // StuntRunner (runner gear)
				'42': '600', // StuntRunnerBaseRoom (runner gear)
			}
			const storefrontId = ROOM_TO_STOREFRONT[id] ?? id
			// Other original rooms serve their captured sf{id}.json catalogs.
			// Same resolution as the v3 giftdropstore route and loadStorefront,
			// so what is browsed is what a purchase is checked against.
			const path = storefrontAssetPath(storefrontId)
			const response = await loadCachedStorefrontResponse(c, path)
			if (!response) return c.notFound()
			if (
				c.req.query('skip') === undefined &&
				c.req.query('offset') === undefined &&
				c.req.query('take') === undefined &&
				c.req.query('limit') === undefined
			) {
				// Internal catalog response carries storable Cache API
				// headers; never forward them to the wire. Serve the exact
				// bytes through the ETag path instead of streaming them raw.
				return serveStorefrontBody(c, await response.text())
			}
			const catalog = (await response.json()) as { StoreItems?: StoreItem[] }
			if (Array.isArray(catalog.StoreItems)) {
				const allItems = catalog.StoreItems
				const skip = Math.max(
					0,
					Number.parseInt(c.req.query('skip') ?? c.req.query('offset') ?? '0', 10) || 0
				)
				const takeRaw = c.req.query('take') ?? c.req.query('limit') ?? ''
				const take =
					takeRaw === '' ? allItems.length : Math.max(0, Number.parseInt(takeRaw, 10) || 0)
				return serveStorefrontBody(
					c,
					JSON.stringify({
						...catalog,
						StoreItems: allItems.slice(skip, skip + take),
					})
				)
			}
			return serveStorefrontBody(c, JSON.stringify(catalog))
		}
	)

	// Buy a storefront item. [Authorize]. The client posts the storefront/item ids, the
	// currency and the price it sees; we look the item up in that storefront's catalog,
	// confirm the price the client sent still matches, debit the buyer atomically, grant
	// the item into the recipient's inventory, and hand back a gift box.
	//
	// The buyer is always the caller; a `Gift` block routes the item (and box) to another
	// player, but the caller pays. Ownership is persisted at purchase — the gift box is
	// only the cosmetic "open it" moment, so the grant does not wait for the box to be
	// opened (see /api/avatar/v2/gifts/consume on the `api` worker, which just deletes it).
	//
	// `RequestedPrice` is the price the client rendered; rejecting a mismatch stops a stale
	// client (or a tampered request) from buying at a price the catalog no longer offers.
	.post(
		'/api/storefronts/v2/buyItem',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Buy a storefront item',
			description: [
				'Looks the item up in its storefront catalog, confirms the client’s `RequestedPrice`',
				'still matches the `Prices` entry — a Flux Rec+ subscriber (the same `rn.plus`',
				'check as `UpdateAndGetSubscription`) may pay anywhere from that down to 10% off, since their',
				'client applies the discount itself and not to every item — debits the buyer atomically,',
				'grants the item (into the inventory or',
				'consumable table), and returns and announces a gift box as',
				'`GiftPackageReceivedImmediate` so the client can play the box-arrival flow. A `Gift`',
				'block routes the item — and its box — to the player it names; the caller always pays,',
				'and `Anonymous` hides them',
				'from the box rather than withholding it. `Balance` in the response is the CHANGE (negated',
				'price), not the new total. Pushes a StorefrontBalancePurchase socket frame that SETS the',
				'buyer’s account-wide bucket to the RESULTING total, so the frame, this body and a',
				'`GET /balance` re-fetch all agree (`Delta` there is display-only).',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(BuyItemRequest, 'The item, currency, price, and optional Gift'),
			responses: {
				200: json(BuyItemResponse, 'The purchase result (gift box + balance change)'),
				400: json(ErrorResponse, 'Invalid body, unavailable currency, or insufficient balance'),
				401: UNAUTHORIZED_RESPONSE,
				404: json(ErrorResponse, 'No such item, or a `Gift` naming a player that does not exist'),
				409: json(
					ErrorResponse,
					'The price has changed since the client rendered it, or the receiver already owns this owned-once item (idempotent re-buy refused uncharged)'
				),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
			if (body === null || typeof body !== 'object' || Array.isArray(body)) {
				return c.json({ error: 'Invalid request body' }, 400)
			}
			const storefrontType = body.StorefrontType
			const purchasableItemId = body.PurchasableItemId
			const currencyType = body.CurrencyType
			const requestedPrice = body.RequestedPrice
			if (
				!Number.isInteger(storefrontType) ||
				!Number.isInteger(purchasableItemId) ||
				!Number.isInteger(currencyType) ||
				!Number.isInteger(requestedPrice)
			) {
				return c.json(
					{
						error:
							'StorefrontType, PurchasableItemId, CurrencyType and RequestedPrice are required',
					},
					400
				)
			}

			const item = await findStoreItem(c, storefrontType as number, purchasableItemId as number)
			if (item === null) return c.json({ error: 'Item not found' }, 404)

			// A subscriber's client prices the item itself and posts the result, so the check is a
			// band rather than one number — see `priceCheck`. `charge` is what they asked to pay.
			const checked = priceCheck(
				item,
				currencyType as number,
				await isSubscriber(c),
				requestedPrice
			)
			if (checked === 'no-currency') {
				return c.json({ error: 'Currency type not available for this item' }, 400)
			}
			if (checked === 'mismatch') {
				return c.json({ error: 'Price has changed' }, 409)
			}
			const price = checked.charge
			// The item's currency must be an account balance we can debit (RecCenterTokens et al),
			// not a room-scoped or non-spendable currency.
			if (!isSpendable(currencyType as number)) {
				return c.json({ error: 'Currency type is not spendable' }, 400)
			}

			const gift = (
				typeof body.Gift === 'object' && body.Gift !== null ? body.Gift : null
			) as GiftRequest | null
			const receiverId = Number.isInteger(gift?.ToPlayerId) ? (gift?.ToPlayerId as number) : id
			// A named (non-anonymous) gift shows the sender; a self-purchase or an anonymous gift
			// is attributed to the "Coach" system account (id 1), never a null/0 sender.
			const fromPlayerId = gift !== null && gift.Anonymous !== true ? id : COACH_ACCOUNT_ID
			const message = giftMessage(gift)
			const giftContext = Number.isInteger(gift?.GiftContext) ? (gift?.GiftContext as number) : null
			// A gift is paid for here and granted THERE, so an id that names nobody would take the
			// buyer's tokens and strand the box on an account that will never read it. The client
			// only offers players it just looked up, so this is a tampered or stale id — refuse it
			// before charging rather than after.
			if (receiverId !== id && (await getAccount(c.env.DB, receiverId)) === null) {
				return c.json({ error: 'No such player to gift to' }, 404)
			}

			// Idempotency: an owned-once item (avatar/equipment) the receiver
			// already owns — or is already getting via an unopened box — is
			// refused uncharged, so a retry after a lost response (or a plain
			// re-buy) can never debit twice for one grant. The claim also
			// serialises concurrent duplicates; see claimBuyItemDrop.
			const claim = await claimBuyItemDrop(c.env.DB, id, receiverId, item.GiftDrop)
			if (claim === 'already-owned') {
				return c.json(
					{ error: receiverId !== id ? 'Recipient already owns this item' : 'Already owned' },
					409
				)
			}

			const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
			// Debit the buyer atomically; a false return means they couldn't afford it and
			// nothing changed, so no item is granted — and the claim is released, or the
			// player could never buy the item after earning the tokens.
			const paid = await spendCurrency(c.env.DB, id, currencyType as number, price, startingTokens)
			if (!paid) {
				if (claim !== null) await releaseBuyItemClaim(c.env.DB, claim).catch(() => null)
				return c.json({ error: 'Insufficient balance' }, 400)
			}

			// Grant the item to the recipient, with the gift box that renders it. A box (an
			// `IsQuery` drop, e.g. sf2's "4-Star Unique Box") rolls its prize in here, and
			// `granted.drop` is what the roll landed on — the response has to describe THAT, not
			// the box, or a query purchase answers with every item field empty and the client
			// draws an empty box.
			const granted = await grantGiftDrop(c, receiverId, item.GiftDrop, message, {
				fromPlayerId,
				giftContext,
			})

			// The response also lists the buyer's box, but the 2025 client needs the immediate
			// notification to play the box arrival/open flow. Send that same event to self-buyers
			// and gift recipients; the client deduplicates the response and push by GiftPackage Id.
			await pushGiftReceived(c, receiverId, granted, message, fromPlayerId, giftContext)

			// Push the spend to the buyer (`id` — the caller is who was charged) so their client
			// updates without waiting for a `GET /balance` re-fetch. StorefrontBalancePurchase
			// SETS the account-wide bucket to the resulting total read back from D1, so it agrees
			// with both the response body below and any re-fetch instead of compounding with them
			// — see the frame rule above pushBalanceUpdate. Best-effort.
			const newBalance = await getBalance(c.env.DB, id, currencyType as number, startingTokens)
			await pushBalancePurchase(c, id, currencyType as number, -price, newBalance)

			// Support a verified creator: 7.5% of the token price to the
			// buyer's supported creator. The gift box id is minted once per
			// purchase, so it is the payout's idempotency key.
			await paySupportedCreator(
				c,
				id,
				currencyType as number,
				price,
				`buyItem:${granted.id}`,
				'buyItem',
				String(purchasableItemId),
				startingTokens
			)

			// The response mirrors a captured real buyItem: `Balance` is the change applied (the
			// negated price), not the resulting balance (the client reads its new total from
			// `GET /balance/:type`); `BalanceType` is -2 (account-wide, all platforms).
			return c.json({
				BalanceUpdates: [
					{
						UpdateResponse: 0,
						Data: [toBalanceUpdateData(granted, fromPlayerId, message, giftContext)],
					},
				],
				Balance: -price,
				CurrencyType: currencyType,
				BalanceType: ALL_PLATFORMS,
			})
		}
	)

	// Check out a whole shopping bag. [Authorize]. The client posts every line it has in the
	// bag — an item id, `DuplicateItemCount` copies, the unit price it rendered and an
	// optional Gift — plus the ONE storefront and the ONE currency they all share.
	//
	// The whole bag is debited in ONE `spendCurrency` call. Charging line by line would let a
	// bag half-succeed on a race with another spend, and would push a balance frame per line.
	//
	// The response is NOT buyItem's envelope. It is `{ Success, Error, error_id, Value }`
	// (`error_id` lowercase — the client renames that one member; the other three are
	// PascalCase), and `Value` is a BalanceUpdateResponse: the RESULTING `{ Balance,
	// CurrencyType, Platform }` — `Platform` there being a renamed `BalanceType`, i.e. the
	// bucket, not a store — plus ONE `BalanceUpdates` entry per REQUESTED item.
	//
	// Per-line reporting is that entry's `UpdateResponse`: a line that didn't sell comes back
	// non-OK with a null `GiftPackage`, and `AllowPartialSuccess` is what lets those sit
	// beside successful ones while `Success` stays true. Without it, one bad line refuses the
	// whole bag — `Success: false`, the reason in `Error`, a null `Value`, nothing charged.
	.post(
		'/api/items/bulkpurchase',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Buy a bag of storefront items',
			description: [
				'Resolves every line against the bag’s storefront catalog (one read for the whole',
				'bag) — or, for a line whose `ItemPurchaseMethodId` is a `Guid` (Type 1), against the',
				'`custom_avatar_item` table, the guid being a `CustomAvatarItemId` — confirms each',
				'line’s `RequestedPrice` still matches, debits the total in ONE atomic spend, grants',
				'what sold, and answers the `{ Success, Error, error_id, Value }` envelope. A custom',
				'item is a sale between players: its price is paid to its creator (pushed to them as',
				'a balance update), ownership lands in `inventory_custom` for the buyer — or, on a',
				'gifted line, for the recipient, who also gets a gift box and the arrival push —',
				'and the entry’s `CustomAvatarItem` carries the item itself. A custom line fails with',
				'AlreadyOwned on a re-buy (or when the gift recipient already owns it),',
				'NoItemAvailable for a draft, an unknown id or a currency other than RecCenterTokens.',
				'`Value.Balance` is the RESULTING total (not buyItem’s change) in the',
				'`Platform` bucket named beside it, and `BalanceUpdates` carries one entry per',
				'REQUESTED item, each with its own `UpdateResponse`. `AllowPartialSuccess` lets some',
				'of those be non-OK while `Success` stays true; without it a single bad line refuses',
				'the bag and nothing is charged.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(BulkPurchaseRequest, 'The bag: its lines, storefront and currency'),
			responses: {
				200: json(BulkPurchaseResponse, 'The bag’s result, or `Success: false` if nothing sold'),
				400: json(BulkPurchaseResponse, 'A request that could not be evaluated at all'),
				401: UNAUTHORIZED_RESPONSE,
				404: json(BulkPurchaseResponse, 'A line gifts to a player that does not exist'),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			// Every refusal answers the same envelope, so a client that only knows how to parse
			// this shape never has to special-case one. A null `Value` is legal here (the client's
			// validator only cascades into a non-null one), and it is the honest answer: nothing
			// was bought, so there is no balance to report and nothing to render.
			const refuse = (error: string, status: 200 | 400 | 404 = 200) =>
				c.json({ Success: false, Error: error, error_id: null, Value: null }, status)

			const body = (await c.req.json().catch(() => null)) as {
				PurchaseItemRequests?: PurchaseItemRequest[]
				StorefrontType?: number
				CurrencyType?: number
				BypassGiftPackages?: boolean
				AllowPartialSuccess?: boolean
				ShoppingBagId?: string | number | null
			} | null
			if (body === null || typeof body !== 'object' || Array.isArray(body)) {
				return refuse('Invalid request body', 400)
			}
			const lines = body.PurchaseItemRequests
			if (!Array.isArray(lines) || lines.length === 0) {
				return refuse('PurchaseItemRequests must be a non-empty array', 400)
			}
			const storefrontType = body.StorefrontType
			const currencyType = body.CurrencyType
			if (!Number.isInteger(storefrontType) || !Number.isInteger(currencyType)) {
				return refuse('StorefrontType and CurrencyType are required', 400)
			}
			// The bag's currency must be an account balance we can debit, exactly as buyItem's.
			if (!isSpendable(currencyType as number)) {
				return refuse('Currency type is not spendable', 400)
			}
			const allowPartial = body.AllowPartialSuccess === true
			const skipGiftBox = body.BypassGiftPackages === true

			// One catalog read for the bag; every line resolves against it in memory.
			const storefront = await loadStorefront(c, storefrontType as number)

			// The bag may also name CATALOG rows (ids 10000 and up), looked
			// up in the `catalog` table and appended. Appended rather than
			// replacing the file: the file wins id collisions.
			const catalogItems = await catalogStoreItems(
				c.env.DB,
				lines.flatMap((line) => {
					const numberId = toPurchaseMethodId(line.ItemPurchaseMethodId).NumberId
					return numberId !== null && numberId >= CATALOG_ID_BASE ? [numberId] : []
				})
			)
			const discount = await getStoreDiscountCached(c.env.DB)
			const bagCatalog: Storefront | null =
				catalogItems.length === 0
					? storefront
					: {
						StoreItems: [
							...(storefront?.StoreItems ?? []),
							...applyPricePolicy(catalogItems, Date.now(), discount),
						],
					}
			// The bag may also name CUSTOM avatar items — a line whose id is a `Guid`, the item's
			// `CustomAvatarItemId` — which resolve against the `custom_avatar_item` table rather than
			// the catalog. One read for the items the bag names, plus one owned-read per
			// account that will RECEIVE one (buyer + named gift recipients), so each line
			// still resolves in memory and ownership is never checked against the giver.
			const guids = lines.flatMap((line) => {
				const method = toPurchaseMethodId(line.ItemPurchaseMethodId)
				return method.Type === PURCHASE_METHOD_TYPE_GUID && method.Guid !== null
					? [method.Guid.toLowerCase()]
					: []
			})
			const custom: CustomBagContext = {
				buyerId: id,
				items: new Map(
					(await getCustomAvatarItems(c.env.DB, guids)).map((item) => [
						item.CustomAvatarItemId.toLowerCase(),
						item,
					])
				),
				ownedByAccount: new Map(
					await Promise.all(
						[
							id,
							...lines.flatMap((line) => {
								const to = line.Gift?.ToPlayerId
								return Number.isInteger(to) ? [to as number] : []
							}),
						].filter((accountId, i, all) => all.indexOf(accountId) === i).map(
							async (accountId) =>
								[accountId, await ownedCustomAvatarItemIds(c.env.DB, accountId, guids)] as const
						)
					)
				),
				seenCustom: new Set(),
				discount,
			}
			const subscriber = await isSubscriber(c)
			const resolved = lines.map((line) =>
				resolveBulkLine(line, bagCatalog, currencyType as number, subscriber, custom)
			)
			const buyable = resolved.filter(isBulkLine)

			const copies = buyable.reduce((n, line) => n + line.count, 0)
			if (copies > BULK_PURCHASE_CAP) {
				return refuse(`A bulk purchase is capped at ${BULK_PURCHASE_CAP} items`, 400)
			}
			// All-or-nothing: one unbuyable line stops the bag before anything is charged, and the
			// client is told why by the first thing that was wrong with it.
			const firstFailure = resolved.find((line): line is BulkLineFailure => !isBulkLine(line))
			if (!allowPartial && firstFailure !== undefined) return refuse(firstFailure.error)

			// Same as buyItem: a line gifting to an id that names nobody would charge the buyer and
			// strand the box. One lookup per DISTINCT recipient, and the whole bag refuses — a bad
			// recipient is a malformed request, not a line that merely didn't fit.
			const recipients = new Set<number>()
			for (const line of buyable) {
				const to = line.gift?.ToPlayerId
				if (Number.isInteger(to) && to !== id) recipients.add(to as number)
			}
			for (const to of recipients) {
				if ((await getAccount(c.env.DB, to)) === null) {
					return refuse('No such player to gift to', 404)
				}
			}

			// Decide what the balance covers BEFORE spending: lines are taken in request order
			// while they fit, so a bag that overruns still buys the items the player put in first.
			// The read is only for choosing; the single spend below is what actually settles, and
			// its `amount >= ?` guard is what makes that safe against a concurrent spend.
			const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
			const balance = await getBalance(c.env.DB, id, currencyType as number, startingTokens)
			const affordable: BulkPurchaseLine[] = []
			let total = 0
			for (const line of buyable) {
				const cost = line.price * line.count
				if (total + cost > balance) continue
				total += cost
				affordable.push(line)
			}
			const bought = new Set(affordable)
			// Without partial success an unaffordable line fails the whole bag — including the
			// lines that would have fitted, since the player asked for all of it or none.
			if (!allowPartial && affordable.length !== buyable.length) {
				return refuse('Insufficient balance')
			}
			// Nothing sold at all: there is no purchase to report, so this is a refusal rather
			// than a `Success: true` bag full of non-OK entries.
			if (affordable.length === 0) {
				return refuse(firstFailure?.error ?? 'Insufficient balance')
			}

			// One atomic debit for the whole bag. A false return means another request spent the
			// tokens between the read above and here, so nothing is granted and nothing changed.
			if (
				total > 0 &&
				!(await spendCurrency(c.env.DB, id, currencyType as number, total, startingTokens))
			) {
				return refuse('Insufficient balance')
			}

			// A query drop (a loot box) rolls against sf3, the big catalog. Read it ONCE for the
			// whole bag and only when a line actually holds one — a bag of ordinary items should
			// not pull a thousand-item catalog in to grant them.
			const rollCatalog = affordable.some(
				(line) => line.kind === 'catalog' && line.item.GiftDrop.IsQuery === true
			)
				? await loadRollCatalog(c)
				: undefined

			// Grant what sold, keeping each line's box so the entry built below can carry it.
			const packages = new Map<BulkPurchaseLine, Record<string, unknown> | null>()
			for (const line of affordable) {
				if (line.kind === 'custom') {
					// A custom item is a SALE between players, settled the way buyInvention settles
					// one: the buyer's share of the bag was debited above, so record ownership first
					// (a buyer who paid and got the item but left the creator unpaid is recoverable;
					// a buyer charged for nothing is not), then pay the creator the item's price.
					// The creator's signup grant is seeded BEFORE crediting them: `creditCurrency`
					// upserts the balance row, and `ensureStartingBalances` is an INSERT OR IGNORE,
					// so a creator who had never touched their balance would otherwise have the row
					// created here and lose their starting tokens forever. The creator is a
					// different, probably-online player with no response to read, so the sale is
					// pushed as a plain update carrying their RESULTING total (what `creditCurrency`
					// returns) — sending the payout would set their whole balance to it.
					const gift = line.gift
					const receiverId: number = Number.isInteger(gift?.ToPlayerId)
						? (gift?.ToPlayerId as number)
						: id
					await grantCustomAvatarItem(c.env.DB, receiverId, line.custom.CustomAvatarItemId)
					if (line.price > 0) {
						const creatorId = line.custom.CreatorAccountId
						await ensureStartingBalances(c.env.DB, creatorId, startingTokens)
						const creatorBalance = await creditCurrency(
							c.env.DB,
							creatorId,
							currencyType as number,
							line.price,
							startingTokens
						)
						await pushBalanceUpdate(c, creatorId, currencyType as number, creatorBalance)
					}
					if (receiverId === id || skipGiftBox) {
						// Self-buy (or packages bypassed): no box, the item is in the
						// recipient's inventory outright, and the entry below carries
						// the item itself for the client to render.
						packages.set(line, null)
						continue
					}
					// Gifted: ownership already landed above (instant, wearable before
					// the box is opened — the same CAI-first grant catalog drops do),
					// and the box is the announcement: it carries the item's guid so
					// the client renders the clothing, opening it grants nothing
					// twice (no GrantedAvatarItem/currency/XP on it), and the arrival
					// push pops it for the recipient now instead of next login.
					const fromPlayerId =
						gift !== null && gift.Anonymous !== true ? id : COACH_ACCOUNT_ID
					const message = giftMessage(gift)
					const giftContext = Number.isInteger(gift?.GiftContext)
						? (gift?.GiftContext as number)
						: null
					const drop: StoreGiftDrop = {
						FriendlyName: line.custom.Name,
						Tooltip: line.custom.Description ?? '',
						ConsumableItemDesc: '',
						AvatarItemDesc: '',
						CustomAvatarItemId: line.custom.CustomAvatarItemId,
						AvatarItemType: line.custom.OutfitType ?? 0,
						EquipmentPrefabName: '',
						EquipmentModificationGuid: '',
						Rarity: 20,
						CurrencyType: 0,
						Currency: 0,
						Context: giftContext ?? 0,
					}
					const { id: giftId } = await createGift(
						c.env.DB,
						receiverId,
						toGiftContent(drop, message, 0, null, null, fromPlayerId, giftContext)
					)
					const granted: GrantedGift = { id: giftId, drop }
					await pushGiftReceived(c, receiverId, granted, message, fromPlayerId, giftContext)
					packages.set(
						line,
						toGiftPackage(granted, receiverId, fromPlayerId, message, giftContext)
					)
					continue
				}
				// Same routing as buyItem: a Gift block sends the item (and its box) to another
				// player while the caller pays, a named gift shows the sender, and a self-buy or an
				// anonymous gift is attributed to the "Coach" system account.
				const gift = line.gift
				// Annotated: without it the inference of this handler's own type runs through the
				// hub call below and back, and tsc gives up on the initializer (TS7022).
				const receiverId: number = Number.isInteger(gift?.ToPlayerId)
					? (gift?.ToPlayerId as number)
					: id
				const fromPlayerId = gift !== null && gift.Anonymous !== true ? id : COACH_ACCOUNT_ID
				const message = giftMessage(gift)
				const giftContext = Number.isInteger(gift?.GiftContext)
					? (gift?.GiftContext as number)
					: null
				// One box per requested item, holding all `count` copies — the wire has one
				// `GiftPackage` per entry, and only a consumable can be asked for more than once
				// (`resolveBulkLine` refuses a bigger count on anything owned once).
				const granted = await grantGiftDrop(c, receiverId, line.item.GiftDrop, message, {
					rollCatalog,
					skipGiftBox,
					copies: line.count,
					fromPlayerId,
					giftContext,
				})
				// The response carries every box, but the client needs the immediate notification
				// to play its arrival/open flow for self-purchases as well as gifts. Skip only when
				// BypassGiftPackages omitted the box entirely.
				if (!skipGiftBox) {
					await pushGiftReceived(c, receiverId, granted, message, fromPlayerId, giftContext)
				}
				packages.set(
					line,
					// Null under `BypassGiftPackages`, which is the flag asking for exactly that —
					// the item is granted either way.
					skipGiftBox
						? null
						: toGiftPackage(granted, receiverId, fromPlayerId, message, giftContext)
				)
			}

			// One entry per REQUESTED item, in request order — the failures included, which is
			// where a partial bag says what it left behind.
			const updates = resolved.map((line) => {
				if (!isBulkLine(line)) {
					return {
						UpdateResponse: line.code,
						Data: {
							GiftPackage: null,
							PurchasableItemId: line.method.NumberId,
							CustomAvatarItem: null,
						} satisfies BulkPurchaseData,
					}
				}
				const sold = bought.has(line)
				return {
					UpdateResponse: sold ? UpdateResponse.OK : UpdateResponse.NotEnoughCredit,
					Data: {
						GiftPackage: packages.get(line) ?? null,
						PurchasableItemId: line.method.NumberId,
						CustomAvatarItem: sold && line.kind === 'custom' ? line.custom : null,
					} satisfies BulkPurchaseData,
				}
			})

			// One frame for the whole bag, not one per line: it SETS the account-wide bucket to the
			// resulting total read back from D1, so it agrees with the `Value.Balance` below and
			// with a `GET /balance` re-fetch instead of compounding — see the frame rule above
			// pushBalanceUpdate. Nothing moved on a free bag, so nothing is sent and the balance
			// read for the affordability check above still stands.
			let newBalance = balance
			if (total > 0) {
				newBalance = await getBalance(c.env.DB, id, currencyType as number, startingTokens)
				await pushBalancePurchase(c, id, currencyType as number, -total, newBalance)
			}
			// Support a verified creator: 7.5% of the bag's token total.
			// The key is minted once for this checkout, so the share is paid
			// once per bag — a second checkout is a second purchase.
			await paySupportedCreator(
				c,
				id,
				currencyType as number,
				total,
				`bulk:${crypto.randomUUID()}`,
				'bulkpurchase',
				affordable
					.map((line) =>
						line.kind === 'custom'
							? line.custom.CustomAvatarItemId
							: String(line.item.PurchasableItemId)
					)
					.join(','),
				startingTokens
			)
			return c.json({
				Success: true,
				Error: null,
				error_id: null,
				Value: {
					// The RESULTING total, unlike buyItem's change — and the bucket it belongs to.
					// `Platform` here is the client's `BalanceType` under a [DataMember] rename. A
					// capture from the reference server says 4 (RecNetPurchased) because it kept a
					// wallet per store; this server keeps ONE account-wide bucket, and the client SUMS
					// its buckets, so naming any other platform invents a second balance beside the
					// real one. See the frame rule above pushBalanceUpdate.
					Balance: newBalance,
					CurrencyType: currencyType,
					Platform: ALL_PLATFORMS,
					BalanceUpdates: updates,
				},
			})
		}
	)

	// Buy an invention. [Authorize]. A GET, despite being a purchase — the 2023 client sends
	// `?inventionId=…&requestedPrice=…` with no body, so that’s what we answer, in the v6 save
	// envelope that build reads. The 2025 build posts to `v3/buyInvention` below and wants a
	// different envelope back; the two share {@link settleInventionPurchase}, which is where
	// the money and the rules live, and build their own bodies from what it returns.
	.get(
		'/api/storefronts/v2/buyInvention',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Buy an invention',
			description: [
				'Looks the invention up by id, confirms the client’s `requestedPrice` still matches',
				'its stored `Price`, debits the buyer and pays the creator that price in',
				'RecCenterTokens (a free invention moves nothing), records ownership in',
				'`inventory_invention`, and returns the invention alongside the buyer’s resulting',
				'balance. When tokens moved, both players get a socket push carrying their RESULTING',
				'total — the buyer a StorefrontBalancePurchase, the CREATOR a StorefrontBalanceUpdate —',
				'which sets the account-wide bucket their client shows, agreeing with this body.',
				'A GET because that is how the client sends it.',
			].join(' '),
			security: AUTHED,
			parameters: [
				{
					name: 'inventionId',
					in: 'query',
					required: true,
					description: 'Invention id; missing or non-numeric is 400',
					schema: { type: 'integer' },
				},
				{
					name: 'requestedPrice',
					in: 'query',
					required: false,
					description: 'The price the client rendered; a mismatch is 409. Defaults to 0',
					schema: { type: 'integer' },
				},
			],
			responses: {
				200: json(BuyInventionResponse, 'The purchase result (invention + balance)'),
				400: json(
					ErrorResponse,
					'Missing/non-numeric inventionId, buying your own, or insufficient balance'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorResponse, 'The invention is not published, so it is not for sale'),
				404: json(ErrorResponse, 'No such invention'),
				409: json(ErrorResponse, 'Already owned, or the price has changed'),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const inventionId = Number.parseInt(c.req.query('inventionId') ?? '', 10)
			if (Number.isNaN(inventionId)) return c.json({ error: 'inventionId is required' }, 400)
			// Absent/non-numeric requestedPrice reads as 0, which only matches a free invention —
			// a priced one then fails the confirmation below rather than selling for nothing.
			const requestedPrice = Number.parseInt(c.req.query('requestedPrice') ?? '0', 10) || 0

			const settled = await settleInventionPurchase(c, id, inventionId, requestedPrice)
			if (settled instanceof Response) return settled

			return c.json({
				BalanceUpdateResponse: {
					Balance: settled.balance,
					BalanceType: ALL_PLATFORMS,
					CurrencyType: CurrencyType.RecCenterTokens,
					BalanceUpdates: [{ UpdateResponse: 0, Data: settled.invention }],
				},
				// The bare `{ Status, Invention, InventionVersion }` the v6 save serves — this
				// build's invention endpoints answer in it, and the client re-renders from it.
				InventionResponse: toSaveResult(settled.invention),
			})
		}
	)

	// Buy an invention, the way the 2025 client asks for it. [Authorize]. A POST carrying
	// `{ InventionId, RequestedPrice }` as JSON, where the v2 GET takes query params.
	//
	// The PURCHASE is identical — both settle through `settleInventionPurchase` — but the
	// RESPONSE is not, and that is the whole reason this route exists rather than an alias:
	// this build wraps the invention in the v9 save envelope and names its balance bucket
	// `Platform`. See `BuyInventionV3Response`. Both routes stay served: the 2023 build still
	// sends the GET, and it would not parse this body.
	.post(
		'/api/storefronts/v3/buyInvention',
		describeRoute({
			tags: ['Storefront'],
			summary: 'Buy an invention (JSON body)',
			description: [
				'The same purchase as `GET /api/storefronts/v2/buyInvention` — confirms the client’s',
				'`RequestedPrice` still matches the invention’s stored `Price`, debits the buyer and',
				'pays the creator that price in RecCenterTokens (a free invention moves nothing),',
				'records ownership in `inventory_invention`, and pushes both players a socket frame',
				'carrying their RESULTING total — but answered in a DIFFERENT envelope, which is why',
				'the route exists at all: `InventionResponse` is the v9 save’s',
				'`{ Value, Success, Error, error_id }` (its `InventionVersion` and `TagsResponse` null,',
				'since a buy mints neither) and the balance half names its bucket `Platform`, not v2’s',
				'`BalanceType`.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(BuyInventionRequest, 'The invention id and the price rendered'),
			responses: {
				200: json(BuyInventionV3Response, 'The purchase result (invention + balance)'),
				400: json(
					ErrorResponse,
					'Invalid body, missing InventionId, buying your own, or insufficient balance'
				),
				401: UNAUTHORIZED_RESPONSE,
				403: json(ErrorResponse, 'The invention is not published, so it is not for sale'),
				404: json(ErrorResponse, 'No such invention'),
				409: json(ErrorResponse, 'Already owned, or the price has changed'),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
			if (body === null || typeof body !== 'object' || Array.isArray(body)) {
				return c.json({ error: 'Invalid request body' }, 400)
			}
			const inventionId = body.InventionId
			if (!Number.isInteger(inventionId)) {
				return c.json({ error: 'InventionId is required' }, 400)
			}
			// Read the same way as v2’s query param: an absent or non-integer RequestedPrice is 0,
			// which only matches a free invention — a priced one then fails the confirmation rather
			// than selling for nothing.
			const requestedPrice = Number.isInteger(body.RequestedPrice)
				? (body.RequestedPrice as number)
				: 0

			const settled = await settleInventionPurchase(c, id, inventionId as number, requestedPrice)
			if (settled instanceof Response) return settled

			return c.json({
				// The v9 SAVE envelope, not v6's bare `{ Status, Invention, InventionVersion }`:
				// `Value` under `{ Success, Error, error_id }`, with `Invention` the client's 28-key
				// `RRInvention`. A buy mints no version and takes no tags, so both of those keys are
				// present and NULL — which is safe here for the same reason it is on the save: the
				// client reads `Success` and `Value.Invention` and nothing else. `Value` itself must
				// never be null under `Success: true` — that dereference is what crashes it.
				InventionResponse: {
					Value: {
						Status: 0,
						Invention: toInventionV9(settled.invention),
						InventionVersion: null,
						TagsResponse: null,
					},
					Success: true,
					Error: null,
					error_id: null,
				},
				// `BalanceResponseDTO`, the same one the bulk purchase answers in — so the bucket key
				// is `Platform`, NOT the `BalanceType` the v2 body sends. The client's member IS named
				// `BalanceType`, but it carries a [DataMember] rename to `Platform` and its decoder
				// drops what it doesn't know, so spelling it `BalanceType` here would land this balance
				// in bucket 0 beside the real one. `Balance` is the RESULTING total, as in v2.
				BalanceUpdateResponse: {
					BalanceUpdates: [{ UpdateResponse: 0, Data: toInventionV9(settled.invention) }],
					Balance: settled.balance,
					CurrencyType: CurrencyType.RecCenterTokens,
					// The capture says 0 (SteamPurchased) because the reference server kept a wallet per
					// platform. This one keeps ONE bucket and the client SUMS them, so naming 0 here
					// while every socket frame names -2 is exactly the phantom second balance that
					// doubled players' tokens twice before. -2, like every other surface.
					Platform: ALL_PLATFORMS,
				},
			})
		}
	)

	// Storefront ad-carousel items. Real Rec Room items (IDs exist in toptoday).
	.get(
		'/api/storefronts/v1/adcarouselitems',
		listRoute('Storefront ad-carousel items', 'Featured carousel items'),
		(c) => {
			c.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
			return c.json(adCarouselItems)
		}
	)

	// Storefront objectives. The 2023 client lists api/storefronts/v1/objectives.
	.get(
		'/api/storefronts/v1/objectives',
		listRoute('Storefront objectives', 'Store objectives for the 2023 client (empty)'),
		(c) => {
			c.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
			return c.json([])
		}
	)

	// Storefront "top today" items. Serves the Rec Center storefront catalog (which is
	// the full authentic main-store catalog — see STOREFRONT_ALIASES).
	.get(
		'/api/storefronts/v1/toptoday',
		listRoute('Storefront top-today items', 'Top today storefront'),
		async (c) => {
			storefrontCacheHeaders(c)
			const storefront = await loadStorefront(c, 2)
			if (!storefront) return c.notFound()
			return c.json(storefront)
		}
	)

	// Current weekly challenge. The rotation is GENERATED from the calendar week (see
	// challenge-rotation.ts — the same five challenges, window and gift for everyone, derived
	// from the week index; static/weekly-challenge.json pins it instead when it carries
	// challenges), but each challenge's state is per-player, so the caller's rows from
	// `challenge_status` are stamped over the week's: `Complete` over the published `false`,
	// and `Config` over the published rule tree — the client evaluates that tree locally and
	// reports it back with its running counts written into it (`cc`/`c`), so serving the
	// pristine tree back is what makes partial progress reset every session.
	// Auth is OPTIONAL: without a valid bearer the week is served unstamped rather than 401,
	// since the rotation is public information and a 404/401 on this route can stall the
	// client's load orchestration.
	.get(
		'/api/challenge/v2/getCurrent',
		describeRoute({
			tags: ['Econ'],
			summary: 'Current weekly challenge',
			description: [
				'This week’s rotation — generated from the calendar week — with each challenge’s',
				'`Complete` and `Config` stamped from the caller’s progress rows, the stored `Config`',
				'carrying the client’s running counts. Auth is optional: unauthenticated callers get',
				'the week unstamped, every `Complete` false and every `Config` as published.',
			].join(' '),
			security: OPTIONAL_AUTHED,
			responses: { 200: json(JsonObject, 'The current weekly challenge') },
		}),
		async (c) => {
			const [pool, id] = await Promise.all([loadEquipmentGiftPool(c), authedId(c)])
			const rotation = withWeeklyGift(buildRotation(new Date()), pool)
			if (id === null) { c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300'); return c.json(rotation) }
			const statuses = await getChallengeStatuses(c.env.DB, id, rotation.ChallengeMapId)
			if (statuses.size === 0) return c.json(rotation)
			// Rebuild rather than mutate: the generated rotation is cached module state shared
			// by every request this isolate serves, so stamping it in place would leak one
			// player's progress to the next caller.
			return c.json({
				...rotation,
				Challenges: rotation.Challenges.map((challenge) => {
					const status = statuses.get(challenge.ChallengeId)
					if (status === undefined) return challenge
					// A row with no stored tree (never reported one) keeps the authored `Config`;
					// overwriting it with null would hand the client a challenge it can't evaluate.
					return {
						...challenge,
						Complete: status.complete,
						Config: status.config ?? challenge.Config,
					}
				}),
			})
		}
	)

	// Report progress on a weekly challenge. [Authorize]. The client evaluates the
	// challenge's rule tree locally and posts ChallengeMapId/ChallengeId, that tree in
	// `Config`, and whether it now considers the challenge `Complete`. Both are persisted
	// (keyed by account + challenge): the posted tree is the catalog's definition with the
	// client's running counts written into it, so it is this player's progress, and
	// `getCurrent` serves it back in place of the authored tree. Echoes the identifying
	// fields back with the state the row now holds — which is not always what was posted,
	// since completion latches within a rotation and a report with no `Config` keeps the
	// stored tree.
	.post(
		'/api/challenge/v2/updateProgress',
		describeRoute({
			tags: ['Econ'],
			summary: 'Report weekly-challenge progress',
			description: [
				'Persists the reported completion and rule tree into `challenge_status`, keyed by',
				'account + challenge, so `getCurrent` can serve the player’s own progress back.',
				'Completion latches within a rotation and a report carrying no `Config` keeps the',
				'stored tree, so the echoed fields are the stored values, not the posted ones.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(ChallengeProgressRequest, 'Challenge ids + the evaluated rule tree'),
			responses: {
				200: json(ChallengeProgressResponse, 'Echoed fields with the stored completion'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const body = await c.req
				.json<{
					ChallengeMapId?: string | number
					ChallengeId?: string | number
					Config?: string
					Complete?: string | boolean
				}>()
				.catch(() => ({}) as Record<string, never>)
			const challengeMapId = Number(body.ChallengeMapId) || 0
			const challengeId = Number(body.ChallengeId) || 0
			const config = typeof body.Config === 'string' ? body.Config : null
			// Nothing to key a row on — echo the body back rather than writing a (0, 0) row.
			const stored =
				challengeId === 0
					? { complete: parseBool(body.Complete), config }
					: await recordChallengeProgress(c.env.DB, id, {
							challengeMapId,
							challengeId,
							complete: parseBool(body.Complete),
							config,
						})
			// This report may have been the last one of the set. Only a completing report on
			// the LIVE rotation can be — an old rotation's set can no longer be finished, and
			// an unfinished challenge means the set isn't either, so neither is worth a read.
			// The response is unchanged whether or not a gift was won: the client learns about
			// the box from `GET /api/avatar/v2/gifts`, and adding a field here would be
			// inventing response shape the client never sent us.
			if (stored.complete && challengeId !== 0 && challengeMapId === rotationMapId(new Date())) {
				// Each finished challenge pays tokens once per rotation; the claim
				// row gates repeats. Only challenges the live rotation publishes pay.
				const rotation = buildRotation(new Date())
				if (
					rotation.Challenges.some((ch) => ch.ChallengeId === challengeId) &&
					dwellSatisfied(c, stored.firstReportedAt) &&
					(await challengePayoutsLastHour(c.env.DB, id)) < 3
				) {
					const claimedTokens = await claimChallengeTokens(
						c.env.DB,
						id,
						challengeMapId,
						challengeId,
						CHALLENGE_TOKEN_REWARD
					).catch(() => false)
					if (claimedTokens) {
						await payChallengeTokens(c, id, CHALLENGE_TOKEN_REWARD).catch((err) =>
							logger.error('failed to pay challenge tokens', {
								accountId: id,
								challengeId,
								error: err instanceof Error ? err.message : String(err),
							})
						)
					}
				}
				await awardChallengeGift(c, id)
			}
			return c.json({
				ChallengeMapId: challengeMapId,
				ChallengeId: challengeId,
				Config: stored.config ?? '',
				Complete: stored.complete,
			})
		}
	)

	// Pending game rewards. Returns "[]".
	.get('/api/gamerewards/v1/pending', listRoute('Pending game rewards', 'Empty for now'), (c) =>
		c.json([])
	)

	// Request a game reward. [Authorize]. The client asks whenever it thinks one is due,
	// posting the type and the message to show for it (`rewardType=FirstActivityOfDay&
	// Message=First Game of the Day`, or `rewardType=PostGameActivity&Message=Activity
	// completed!&giftContext=Soccer`) — so whether a reward is actually OWED is decided
	// here, from `reward_status`: one claim per type per activity per hour, atomically.
	//
	// A claim pays GAME_REWARD_XP into `progression` and hands over a gift box carrying that
	// XP, announced with the same GiftPackageReceivedImmediate frame the weekly gift uses —
	// the client posted the message to show, so the box wears it. An on-cooldown ask changes
	// nothing and pays nothing.
	//
	// The response stays `[]` either way. It is what the client already accepts, and the box
	// is how a reward is delivered, so there is no captured shape to put the payout in — the
	// reference answers its own (different, selection-based) flow with a success envelope,
	// not a list of rewards.
	//
	// `giftContext` (the activity, e.g. `Soccer`) is part of the cooldown key: the first
	// activity of the day is per ACTIVITY, so a player who moves from Soccer to Paintball is
	// owed another reward while a second Soccer match inside the hour is not. An ask that
	// sends no context keys on `''`.
	//
	// It also picks the PRIZE: a context that is a key of `static/quest-rewards.json`
	// (`Dodgeball`, `Quest_Goblin_S`, …) draws one of that activity's rewards — an avatar item
	// granted into the inventory, or Laser Tag's ticket payout — and the box carries it, with
	// the activity's own `GiftContext`. A context the table doesn't know gets the XP-only box.
	.post(
		'/api/gamerewards/v1/request',
		describeRoute({
			tags: ['Econ'],
			summary: 'Request a game reward',
			description: [
				'Claims one reward of `rewardType` in `giftContext` per hour per player, recorded in',
				'`reward_status`. The cooldown is per (type, activity), so a different activity is',
				'owed another reward while the same one is not; an ask with no `giftContext` keys on',
				'the empty context. A `giftContext` that names an activity in `quest-rewards.json`',
				'(`Dodgeball`, `Quest_Goblin_S`, …) draws one of that activity’s rewards and grants it;',
				'any other claim pays XP only. The reward rides in a gift box, so a claim and a',
				'rejected (on-cooldown) ask both answer `[]`.',
			].join(' '),
			security: AUTHED,
			requestBody: form(GameRewardRequest, 'The reward type and its display message'),
			responses: {
				200: json(JsonArray, 'The rewards granted — always [] while the payload is stubbed'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
			const rewardType = typeof body.rewardType === 'string' ? body.rewardType : ''
			// Anticheat: unknown reward TYPES pay nothing. An unknown giftContext
			// (e.g. Crescendo, which has no quest-rewards.json table yet, or any
			// activity the table never captured) is normalised to the empty
			// context instead of paying nothing: it earns the plain XP box the
			// handler comment promises, under the SAME shared cooldown key as a
			// contextless ask — so rotating invented context strings cannot farm
			// extra claims (the global slot + daily cap still apply on top).
			const KNOWN_REWARD_TYPES = new Set(['FirstActivityOfDay', 'PostGameActivity'])
			if (!KNOWN_REWARD_TYPES.has(rewardType)) return c.json([])
			const postedContext = typeof body.giftContext === 'string' ? body.giftContext : ''
			const giftContext = postedContext in questRewards ? postedContext : ''
			const slot = await claimRewardSlot(
				c.env.DB, id, rewardType, giftContext,
				intVar(c.env.ANTICHEAT_REWARD_GLOBAL_COOLDOWN_MS, 10 * 60 * 1000)
			)
			if (slot === null) return c.json([])
			const claimed = await claimReward(c.env.DB, id, rewardType, giftContext)
			if (claimed === null) {
				await releaseRewardSlot(c.env.DB, slot)
				return c.json([])
			}
			const message =
				typeof body.Message === 'string' && body.Message !== ''
					? body.Message
					: DEFAULT_GAME_REWARD_MESSAGE
			// Bank the XP first: it is the reward, and the box is the wrapper the client shows.
			// A failure here must not leave a box promising XP that was never credited.
			const { progression, levelsGained } = await addXp(c.env.DB, id, GAME_REWARD_XP)
			// An activity the reward table knows pays one of ITS rewards the player lacks — the
			// item rides in the box and is granted with it. Anything else gets the plain XP box.
			const questReward = await pickQuestReward(c.env.DB, id, giftContext)
			const itemKey = questReward?.AvatarItemDesc || questReward?.EquipmentModificationGuid
			const drop =
				questReward === null
					? toGameRewardDrop()
					: toQuestRewardDrop(questReward, itemKey ? await getCatalogItem(c.env.DB, itemKey) : null)
			// A currency reward (Laser Tag's tickets) is credited here: `grantGiftDrop` grants
			// items, not balances. Seed the signup grant first — `creditCurrency` upserts the
			// row, and a never-touched RecCenterTokens balance would otherwise lose it.
			if (drop.Currency > 0 && drop.CurrencyType !== CurrencyType.Invalid) {
				const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
				await ensureStartingBalances(c.env.DB, id, startingTokens)
				const balance = await creditCurrency(
					c.env.DB,
					id,
					drop.CurrencyType,
					drop.Currency,
					startingTokens
				)
				await pushBalanceUpdate(c, id, drop.CurrencyType, balance)
			}
			const granted = await grantGiftDrop(c, id, drop, message)
			await pushGiftReceived(c, id, granted, message, COACH_ACCOUNT_ID)
			// Every grant moves the bar, whether or not it crossed a level.
			await pushProgressionUpdate(c, id, progression)
			// …and every level crossed is worth a box of its own tier.
			await grantLevelUpGifts(c, id, { progression, levelsGained })
			logger.info('game reward claimed', {
				accountId: id,
				rewardType,
				giftContext,
				grantCount: claimed,
				message,
				xp: GAME_REWARD_XP,
				level: progression.Level,
				levelsGained,
				levelXp: progression.XP,
				giftId: granted.id,
			})
			return c.json([])
		}
	)

	// The player's room keys. Returns "[]".
	.get('/api/roomkeys/v1/mine', listRoute('The player’s room keys', 'Empty for now'), (c) =>
		c.json([])
	)
	// Room keys for a given room (client calls this on the econ host). [] with no DB.
	.get('/api/roomkeys/v1/room', listRoute('Room keys for a room', 'Empty for now'), (c) =>
		c.json([])
	)

	// The Flux Rec+ sign-up bonus: which bonus is running and the token price window
	// the free items are drawn from. Fixed numbers, the same for every caller.
	//
	// Unauthenticated, like the subscription lookup below and for the same reason: the
	// client reads this while putting the RR+ page together, nothing in the answer is
	// per-account, and a 401 would only be a way for that load to stall. (The `api` copy of
	// this path does validate a token, mirroring the reference server.)
	.get(
		'/api/CampusCard/v1/SignUpBonus',
		describeRoute({
			tags: ['Econ'],
			summary: 'Flux Rec+ sign-up bonus',
			description: [
				'The bonus a player gets for taking out Flux Rec+: which bonus is running',
				'(`RRPlusSignUpBonusId`) and the token price window the free items are picked from.',
				'Fixed values — nothing here is per-account or stored, so no auth is required and',
				'every caller gets the same three numbers.',
			].join(' '),
			responses: { 200: json(RRPlusSignUpBonus, 'The running sign-up bonus') },
		}),
		(c) =>
			c.json({
				RRPlusSignUpBonusId: 3,
				MinFreeItemsPrice: 6000,
				MaxFreeItemsPrice: 10000,
			})
	)

	// Buy Flux Rec+ with tokens. The only token way to get Plus: a one-time token
	// payment (no real-money store, no Discord claim). Sets the account's `hasPlus`
	// flag, which the auth worker stamps into the token's `rn.plus` claim at the
	// NEXT login — the buyer signs in again and the client reports an active
	// subscription. There is no authentic token price, so the price comes only from
	// the operator's PLUS_PRICE_TOKENS var — with none configured the purchase is
	// unavailable (400 `no_price_configured`) rather than invented.
	//
	// Auth-gated: 401 without a valid token. 400 when the caller already has Plus,
	// can't cover the price, or no price is configured.
	.post(
		'/api/CampusCard/v1/PurchaseWithTokens',
		describeRoute({
			tags: ['Econ'],
			summary: 'Buy Flux Rec+ with tokens',
			description: [
				'One-time token purchase of Flux Rec+. Spends the operator-configured',
				'PLUS_PRICE_TOKENS and sets the account’s `hasPlus` flag; the subscription',
				'appears after the next login, when auth stamps the `rn.plus` claim. With',
				'no PLUS_PRICE_TOKENS configured the purchase is unavailable (400',
				'`no_price_configured`) — no price is invented.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(SubscriptionResponse, 'The new Flux Rec+ subscription'),
				400: json(ErrorResponse, 'Already subscribed, insufficient tokens, or no price configured'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			if (await isSubscriber(c)) {
				return c.json(
					{ error: 'already_owned', error_description: 'account already has Flux Rec+' },
					400
				)
			}
			const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
			const price = plusPriceTokens(c.env)
			if (price === null) {
				return c.json(
					{
						error: 'no_price_configured',
						error_description: 'Flux Rec+ has no token price configured',
					},
					400
				)
			}
			const paid = await spendCurrency(
				c.env.DB,
				id,
				CurrencyType.RecCenterTokens,
				price,
				startingTokens
			)
			if (!paid) {
				return c.json(
					{
						error: 'insufficient_funds',
						error_description: `Flux Rec+ costs ${price} tokens`,
					},
					400
				)
			}
			// Monthly subscription: 30 days from now. Stored as ISO timestamps;
			// at expiry it lapses (no auto-renewal charge — see
			// UpdateAndGetSubscription).
			const now = new Date()
			const expires = new Date(now)
			expires.setUTCDate(expires.getUTCDate() + PLUS_DURATION_DAYS)
			const sinceIso = now.toISOString()
			const untilIso = expires.toISOString()
			await c.env.DB.prepare(
				"UPDATE account SET data = json_set(data, '$.hasPlus', json('true'), '$.plusSince', ?2, '$.plusUntil', ?3) WHERE account_id = ?1"
			)
				.bind(id, sinceIso, untilIso)
				.run()
			// Instant in place: subscription refetch + login refresh re-stamps
			// rn.plus, so the buyer does not sign in again to see Plus.
			try {
				const hub = c.env.RECFLARE_NOTIFICATIONS_HUB.getByName(HUB_INSTANCE)
				await hub.notifyPlayerEphemeral(id, NotificationType.CommerceSubscriptionUpdate, {})
				await hub.notifyPlayerEphemeral(id, NotificationType.RefreshLogin, {})
			} catch (err) {
				logger.error('failed to push Plus purchase update', {
					accountId: id,
					error: err instanceof Error ? err.message : String(err),
				})
			}
			return c.json({
				Subscription: plusSubscription(id, sinceIso, untilIso),
				PlatformAccountSubscribedPlayerId: null,
			})
		}
	)

	// Credit a Flux-site token pack. Internal: the accounts worker calls this
	// with a service token minted as the account, after the site verified the
	// Flux Coins debit. Idempotent per key so client retries never double-pay.
	.post(
		'/api/fluxsocial/credit-tokens',
		describeRoute({
			tags: ['Econ'],
			summary: 'Credit a Flux-site token pack',
			description: [
				'Internal grant for token packs bought on Flux Social with Flux Coins.',
				'Called by the accounts worker as the account; idempotent per',
				'idempotencyKey — a retry replays the original balance.',
			].join(' '),
			security: AUTHED,
			requestBody: jsonBody(FluxTokenCreditRequest, 'Tokens to credit + idempotency key'),
			responses: {
				200: json(FluxTokenCreditResponse, 'Resulting token balance'),
				400: json(ErrorResponse, 'Invalid amount or missing idempotency key'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			if (!(await validateServiceScope(c.req.raw, await cachedSecret(c.env.JWT_SECRET), 'fluxsocial:credit-tokens'))) return unauthorized(c)
			const body = (await c.req.json().catch(() => null)) as {
				amount?: unknown
				idempotencyKey?: unknown
			} | null
			const amount = body?.amount
			const idempotencyKey =
				typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : ''
			if (!Number.isInteger(amount) || (amount as number) <= 0 || (amount as number) > 100000 || !idempotencyKey) {
				return c.json(
					{ error: 'invalid_request', error_description: 'amount and idempotencyKey required' },
					400
				)
			}
			const startingTokens = intVar(c.env.STARTING_TOKENS, DEFAULT_STARTING_TOKENS)
			const { balance, applied } = await grantTokenPack(
				c.env.DB,
				id,
				amount as number,
				idempotencyKey,
				startingTokens
			)
			return c.json({ tokens: balance, applied })
		}
	)

	// Subscription lookup (Flux Rec+, the client's `CampusCard`). Plus lives on
	// the account row (hasPlus/plusSince/plusUntil) — bought with tokens via
	// PurchaseWithTokens, granted by admin, or claimed — and is answered from
	// that row, so a grant to an online player applies on this very call (the
	// grant pushes CommerceSubscriptionUpdate to trigger it), with no relog.
	//
	// Expiry LAPSES, it never auto-charges: the old handler charged the token
	// price to "renew" any expired — or legacy dateless — membership, which
	// took tokens from admin/Discord-granted members and removed Plus from
	// those who could not pay. A lapsed member re-buys or is re-granted.
	//
	// Auth is OPTIONAL, and a missing or invalid token answers "no subscription"
	// rather than 401: the client posts this while loading, so an error here can
	// stall its load orchestration, and "you aren't subscribed" is the truthful
	// answer for an anonymous caller anyway. Never read from the body.
	.post(
		'/api/CampusCard/v1/UpdateAndGetSubscription',
		describeRoute({
			tags: ['Econ'],
			summary: 'Subscription lookup',
			description: [
				'The caller’s Flux Rec+ subscription, answered from the account row',
				'(`hasPlus`/`plusSince`/`plusUntil`), so an admin grant applies instantly',
				'without signing in again. An active member reports a Gold (`Level` 0)',
				'monthly (`Period` 0) subscription on `PlatformType` -1 (All) expiring at',
				'`plusUntil` (never-expiring grants report a far-future date); expired or',
				'removed memberships report `{}` and are never auto-charged a renewal.',
				'The `developer` role does NOT confer it. Auth is optional — a missing or',
				'invalid token reads as “not subscribed”, not 401.',
			].join(' '),
			responses: {
				200: json(SubscriptionResponse, 'The subscription, or `{}` for no subscription'),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return c.json({})
			const now = new Date()
			const account = await getAccount(c.env.DB, id).catch(() => null)
			if (!account) {
				// No row to read: the token claim is the only evidence (legacy).
				if (!(await validateAndGetPlus(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))) {
					return c.json({})
				}
				return c.json({
					Subscription: plusSubscription(id, now.toISOString(), PLUS_NEVER_EXPIRES_ISO),
					PlatformAccountSubscribedPlayerId: null,
				})
			}
			if (!isPlusActive(account, now)) return c.json({})
			return c.json({
				Subscription: plusSubscription(
					id,
					account.plusSince ?? now.toISOString(),
					account.plusUntil ?? PLUS_NEVER_EXPIRES_ISO
				),
				PlatformAccountSubscribedPlayerId: null,
			})
		}
	)

	// The 2026 subscription-season DTO: a correctly-shaped disabled season
	// so the client UI formatter does not throw or retry. No older shape.
	.get(
		'/api/subscriptionseasons/v1/seasons/current',
		describeRoute({
			tags: ['Econ'],
			summary: 'Current subscription season',
			responses: { 200: json(JsonObject, 'Current season DTO') },
		}),
		(c) =>
			c.json({
				SubscriptionSeasonId: '00000000-0000-0000-0000-000000000000',
				Name: '',
				ImageName: '',
				StartAt: '0001-01-01T00:00:00Z',
				NextSeasonStart: null,
				Milestones: [],
			})
	)

	// Membership prices for the Flux Rec+ purchase UI. The 2025 client calls this
	// when opening the Membership page; without it the client shows
	// "Error loading membership prices." Prices are in tokens (not real money).
	// Rec Room+ was a real-money subscription, so there is no authentic token
	// price: the single monthly price comes only from the operator's
	// PLUS_PRICE_TOKENS var, and with none configured the list is empty (no
	// invented yearly tier — the old 10x-yearly price was fabricated and is gone).
	.get(
		'/api/subscriptions/v1/prices',
		describeRoute({
			tags: ['Econ'],
			summary: 'Flux Rec+ membership prices',
			description:
				'Returns the token prices for Flux Rec+ membership. Prices are in tokens, not real money.',
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'The membership prices'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const price = plusPriceTokens(c.env)
			return c.json({
				Prices:
					price === null
						? []
						: [
								{
									DurationMonths: 1,
									TokenPrice: price,
									Name: 'Flux Rec Plus 1 Month',
								},
							],
			})
		}
	)

	// Purchase Flux Rec+ membership with tokens. REMOVED 2026-10-01: this was an
	// invented parallel purchase path (custom route, custom `player_subscription`
	// table whose migration never applied, hardcoded 1,000-token starting balance)
	// that wrote to a table nothing reads — `UpdateAndGetSubscription` answers from
	// the account's `plusSince`/`plusUntil` JSON. The single token-funded purchase
	// path is CampusCard `PurchaseWithTokens` above.

	// Whether the caller can start a Maker AI free trial. The 2026 client changed the
	// response type from a bare boolean to a DTO. An empty DTO preserves the disabled
	// state through default field values and, critically, lets MakerAIModel finish loading.
	//
	// Auth-gated (401 on a missing or invalid token) even though the answer is the same for
	// everyone, because the reference validates the token before answering and eligibility
	// is a per-account question the moment anything does run trials.
	.get(
		'/api/makerai/checkfreetrialeligibility',
		describeRoute({
			tags: ['Econ'],
			summary: 'Maker AI free-trial eligibility',
			description: [
				'Whether the caller can start a Maker AI free trial. Always `false` — nothing here',
				'runs trials. The body is a bare JSON boolean, not an envelope.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(MakerAiFreeTrialEligibilityResponse, 'Disabled response'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json({})
		}
	)

	// The caller's progress through the refer-a-friend rewards: how many of their referrals
	// have been verified, and which rewards they have taken from that track.
	//
	// Nothing here runs a referral programme, so nobody has referred anybody: the count is 0
	// and the reward list is empty. That is a real answer rather than a stub — it is what a
	// player who has referred nobody sees — so the client draws an untouched track, which is
	// exactly the state this server is in.
	//
	// The payload is NESTED under `value`, unlike econ's flat balance bodies.
	.get(
		'/api/incentivizedreferrals/progress',
		describeRoute({
			tags: ['Econ'],
			summary: 'The caller’s referral-reward progress',
			description: [
				'How many of the caller’s referrals have been verified and which referral rewards they',
				'have claimed, under a `{ success, value }` envelope. Always 0 and empty — no referral',
				'programme runs here — which the client renders as an untouched reward track.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(ReferralProgressResponse, 'The caller’s progress — always zero'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			return c.json({
				success: true,
				value: { ReferralsVerifiedCount: 0, PlayerReferralRewards: [] },
			})
		}
	)

	// Everyone in the influencer partner program, by account id — the list the client keeps
	// so it can badge an influencer wherever they turn up, rather than asking per player.
	//
	// Membership is the verification badge: every account with `isVerified` on its blob
	// (granted via admin `POST /api/admin/v1/verified/set`), read live. This is the LIST
	// counterpart of the single-creator resolve below — a 200 carrying the id list
	// (empty when nobody is verified), because "nobody is" is a complete answer to "who is?".
	//
	// `take` caps how many ids come back (ascending account id); absent/invalid means all.
	.get(
		'/api/influencerpartnerprogram/influencers',
		describeRoute({
			tags: ['Econ'],
			summary: 'Every influencer in the partner program',
			description: [
				'The account ids in the influencer partner program, as `{ InfluencerIds }` — an object',
				'around the list, not a bare array. Membership is the verification badge: every',
				'account with `isVerified` set, read live. `take` caps the list length.',
			].join(' '),
			security: AUTHED,
			parameters: [
				{
					name: 'take',
					in: 'query',
					required: false,
					description: 'How many ids to return (ascending account id). Absent means all verified ids.',
					schema: { type: 'integer' },
				},
			],
			responses: {
				200: json(InfluencerIdsResponse, 'The verified (influencer) account ids'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const take = Number.parseInt(c.req.query('take') ?? '', 10)
			const limit = Number.isInteger(take) && take > 0 ? Math.min(take, 10000) : 10000
			return c.json({ InfluencerIds: await getVerifiedAccountIds(c.env.DB, limit) })
		}
	)

	// Resolve one verified creator: `accountId` answers that id when the
	// account carries the verification badge, else 0; `username` (the support
	// code flow) resolves the name the same way. A BARE NUMBER is the whole
	// body — the client's converter maps 0 to null, anything else to that
	// influencer — not a number wrapped in an object.
	.get(
		'/api/influencerpartnerprogram/influencer',
		describeRoute({
			tags: ['Econ'],
			summary: 'Resolve a verified creator',
			description: [
				'The verified creator named by `accountId` or `username`, as a BARE NUMBER —',
				'their account id when they carry the verification badge (`isVerified`),',
				'else `0`. Auth-gated; a missing or invalid token is a 401.',
			].join(' '),
			security: AUTHED,
			parameters: [
				{
					name: 'accountId',
					in: 'query',
					required: false,
					description:
						'The account being asked about. Verified accounts answer their id, others 0.',
					schema: { type: 'integer' },
				},
				{
					name: 'username',
					in: 'query',
					required: false,
					description: 'A support code / username to resolve to a verified creator id, or 0.',
					schema: { type: 'string' },
				},
			],
			responses: {
				200: json(InfluencerTierResponse, 'The verified creator id, or 0'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const username = c.req.query('username')
			if (username) {
				const account = await getAccountByUsername(c.env.DB, username)
				return c.json(account?.isVerified === true ? account.accountId : NO_INFLUENCER)
			}
			const accountId = Number.parseInt(c.req.query('accountId') ?? '', 10)
			if (!Number.isInteger(accountId) || accountId <= 0) return c.json(NO_INFLUENCER)
			return c.json(await verifiedCreatorId(c.env.DB, accountId))
		}
	)

	// The caller's SUPPORTED creator — what the Support button state reads.
	// A bare account id, 0 when they support nobody or the 45 days ran out.
	// A creator who lost the badge also reads 0: support of an unverified
	// account earns nothing and must not render as live.
	.get(
		'/api/influencerpartnerprogram/myinfluencer',
		describeRoute({
			tags: ['Econ'],
			summary: 'The caller’s supported creator',
			description: [
				'The account id of the verified creator the caller currently supports',
				'(45 days from when they last pressed Support), as a BARE NUMBER.',
				'`0` when they support nobody, it expired, or the creator lost the badge.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(InfluencerTierResponse, 'The supported creator id, or 0'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const support = await getActiveCreatorSupport(c.env.DB, id)
			if (!support) return c.json(NO_INFLUENCER)
			return c.json(await verifiedCreatorId(c.env.DB, support.creatorAccountId))
		}
	)

	// Support a verified creator for 45 days. The client posts form fields
	// (`influencerAccountId`, or `username` from the support-code flow) and
	// only checks success; JSON and query spellings are accepted too so a
	// build that sends either still lands. Renewing restarts the 45 days;
	// supporting someone else switches. Only verified creators can be
	// supported, and never yourself — both would mint the 7.5% share.
	.post(
		'/api/influencerpartnerprogram/support',
		describeRoute({
			tags: ['Econ'],
			summary: 'Support a verified creator',
			description: [
				'Support the verified creator named by form field `influencerAccountId`',
				'or `username` for 45 days. While live, the creator earns 7.5% of the',
				'caller’s token store spend. 404 when the creator does not exist or is',
				'not verified; 400 for self-support.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'The support now live, with its expiry'),
				400: json(ErrorResponse, 'Self-support, or no creator named'),
				401: UNAUTHORIZED_RESPONSE,
				404: json(ErrorResponse, 'No such verified creator'),
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			const fields = await wishlistFields(c)
			const field = (name: string): unknown => fields[name] ?? c.req.query(name)
			const rawId =
				field('influencerAccountId') ?? field('InfluencerAccountId') ?? field('accountId')
			const username = field('username') ?? field('Username') ?? field('code')
			let creator = null
			const creatorId =
				typeof rawId === 'number'
					? rawId
					: typeof rawId === 'string'
						? Number.parseInt(rawId, 10)
						: Number.NaN
			if (Number.isInteger(creatorId) && creatorId > 0) {
				creator = await getAccount(c.env.DB, creatorId)
			} else if (typeof username === 'string' && username !== '') {
				creator = await getAccountByUsername(c.env.DB, username)
			} else {
				return c.json({ error: 'influencerAccountId or username is required' }, 400)
			}
			if (!creator || creator.isVerified !== true) {
				return c.json({ error: 'No such verified creator' }, 404)
			}
			if (creator.accountId === id) {
				return c.json({ error: 'You cannot support yourself' }, 400)
			}
			const support = await setCreatorSupport(c.env.DB, id, creator.accountId)
			await pushInfluencerSupported(c, id, creator.accountId)
			return c.json({
				Success: true,
				Influencer: creator.accountId,
				SupportedInfluencerId: creator.accountId,
				ExpiresAt: support.expiresAt,
			})
		}
	)

	// Stop supporting. Idempotent — removing with nothing set still succeeds,
	// which is what a fire-and-forget client button needs.
	.post(
		'/api/influencerpartnerprogram/remove',
		describeRoute({
			tags: ['Econ'],
			summary: 'Stop supporting a creator',
			description: 'Ends the caller’s creator support immediately. Idempotent.',
			security: AUTHED,
			responses: {
				200: json(JsonObject, 'Support removed'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)
			await removeCreatorSupport(c.env.DB, id)
			await pushInfluencerSupported(c, id, null)
			return c.json({ Success: true, SupportedInfluencerId: null })
		}
	)

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare econ',
					version: '1.0.0',
					description: [
						'Avatar and economy endpoints for recflare, a private-server reimplementation of the',
						'Rec Room backend. The client calls these on the `econ` host; many are also served by',
						'the `api` worker. Storefront catalogs are static assets (`sf{N}.json`); balances,',
						'inventory, consumables, saved outfits and gift boxes are D1-backed.',
					].join('\n'),
				},
				servers: [{ url: 'https://econ.recflare.net', description: 'Production' }],
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'An `access_token` from the auth worker’s `POST /connect/token`.',
						},
					},
				},
			},
		})
	)
)

export default app
