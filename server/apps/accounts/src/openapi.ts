import { resolver } from 'hono-openapi'
import { z } from 'zod'

import {
	isValidBio,
	isValidEmail,
	MAX_DISPLAY_NAME_LENGTH,
	MAX_USERNAME_LENGTH,
	nameRejection,
} from '@repo/domain'

// The profanity filter behind `api`'s `POST /api/sanitize/v1/isPure`, imported rather
// than copied so a name is held to the very same word list every other player-typed
// string is.
import { nameContainsSwears } from '../../api/src/sanitize'

import type { OpenAPIV3_1 } from 'openapi-types'

/**
 * OpenAPI schemas for the accounts worker.
 *
 * Most of these are DESCRIPTIVE ONLY: they are passed to `describeRoute` to generate the
 * spec, and the handler stays lenient. That is deliberate — the Rec Room client is the
 * real consumer, form fields are read as `typeof value === 'string' ? value : ''`, and
 * missing or malformed input falls through to a graceful path (or a synthesized default
 * account) rather than a hard error. A schema that rejected what the client actually
 * sends would break the game, not protect it.
 *
 * The EXCEPTION is the profile mutations a player types into a box — displayName,
 * username, email, phone, bio. Those carry real rules (see `@repo/domain`), and each is
 * wired into `hono-openapi`'s `validator()` per route, with tests, exactly as the older
 * version of this note prescribed. Wiring one up means the schema both validates the
 * request and generates the spec, so a limit can't be changed in one and not the other —
 * which is precisely how the documented email limit came to disagree with the real one.
 *
 * A validated route drops `requestBody: form(...)` from its `describeRoute`: the
 * validator registers the body itself, and declaring it twice would emit it twice.
 */

/** Emit a zod schema as an `application/json` response body. */
export function json(schema: z.ZodType, description: string) {
	return { description, content: { 'application/json': { schema: resolver(schema) } } }
}

/** Loose JSON object schema for endpoints whose payload is assembled from stored records. */
export const JsonObject = z.record(z.string(), z.unknown())

/**
 * Emit a zod schema as a form request body. `describeRoute`'s `requestBody` takes a
 * plain OpenAPI schema (not a `resolver()`), so convert here. zod's `$schema` key and
 * `additionalProperties: false` are dropped — these handlers read the fields they know
 * and ignore the rest, so claiming a closed object would misreport them as stricter
 * than they are. The client posts both urlencoded and multipart, hence the wildcard.
 */
export function form(schema: z.ZodType, description: string): OpenAPIV3_1.RequestBodyObject {
	const { $schema: _$schema, additionalProperties: _extra, ...jsonSchema } = z.toJSONSchema(schema)
	return {
		description,
		content: {
			// zod's JSONSchema type is far wider than OpenAPI's SchemaObject; cast at the
			// boundary (the emitted value is valid OpenAPI 3.1).
			'application/x-www-form-urlencoded': { schema: jsonSchema as OpenAPIV3_1.SchemaObject },
			'multipart/form-data': { schema: jsonSchema as OpenAPIV3_1.SchemaObject },
		},
	}
}

/**
 * Emit a zod schema as a JSON request body. Same leniency rationale as `form()`:
 * handlers read the fields they know and ignore the rest, so the spec must not
 * claim a closed object.
 */
export function jsonBody(schema: z.ZodType, description: string): OpenAPIV3_1.RequestBodyObject {
	const { $schema: _$schema, additionalProperties: _extra, ...jsonSchema } = z.toJSONSchema(schema)
	return {
		description,
		content: {
			'application/json': { schema: jsonSchema as OpenAPIV3_1.SchemaObject },
		},
	}
}

/**
 * The public account DTO (`toAccountDto`) — the camelCase shape returned for any
 * account, with private fields (email, birthday) excluded. Fields the client parses
 * as enums are numbers here.
 */
export const AccountDto = z.object({
	accountId: z.int(),
	username: z.string(),
	displayName: z.string(),
	profileImage: z.string().describe('Avatar object key'),
	bannerImage: z.string().describe('Profile banner key — always "" (nothing sets it yet)'),
	displayEmoji: z
		.string()
		.describe('Emoji beside the display name, set by PUT /account/me/emoji; "" when unset'),
	isJunior: z.boolean(),
	isDeveloper: z
		.boolean()
		.describe('Developer role — the client gates the Settings admin page and dev-only UI on this'),
	isModerator: z.boolean().describe('Moderator role — the client gates moderation UI on this'),
	isVerified: z
		.boolean()
		.describe('Verification badge — in game, the influencer partner badge (econ tier 1)'),
	platforms: z.int().describe('PlatformType bitmask of linked platforms'),
	personalPronouns: z.int().describe('Pronoun flags bitmask'),
	identityFlags: z.int().describe('Identity flags bitmask'),
	createdAt: z.iso.datetime(),
})

/**
 * The private self DTO (`toSelfAccountDto`, the `/account/me` shape) — the public DTO
 * plus owner-only fields. `juniorState`/`parentAccountId` are omitted entirely when
 * unset (emitting `null` makes the client's enum parser throw).
 */
export const SelfAccountDto = AccountDto.extend({
	email: z
		.string()
		.describe(
			'"" when unset — never null: the client reads it as a string, and the hub frame this ' +
				'DTO also rides drops null values outright'
		),
	birthday: z.iso.datetime().describe('A fixed placeholder — birthdays are not stored'),
	availableUsernameChanges: z.int().describe('Remaining username changes'),
})

/** Player bio, from `GET /account/:id/bio`. */
export const BioResponse = z.object({
	accountId: z.int(),
	bio: z.string().describe('"" when unset'),
})

/** A bare `{ success: true }` ack, returned by most profile mutations. */
export const SuccessResponse = z.object({ success: z.literal(true) })

/** The RecNet result envelope `{ success, value }` used by create + username change. */
export function envelope(value: z.ZodType) {
	return z.object({
		success: z.boolean(),
		value,
		error: z.string().optional().describe('Present (with success:false) on failure'),
	})
}

/**
 * The username-change envelope. Always HTTP 200 even on failure: `success:false` with
 * a message in `error` and `value` an empty string; on success `value` is the updated
 * public account.
 */
export const UsernameResult = envelope(z.union([AccountDto, z.literal('')])).describe(
	'value is the updated account on success, "" on failure'
)

/** `POST /account/create` response. */
export const CreateAccountResult = envelope(AccountDto)

/** `GET /parentalcontrol/me` response. */
export const ParentalControl = z.object({ accountId: z.int(), disallowInAppPurchases: z.boolean() })

/**
 * `GET /accountprivacysettings/:id` response. A bare `{}` fails the client's
 * deserializer, so the id is echoed back and recent history reported visible; nothing
 * stores per-player privacy yet.
 */
export const PrivacySettings = z.object({ accountId: z.int(), isRecentHistoryVisible: z.boolean() })

/**
 * `GET /emojiConfig/whitelistedEmojis` response — a BARE array of emoji, no envelope
 * and no object around it (see `WHITELISTED_EMOJIS`).
 */
export const WhitelistedEmojis = z
	.string()
	.array()
	.describe('The emoji a player may set as their displayEmoji, in picker order')

/** Root health check. */
export const HealthResponse = z.object({ service: z.literal('accounts'), status: z.literal('ok') })

// ---- Request bodies --------------------------------------------------------

/**
 * `POST /account/create` form body. Platform/device/version values seed the new player's
 * presence in Orientation.
 */
export const CreateAccountRequest = z.object({
	platform: z.string().optional().describe('PlatformType integer string; defaults to 0'),
	platformId: z.string().optional().describe('Parsed for fidelity; currently unused'),
	deviceClass: z
		.string()
		.optional()
		.describe('Device class integer string; defaults to 0'),
	device_class: z
		.string()
		.optional()
		.describe('Snake-case alias accepted by the 2026 authentication flow'),
	ver: z
		.string()
		.optional()
		.describe('Client build recorded in the initial presence; defaults to the server build'),
})

/**
 * Single-string form bodies, one per profile mutation.
 *
 * These are ENFORCED, not just described: each is handed to hono-openapi's `validator`,
 * so the same schema both validates the request and generates the spec. Before this they
 * were documentation only, and the real rule lived in the handler — which meant every
 * limit had to be edited in two places and nothing caught them disagreeing.
 *
 * The rules themselves come from `@repo/domain` so `rooms` and `clubs` can't drift from
 * `accounts`; `superRefine` is used where the message matters, because `nameRejection`
 * writes the player-facing sentence and there's no reason to write it twice.
 */

/**
 * Zod check that defers to the shared name rule, message and all, and then refuses a name
 * with a swear in it — the same filter, and the same word list, as `api`'s
 * `POST /api/sanitize/v1/isPure`.
 *
 * Shape first, profanity second: a name that already broke the charset rule gets the one
 * sentence that explains it rather than two, and the swear check never sees the
 * punctuation the charset rule has already refused.
 */
const nameCheck = (label: string, max: number) =>
	z
		.string()
		.trim()
		.superRefine((value, ctx) => {
			const rejection = nameRejection(value, label, max)
			if (rejection !== null) {
				ctx.addIssue({ code: 'custom', message: rejection })
			} else if (nameContainsSwears(value)) {
				// Deliberately vague about WHICH word: naming it back to the player prints the
				// swear in the UI, and the player knows what they typed.
				ctx.addIssue({ code: 'custom', message: `Your ${label} can't contain that word.` })
			}
		})

export const DisplayNameRequest = z.object({
	displayName: nameCheck('display name', MAX_DISPLAY_NAME_LENGTH)
		.min(1)
		.describe(
			'Trimmed; letters and digits only, max 15, no profanity. Empty or invalid is rejected (400)'
		),
})

export const UsernameRequest = z.object({
	username: nameCheck('username', MAX_USERNAME_LENGTH)
		.min(1, 'You must enter a username.')
		.describe(
			'Trimmed; letters and digits only, max 50, no profanity. Must be unique and changes must remain'
		),
})

/**
 * `POST /account/bulk` form body. `id` repeats once per requested account (the client
 * sends its whole friends list this way); each value may also be a comma-separated list.
 */
export const BulkIdsRequest = z.object({
	id: z
		.union([z.string(), z.string().array()])
		.describe('Repeatable; each value may be a comma-separated list of ids'),
})

export const EmailRequest = z.object({
	email: z
		.string()
		.trim()
		.refine(isValidEmail, 'That email address looks wrong.')
		.describe('A syntactically valid address (RFC 5321/5322, so at most 254); otherwise 400'),
})

export const PhoneRequest = z.object({
	// No shape rule on purpose: the client sends E.164 (`+15552223333`), which the name
	// rule above would reject outright by eating the leading `+`.
	phone: z.string().trim().min(1).describe('Trimmed; empty is rejected (400)'),
})

export const IdentityFlagsRequest = z.object({
	identityFlags: z.string().describe('Integer string bitmask; non-numeric is 400'),
})

export const PronounsRequest = z.object({
	pronounFlags: z.string().describe('Integer string bitmask; non-numeric is 400'),
})

export const BioRequest = z.object({
	// Not trimmed — a bio is free text, and leading whitespace is the player's business.
	bio: z.string().refine(isValidBio).describe('Free text, max 255; empty is allowed'),
})

/**
 * `PUT /account/me/emoji` form body. The value must be one of the emoji served by
 * `GET /emojiConfig/whitelistedEmojis`; an empty value clears the current pick. Checked
 * in the handler rather than here, because the check also CANONICALIZES the value
 * (see `resolveWhitelistedEmoji`) and a schema can only accept or reject it.
 */
export const EmojiRequest = z.object({
	displayEmoji: z.string().describe('A whitelisted emoji, or "" to clear'),
})

export const ProfileImageRequest = z.object({
	imageName: z.string().describe('Avatar object key; empty is rejected (400)'),
})

/**
 * `PUT /account/me/bannerimage` form body. The key of an image the player already
 * uploaded — the client posts a `sharecamera/<date>/<uuid>.jpg` key, i.e. one of their own
 * photos — so this only names an image, it never carries one.
 */
export const BannerImageRequest = z.object({
	imageName: z.string().describe('Banner object key; empty is rejected (400)'),
})

/**
 * Flux Social account linking (apps/accounts/src/fluxsocial-db.ts, migration 0010).
 *
 * Two credential kinds: the game client's Bearer <redacted> (for in-game
 * code generation) and the website's opaque session token (minted by exchanging
 * a pairing code). The website is a browser origin calling these directly, like
 * the game's own site called rec.net's API — CORS is already open on this
 * worker and auth rides the `Authorization` header, never a cookie.
 */

/** `POST /fluxsocial/exchange` JSON body — the 6-digit code shown in-game. */
export const FluxSocialExchangeRequest = z.object({
	code: z
		.string()
		.regex(/^\d{6}$/)
		.describe('6-digit pairing code from Settings → Connect Flux account'),
})

/** `POST /account/me/fluxsocial/linkcode` response — the raw code, once. */
export const FluxSocialLinkCodeResponse = z.object({
	code: z.string().describe('6-digit pairing code; single-use, expires in `expiresIn` seconds'),
	expiresIn: z.int().describe('Seconds until the code expires (600)'),
})

/** `POST /fluxsocial/exchange` response — the website session, once. */
export const FluxSocialExchangeResponse = z.object({
	token: z
		.string()
		.describe('Opaque website session token — send as `Authorization: Bearer <token>`'),
	accountId: z.int(),
	username: z.string(),
	displayName: z.string(),
	profileImage: z.string().describe('Avatar object key'),
	linkedAt: z.string().describe('ISO-8601 time the link was created'),
})

/**
 * `POST /fluxsocial/link-credentials` JSON body — the player's Flux Rec
 * username + password, the same credentials they sign in to the game (and to
 * Flux Social) with. Verified against the game account's stored hash; the
 * password is never stored.
 */
export const FluxSocialLinkCredentialsRequest = z.object({
	username: z.string().describe('Flux Rec username (case-insensitive)'),
	password: z.string().describe('Flux Rec account password'),
})

/** Visibility toggles the Flux Social website honors. All default to true. */
export const FluxSocialPrivacySettings = z.object({
	showProfile: z.boolean().describe('Show the linked game profile on Flux Social'),
	showRooms: z.boolean().describe('Show the player’s rooms on Flux Social'),
	showPhotos: z.boolean().describe('Show the player’s game photos on Flux Social'),
	showInventions: z.boolean().describe('Show the player’s inventions on Flux Social'),
})

/** `GET /fluxsocial/me` response — who the website session belongs to. */
export const FluxSocialMeResponse = z.object({
	accountId: z.int(),
	username: z.string(),
	displayName: z.string(),
	profileImage: z.string().describe('Avatar object key'),
	isDeveloper: z.boolean().describe('Game account holds the developer role'),
	isModerator: z.boolean().describe('Game account holds the moderator role'),
	isVerified: z.boolean().describe('Game account holds the verification badge'),
	privacy: FluxSocialPrivacySettings,
})

/** Link status for either credential kind. */
export const FluxSocialStatusResponse = z.object({
	linked: z.boolean().describe('Whether the account has a live website session'),
	privacy: FluxSocialPrivacySettings,
})

/** `PATCH /fluxsocial/photos/:imageId` JSON body — the photo's visibility. */
export const FluxSocialPhotoVisibilityRequest = z.object({
	visibility: z
		.enum(['public', 'private'])
		.describe("public = on the Flux feed, private = owner-only (the default)"),
})

/** `PATCH /fluxsocial/photos/:imageId` response — the photo's new visibility. */
export const FluxSocialPhotoVisibilityResponse = z.object({
	imageId: z.int().describe('The photo id (image table `id`)'),
	visibility: z.enum(['public', 'private']),
})

/** One item the Flux-site shop sells for game tokens. */
export const FluxSocialShopItem = z.object({
	id: z
		.enum(['plus', 'roomBoost3', 'roomBoost10'])
		.describe('plus = Flux Rec+ (1 month), roomBoostN = a pack of N room boosts'),
	name: z.string().describe('Display name'),
	description: z.string().describe('What the buyer gets'),
	price: z.int().describe('Price in game tokens (RecCenterTokens)'),
	boosts: z.int().optional().describe('Room boosts granted (boost packs only)'),
})

/** `GET /fluxsocial/shop` response — the linked account's token balance, Plus state, and the catalog. */
export const FluxSocialShopResponse = z.object({
	tokens: z.int().describe('Game token balance (RecCenterTokens)'),
	hasPlus: z.boolean().describe('Whether Flux Rec+ is currently active'),
	plusUntil: z.string().nullable().describe('ISO-8601 Plus expiry, or null'),
	plusPrice: z.int().nullable().describe('Flux Rec+ price in tokens, or null when unconfigured'),
	items: z.array(FluxSocialShopItem).describe('What the shop sells, with token prices'),
})

/** `POST /fluxsocial/shop/purchase` JSON body — which item to buy. */
export const FluxSocialShopPurchaseRequest = z.object({
	item: z
		.enum(['plus', 'roomBoost3', 'roomBoost10'])
		.describe('The shop item id from GET /fluxsocial/shop'),
})

/** `POST /fluxsocial/shop/purchase` response — what was bought and the new balance. */
export const FluxSocialShopPurchaseResponse = z.object({
	item: z.enum(['plus', 'roomBoost3', 'roomBoost10']),
	tokens: z
		.int()
		.nullable()
		.describe(
			'Game token balance after the purchase — null when the balance re-read failed (the purchase itself still succeeded; re-fetch the shop state)'
		),
	hasPlus: z.boolean().describe('Whether Flux Rec+ is active after the purchase'),
	plusUntil: z.string().nullable().describe('ISO-8601 Plus expiry, or null'),
	boostsGranted: z.int().optional().describe('Room boosts granted (boost packs only)'),
})

/**
 * `POST /fluxsocial/shop/credit-tokens` response — a token pack bought on
 * Flux Social with Flux Coins, credited to the game account. The request
 * carries a Firebase ID token whose signed `fluxGrant` claims name the
 * account, amount and idempotency key (minted by the buyTokenPack function
 * after the coin debit); there is no request body.
 */
export const FluxSocialCreditTokensResponse = z.object({
	tokens: z.int().describe('Game token balance after the credit'),
	applied: z.boolean().describe('False when this grant was already applied (retry)'),
})

/**
 * `POST /fluxsocial/shop/buy-token-pack` — buy game tokens with Flux Coins.
 * Auth is the caller's Firebase ID token; the worker debits coins in
 * Firestore with that same token (rules see the owner) and credits the game
 * balance through econ. No Cloud Function: the Firebase project has no
 * billing, so functions cannot deploy.
 */
export const FluxSocialBuyTokenPackRequest = z.object({
	packId: z.enum(['tokens1000', 'tokens5000', 'tokens15000']).describe('The pack to buy'),
})

export const FluxSocialBuyTokenPackResponse = z.object({
	tokens: z.int().describe('Game token balance after the purchase'),
	coins: z.int().describe('Flux Coins balance after the debit'),
	packId: z.enum(['tokens1000', 'tokens5000', 'tokens15000']),
})
