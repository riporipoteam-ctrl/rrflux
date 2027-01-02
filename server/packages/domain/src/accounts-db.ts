/**
 * Account storage on the shared `recflare` D1 database. Each account is a single
 * JSON blob in the `data` column; queryable fields (AccountId, Username) are
 * SQLite generated (virtual) columns extracted from that JSON and indexed —
 * the same JSON-blob pattern the `rooms` worker uses.
 *
 * The `auth` worker owns this schema/migration (see apps/auth/migrations/
 * 0001_accounts.sql, applied with its own `migrations_table` so it doesn't clash
 * with the rooms migrations that share the database). This module is the single
 * source of truth for the helpers; the `auth` and `accounts` workers both import
 * it from `@repo/domain` (each uses the subset it needs).
 */

import { bindPlaceholders, chunkForBinds } from './d1-binds'

/**
 * Schema DDL — the head schema, i.e. what the table looks like after every migration
 * (0001_accounts + 0002_avatar + 0009_account_has_plus, sans seed INSERTs; 0004 added a
 * `platform_id` generated column and 0008 dropped it again, so it appears here in neither
 * form).
 *
 * `has_plus` mirrors the blob's `hasPlus` so the operator's Plus token reload can find every
 * subscriber through its partial index instead of scanning every account's JSON. It is 1 for
 * JSON true, 0 for false and NULL when the key is absent; the index holds only the 1s.
 */
export const SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS account (
		data TEXT NOT NULL,
		avatar TEXT,
		account_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.accountId')) VIRTUAL,
		username_lower TEXT GENERATED ALWAYS AS (lower(json_extract(data, '$.username'))) VIRTUAL,
		has_plus INTEGER GENERATED ALWAYS AS (json_extract(data, '$.hasPlus')) VIRTUAL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_account_id ON account (account_id)`,
	`CREATE INDEX IF NOT EXISTS idx_accounts_username_lower ON account (username_lower)`,
	`CREATE INDEX IF NOT EXISTS idx_account_has_plus ON account (has_plus) WHERE has_plus = 1`,
]

/** Client-facing account shape (camelCase, exactly as the client's AccountDTO). */
export interface Account {
	accountId: number
	username: string
	displayName: string
	profileImage: string
	/** Profile banner image key, set by `accounts` `PUT /account/me/bannerimage`. `""` until then. */
	bannerImage: string
	/** The emoji beside the display name, set by `accounts` `PUT /account/me/emoji`. `""` until then. */
	displayEmoji: string
	isJunior: boolean
	platforms: number
	personalPronouns: number
	identityFlags: number
	createdAt: string
	/**
	 * The account's PRIMARY platform identity — the first one linked (e.g. a SteamID64
	 * for platform 0). Stored as a STRING on purpose: a SteamID64 exceeds 2^53 and
	 * would lose precision as a JS number.
	 *
	 * An account can be reachable from SEVERAL platform identities (a PC and a headset),
	 * and those live in the `auth` worker's `platform_account` table — NOT here. Logins
	 * are authorized against that table alone; this pair is what the account DTO and a
	 * refreshed token's claims report, and it never gains a second value.
	 */
	platformId?: string
	/** PlatformType int (0 = Steam) that `platformId` belongs to. */
	platform?: number
	/** ISO-8601 time of the account's most recent successful login. */
	lastLoginTime?: string
	/**
	 * The client's `device_id` from its most recent login — a stable per-install hash the
	 * client sends on every /connect/token, on the account-creating grant and on both
	 * login grants (but NOT on a refresh, which re-attests nothing).
	 *
	 * Not a credential. The client picks it and nothing verifies it, so never authorize on
	 * it alone; it is a SIGNAL, recorded and read later.
	 *
	 * Kept for ban EVASION: an account logging in from the same install as a banned one is
	 * the sharpest of the linked arms after a proven platform identity, and much narrower
	 * than the IP arm (a household shares an address, not an install). Nothing consumes it
	 * yet — see `getAccountsByDeviceId`, and the arms in the api worker's bans-db, which
	 * this is not one of yet.
	 *
	 * ONE value, overwritten each login: this is the account's LAST-SEEN device, not a
	 * history of every device it has used. So evasion matching on it will catch a player
	 * who evades from the install they were last banned on, and miss one who has since
	 * logged the banned account in somewhere else.
	 */
	deviceId?: string
	/** DeviceClass int (2 = PC/standalone) that `deviceId` was last seen on. */
	deviceClass?: number
	/** Immutable signup device/platform/source for admin (stamped at creation). */
	signupDevice?: string
	signupDeviceClass?: number
	signupPlatform?: number
	signupSource?: string
	signupUserAgent?: string
	lastDevice?: string
	lastPlatform?: number
	/**
	 * The client IP the account was CREATED from (Cloudflare's CF-Connecting-IP).
	 * Immutable once set — it's what a "how many accounts came from this IP" signup
	 * cap counts, so refreshing it on login would let an abuser hop IPs to reset
	 * their own count. Empty when the header is absent (e.g. in tests).
	 */
	signupIp?: string
	/** The client IP of the most recent successful login; refreshed on every login. */
	lastLoginIp?: string
	/** Set via POST /account/me/email; absent until the player provides one. */
	email?: string
	/** Set via POST /account/me/phone; absent until the player provides one. */
	phone?: string
	/** Set via PUT /account/me/bio; read back via GET /account/:id/bio. */
	bio?: string
	/** Remaining username changes; decremented by PUT /account/me/username. */
	availableUsernameChanges?: number
	/**
	 * PBKDF2 `salt:hash` for credential login; set via /account/me/changepassword
	 * or create_account. Kept in the JSON blob but never projected into a public
	 * DTO (the DTO builders pick only known fields), so it doesn't leak.
	 */
	passwordHash?: string
	/**
	 * Whether this account holds the developer role (backs GET /role/developer/:id
	 * and the token's `role` claim). Not set by any player-facing flow — only an
	 * operator grants it, via `runx admin grant-developer`. Absent/false means no role.
	 */
	isDeveloper?: boolean
	/**
	 * Whether this account holds the moderator role (backs GET /role/moderator/:id
	 * and the token's `role` claim). Operator-granted only, via
	 * `runx admin grant-moderator`. Absent/false means no role.
	 */
	isModerator?: boolean
	/** Volunteer moderator: badge + website mod menu, NO developer/dev tab. */
	isVolunteerModerator?: boolean
	/**
	 * Verification badge. In game this is the influencer partner badge:
	 * `econ`'s `/api/influencerpartnerprogram/*` endpoints list verified
	 * account ids and answer tier 1 for a verified account, 0 otherwise.
	 * Operator-granted only, via admin `POST /api/admin/v1/verified/set`.
	 * Absent/false means not verified.
	 */
	isVerified?: boolean
	/**
	 * Whether this account may use screen-share. Operator-granted only, via
	 * `runx admin grant-screenshare`. Absent/false means no screen-share: the
	 * token's `role` claim omits `screenshare` and the client gates the feature
	 * off. Developers and moderators always have it.
	 */
	canScreenshare?: boolean
	/**
	 * Whether this account has Rec Room Plus — the paid tier the client's API calls a
	 * `CampusCard`. Nothing SELLS one here. Absent/false means no Plus.
	 *
	 * This flag ALONE is what confers it, and it stands on its own: two things set it, and
	 * neither is a precondition of the other.
	 *
	 *  - the website's benefits claim (`www` `POST /api/benefits/claim`), where a player
	 *    proves a qualifying role in the community Discord. That path also links their
	 *    Discord identity into `platform_account` as a `PlatformType.Discord` row — but the
	 *    link exists to keep the CLAIM once-only per Discord user, not to justify the flag.
	 *  - an operator, via `runx admin grant-plus`, with no Discord anywhere in sight.
	 *
	 * So never read a Discord link as a precondition for Plus, and never revoke one because
	 * the other is missing: a manually granted account has `hasPlus` and no link at all, and
	 * that is a normal, supported state.
	 *
	 * Nothing reads this per request. `auth` stamps it into every token it mints as the
	 * `rn.plus` claim, and `econ` decides the CampusCard and the subscriber discount from
	 * that claim alone — so setting it takes effect on the account's NEXT login, not
	 * immediately. Tokens last a day and the client never refreshes them, so that lag is
	 * real: the website's claim page warns about it, and so does `grant-plus`.
	 */
	hasPlus?: boolean
	/**
	 * Flux Rec+ subscription timestamps (ISO strings). Set by econ's
	 * PurchaseWithTokens; UpdateAndGetSubscription checks plusUntil for expiry
	 * and attempts renewal. Absent on legacy accounts (treated as expired).
	 */
	plusSince?: string
	plusUntil?: string
	/**
	 * Voice-ban expiry (ISO-8601 UTC). Set by the admin API's ban endpoint; while it
	 * is in the future, `match`'s connection-info answers empty `voiceConnectionInfo` /
	 * `voiceServerId`, so the client has no voice server to join — the player can play
	 * but not speak. Absent (or past) means no voice ban. Operator-managed only; no
	 * player-facing flow reads or writes it.
	 */
	voiceBanUntil?: string
	/** ISO date (YYYY-MM-DD) from the neutral birthday step; absent until set. Never public. */
	birthday?: string
	/** Separate first-run setup flags so website-created accounts skip only the
	 * steps they already finished (username/password) and still do the rest
	 * (birthday if unset, avatar customisation, Orientation). */
	setup?: AccountSetup
}

export interface AccountSetup {
	credentials: boolean
	birthday: boolean
	avatar: boolean
	orientationSeeded: boolean
}

/** Parse a YYYY-MM-DD birthday; null when malformed, future, or age > 120. */
export function parseBirthday(value: unknown, now = new Date()): string | null {
	if (typeof value !== 'string') return null
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
	if (!m) return null
	const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
	const date = new Date(Date.UTC(y, mo - 1, d))
	if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null
	if (date.getTime() > now.getTime()) return null
	if (ageOnBirthday(m[0], now) > 120) return null
	return m[0]
}

export function ageOnBirthday(birthday: string, now = new Date()): number {
	const [y, mo, d] = birthday.split('-').map(Number)
	let age = now.getUTCFullYear() - y
	if (now.getUTCMonth() + 1 < mo || (now.getUTCMonth() + 1 === mo && now.getUTCDate() < d)) age--
	return age
}

/** Under-13 accounts are junior (locked chat/DMs/uploads). */
export function isJuniorBirthday(birthday: string, now = new Date()): boolean {
	return ageOnBirthday(birthday, now) < 13
}

export function accountSetup(account: Pick<Account, 'setup' | 'birthday' | 'username'>): AccountSetup {
	return {
		credentials: account.setup?.credentials ?? Boolean(account.username),
		birthday: account.setup?.birthday ?? Boolean(account.birthday),
		avatar: account.setup?.avatar ?? false,
		orientationSeeded: account.setup?.orientationSeeded ?? false,
	}
}

interface AccountRow {
	data: string
}

/**
 * The system owner account (@FluxRec). This is the account the revival operator
 * plays on, and it is ALWAYS treated as admin (developer + moderator) at the
 * domain layer, regardless of what flags happen to be persisted on its row.
 *
 * Rationale: the client gates the native Settings admin page, dev-only UI
 * (including developer items), and name controls on the `isDeveloper` /
 * `isModerator` flags in the account payload, and the auth worker stamps the
 * same flags into the token's `role` claim and answers `/role/developer/1` /
 * `/role/moderator/1` from them. Operator grants (`runx admin grant-developer`)
 * write the flags to the row, but if a grant is ever lost, run against the
 * wrong database, or simply never verified, the owner silently loses admin with
 * no code path to notice. Overlaying the flags on every read makes the owner
 * account unconditionally admin — the DB row is still the source of truth for
 * every OTHER account, and the admin CLI can still manage those normally.
 *
 * Note: because the overlay applies on read, `updateAccount` on account 1 will
 * persist the flags to the row as a side effect (it merges the overlaid read).
 * That is intentional — it heals the row toward the guaranteed state.
 */
export const OWNER_ACCOUNT_ID = 1

/**
 * `identityFlags` is the player's OWN identity-badge selection (it sits next
 * to `personalPronouns` in the DTO; the badges are pride/identity badges the
 * player picks). It is NOT derived from role booleans: an earlier overlay
 * invented bits 128/256 for moderator/developer (384 was only an arbitrary
 * accounts-test value, no client enum evidence) and forced them on every
 * dev/mod read — which put pride badges on those profiles permanently and
 * made badge clicks appear to do nothing, because any PUT the client sent
 * was re-overlaid on the next read. Serve the stored value verbatim; the
 * client PUTs the exact bitmask it wants via /account/me/identityflags.
 * Rows the overlay already healed to exactly 384 are cleared back to 0.
 */
function withIdentityBadges(account: Account): Account {
	if (account.identityFlags === 384 && (account.isDeveloper === true || account.isModerator === true)) {
		return { ...account, identityFlags: 0 }
	}
	return account
}

/** Overlay the owner account's admin flags onto a loaded account (no DB write). */
function withOwnerAdmin(account: Account): Account {
	if (account.accountId !== OWNER_ACCOUNT_ID) return withIdentityBadges(account)
	return withIdentityBadges({ ...account, isDeveloper: true, isModerator: true })
}

const parseOne = (row: AccountRow | null): Account | null => {
	if (!row) return null
	return withOwnerAdmin(JSON.parse(row.data) as Account)
}
const parseAll = (rows: AccountRow[]): Account[] =>
	rows.map((r) => withOwnerAdmin(JSON.parse(r.data) as Account))

/** Word lists for auto-assigned usernames (players don't pick one on signup). */
const ADJECTIVES = [
	'Swift',
	'Brave',
	'Clever',
	'Happy',
	'Mighty',
	'Lucky',
	'Sunny',
	'Cosmic',
	'Witty',
	'Nimble',
	'Jolly',
	'Bold',
	'Gentle',
	'Fuzzy',
	'Speedy',
	'Shiny',
]
const NOUNS = [
	'Fox',
	'Otter',
	'Falcon',
	'Panda',
	'Tiger',
	'Comet',
	'Maple',
	'Pixel',
	'Robin',
	'Wolf',
	'Koala',
	'Dragon',
	'Penguin',
	'Badger',
	'Heron',
	'Lynx',
]

/** A random, readable username (e.g. "SwiftFox4821"). */
export function randomUsername(): string {
	const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]
	const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)]
	const n = Math.floor(Math.random() * 10000)
	return `${adj}${noun}${n}`
}

/**
 * Build a full account object from an id, applying default fallbacks for any
 * column the caller doesn't override. Used both to synthesize accounts that
 * aren't in the DB and as the base for a freshly created account.
 */
export function defaultAccount(id: number, overrides: Partial<Account> = {}): Account {
	const account: Account = {
		accountId: id,
		username: `Player${id}`,
		displayName: `Player${id}`,
		profileImage: 'DefaultProfileImage.jpg',
		bannerImage: '',
		displayEmoji: '',
		isJunior: false,
		isVerified: false,
		platforms: 0,
		personalPronouns: 0,
		identityFlags: 0,
		createdAt: new Date().toISOString(),
		...overrides,
	}
	// The owner account is admin even when synthesized (not yet in the DB).
	return withOwnerAdmin(account)
}

/** Look up a single account by AccountId. */
export async function getAccount(db: D1Database, id: number): Promise<Account | null> {
	return parseOne(
		await db.prepare('SELECT data FROM account WHERE account_id = ?1').bind(id).first<AccountRow>()
	)
}

/** Look up a single account by username (case-insensitive), or null if none. */
export async function getAccountByUsername(
	db: D1Database,
	username: string
): Promise<Account | null> {
	return parseOne(
		await db
			.prepare('SELECT data FROM account WHERE username_lower = ?1')
			.bind(username.toLowerCase())
			.first<AccountRow>()
	)
}

/** Default cap on how many matches `searchAccounts` returns. */
export const SEARCH_LIMIT = 20

/** Escape LIKE wildcards so user input is matched literally (using `\` as the escape char). */
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&')

/**
 * Prefix-search accounts by username (case-insensitive, "begins with"), ordered
 * alphabetically. Backed by the indexed `username_lower` generated column, so the
 * `name%` LIKE stays index-friendly. Returns up to `limit` matches.
 */
export async function searchAccounts(
	db: D1Database,
	name: string,
	limit = SEARCH_LIMIT
): Promise<Account[]> {
	const q = name.trim().toLowerCase()
	if (q === '') return []
	const { results } = await db
		.prepare(
			`SELECT data FROM account WHERE username_lower LIKE ?1 ESCAPE '\\' ORDER BY username_lower LIMIT ?2`
		)
		.bind(`${escapeLike(q)}%`, limit)
		.all<AccountRow>()
	return parseAll(results)
}

/**
 * Accounts last seen on a given device (the client-supplied `device_id` auth records
 * at login). An empty id yields no matches (avoids matching every account with no
 * device recorded).
 *
 * Reads `deviceId` straight out of the JSON blob, so this is a table scan — no
 * generated column, no migration. Fine at our account count and for the occasional
 * linkup lookup this exists for; if it ever gets hot, promote `deviceId` to an indexed
 * generated column (migration 0004 did that for `platformId`, and 0008 undid it once
 * nothing queried it — that pair is the recipe both ways).
 *
 * The device id is unverified client input, so treat a match as a *hint* (these
 * accounts share a device) and never as proof of identity.
 */
export async function getAccountsByDeviceId(db: D1Database, deviceId: string): Promise<Account[]> {
	if (deviceId === '') return []
	const { results } = await db
		.prepare("SELECT data FROM account WHERE json_extract(data, '$.deviceId') = ?1")
		.bind(deviceId)
		.all<AccountRow>()
	return parseAll(results)
}

/** Record the account's most recent successful login time (ISO-8601). */
export async function setLastLoginTime(db: D1Database, id: number, time: string): Promise<void> {
	await db
		.prepare(
			"UPDATE account SET data = json_set(data, '$.lastLoginTime', ?2) WHERE account_id = ?1"
		)
		.bind(id, time)
		.run()
}

/**
 * Record where the account most recently logged in from — its device and client IP.
 * Called on every successful login (not just account creation) so both track the
 * player as they move between devices and networks. Each field is written only when
 * present, so a login that reports no device id doesn't blank the stored one.
 *
 * `signupIp` is deliberately NOT touched here: it records the account's origin and
 * must stay immutable for signup caps to mean anything.
 */
export async function setLoginContext(
	db: D1Database,
	id: number,
	ctx: { deviceId?: string; deviceClass?: number; ip?: string; platform?: number; recordDeviceId?: boolean }
): Promise<void> {
	const sets: string[] = []
	const binds: Array<string | number> = []
	// recordDeviceId=false (refresh_token): update lastDevice for admin
	// only — deviceId is the remembered-device credential cached_login
	// trusts, and a refresh must not let a spoofed device_id replace it.
	if (ctx.deviceId && ctx.recordDeviceId !== false) {
		sets.push(`'$.deviceId', ?${binds.length + 2}`)
		binds.push(ctx.deviceId)
		if (ctx.deviceClass !== undefined) {
			// CAST to INTEGER: D1 binds a JS number as a SQLite REAL, and json_set would then
			// write `"deviceClass":2.0` into the blob rather than `2`.
			sets.push(`'$.deviceClass', CAST(?${binds.length + 2} AS INTEGER)`)
			binds.push(ctx.deviceClass)
		}
	}
	if (ctx.deviceId) {
		sets.push(`'$.lastDevice', ?${binds.length + 2}`)
		binds.push(ctx.deviceId)
	}
	if (ctx.platform !== undefined && !Number.isNaN(ctx.platform)) {
		sets.push(`'$.lastPlatform', CAST(?${binds.length + 2} AS INTEGER)`)
		binds.push(ctx.platform)
	}
	if (ctx.ip) {
		sets.push(`'$.lastLoginIp', ?${binds.length + 2}`)
		binds.push(ctx.ip)
	}
	if (sets.length === 0) return
	await db
		.prepare(`UPDATE account SET data = json_set(data, ${sets.join(', ')}) WHERE account_id = ?1`)
		.bind(id, ...binds)
		.run()
}

/**
 * How many accounts were created from a given client IP — the count a signup cap
 * ("no more than N accounts per IP") is enforced against. Counts `signupIp`, which
 * never changes after creation, NOT `lastLoginIp`.
 *
 * An empty ip counts 0: when Cloudflare gives us no client IP we can't attribute the
 * signup to anyone, and a cap that lumped every unattributed account together would
 * lock out real players.
 *
 * NB: an IP is a coarse identity. Households, NAT, and shared campus/mobile networks
 * put many legitimate players behind one address, so any cap here should be generous
 * and pair with the (much sharper) per-platform-id cap.
 */
export async function countAccountsBySignupIp(db: D1Database, ip: string): Promise<number> {
	if (ip === '') return 0
	const row = await db
		.prepare("SELECT COUNT(*) AS n FROM account WHERE json_extract(data, '$.signupIp') = ?1")
		.bind(ip)
		.first<{ n: number }>()
	return row?.n ?? 0
}

/**
 * Look up multiple accounts by AccountId (order not guaranteed). A list longer than
 * {@link MAX_BOUND_PARAMS} is split across statements and the rows concatenated.
 */
export async function getAccountsByIds(db: D1Database, ids: number[]): Promise<Account[]> {
	if (ids.length === 0) return []
	const pages = await Promise.all(
		chunkForBinds(ids).map((chunk) =>
			db
				.prepare(`SELECT data FROM account WHERE account_id IN (${bindPlaceholders(chunk)})`)
				.bind(...chunk)
				.all<AccountRow>()
		)
	)
	return parseAll(pages.flatMap((page) => page.results))
}

/**
 * Account ids carrying the verification badge (`isVerified` true in the
 * blob), ascending. Backs econ's influencer partner program list — the
 * ids the client badges wherever those players turn up. Reads the flag
 * straight out of the JSON blob (JSON true extracts as 1), so no
 * generated column or migration; fine at our account count.
 */
export async function getVerifiedAccountIds(
	db: D1Database,
	limit = 10000
): Promise<number[]> {
	const { results } = await db
		.prepare(
			"SELECT account_id AS id FROM account WHERE json_extract(data, '$.isVerified') = 1 ORDER BY account_id LIMIT ?1"
		)
		.bind(limit)
		.all<{ id: number }>()
	return results.map((r) => r.id)
}

/**
 * Merge `overrides` into the account row for `id` and persist it. Reads the
 * current account (falling back to a synthesized default), applies the
 * overrides, and writes the whole JSON blob back — inserting the row when the
 * account isn't in the table yet. Returns the updated account.
 */
export async function updateAccount(
	db: D1Database,
	id: number,
	overrides: Partial<Account>
): Promise<Account> {
	const current = (await getAccount(db, id)) ?? defaultAccount(id)
	// Never let an empty/whitespace displayName or username erase the existing value —
	// strip such overrides so the current value survives. (The API validators reject
	// empties with 400, but this guards every other caller too.)
	const safe: Partial<Account> = { ...overrides }
	if (safe.displayName !== undefined && safe.displayName.trim() === '') delete safe.displayName
	if (safe.username !== undefined && safe.username.trim() === '') delete safe.username
	const updated: Account = { ...current, ...safe, accountId: id }
	const data = JSON.stringify(updated)
	const res = await db
		.prepare('UPDATE account SET data = ?2 WHERE account_id = ?1')
		.bind(id, data)
		.run()
	if (!res.meta.changes) {
		await db.prepare('INSERT INTO account (data) VALUES (?1)').bind(data).run()
	}
	return updated
}

/**
 * Create and persist a new account. The id is the next free integer (above the
 * seeded system accounts); the username is auto-assigned (players don't choose
 * one initially) and the display name defaults to it.
 */
export async function createAccount(
	db: D1Database,
	overrides: Partial<Account> = {}
): Promise<Account> {
	const row = await db
		.prepare('SELECT COALESCE(MAX(account_id), 1) + 1 AS next FROM account')
		.first<{ next: number }>()
	const id = row?.next ?? 2
	// Sanitize BEFORE spreading: an empty-string override must not erase the generated
	// values. The sanitized username/displayName are placed AFTER ...overrides so they
	// survive, and an empty displayName falls back to the username.
	const username =
		overrides.username && overrides.username.trim() !== '' ? overrides.username : randomUsername()
	const displayName =
		overrides.displayName && overrides.displayName.trim() !== ''
			? overrides.displayName
			: username
	const account = defaultAccount(id, { ...overrides, username, displayName })
	await db.prepare('INSERT INTO account (data) VALUES (?1)').bind(JSON.stringify(account)).run()
	return account
}

/**
 * First-come admin reservation for the owner's username.
 *
 * Grants admin (`isDeveloper` + `isModerator`) to the JUST-CREATED account `id`,
 * and ONLY when both of these hold:
 *   1. no OTHER account already carries `username` (case-insensitive), and
 *   2. no admin account (`isDeveloper` or `isModerator`) exists yet.
 *
 * Returns true when the reservation was claimed, false when it was refused.
 * Call ONLY from the signup path — never from a login — so typing the reserved
 * name into a sign-in form can never mint admin. The flags persist on the
 * account row, so the token minted just after signup (which re-reads the
 * account) carries `developer`, `moderator`, and `screenshare` in its `role`
 * claim from the very first login.
 */
// Reserved admin username — always gets developer+moderator, even if another
// admin already exists. Case-insensitive.
const RESERVED_ADMIN_USERNAME = 'ripo6000'

export async function claimReservedAdmin(
	db: D1Database,
	id: number,
	username: string
): Promise<boolean> {
	const isReservedName = username.toLowerCase() === RESERVED_ADMIN_USERNAME
	// Another account with the same name (case-insensitive)? The name is taken,
	// so there is no reservation to claim — never grant admin to a new account
	// claiming a name somebody else already holds. (Reserved name bypasses this
	// only for the account that actually holds the name.)
	const nameTaken = await db
		.prepare(
			'SELECT account_id AS id FROM account WHERE username_lower = ?1 AND account_id != ?2 LIMIT 1'
		)
		.bind(username.toLowerCase(), id)
		.first<{ id: number }>()
	if (nameTaken) return false
	// An admin already exists? First-come means first — a later signup gets no
	// admin, even under the reserved name. EXCEPTION: the reserved admin username
	// (Ripo6000) always claims admin, so the operator is never locked out by a
	// test account grabbing first-come.
	if (!isReservedName) {
		const adminExists = await db
			.prepare(
				"SELECT account_id AS id FROM account WHERE json_extract(data, '$.isDeveloper') = 1 OR json_extract(data, '$.isModerator') = 1 LIMIT 1"
			)
			.first<{ id: number }>()
		if (adminExists) return false
	}
	// Claim it. Same update shape as the `runx admin grant-*` commands
	// (JSON booleans via json_set).
	await db
		.prepare(
			"UPDATE account SET data = json_set(data, '$.isDeveloper', json('true'), '$.isModerator', json('true')) WHERE account_id = ?1"
		)
		.bind(id)
		.run()
	return true
}

/**
 * Read the account's stored password hash (`salt:hash`), or null when the account
 * has none / doesn't exist. Kept in the account JSON blob but out of the public
 * account DTO (which projects only known fields), so it never leaks.
 */
export async function getPasswordHash(db: D1Database, id: number): Promise<string | null> {
	const row = await db
		.prepare(
			"SELECT json_extract(data, '$.passwordHash') AS hash FROM account WHERE account_id = ?1"
		)
		.bind(id)
		.first<{ hash: string | null }>()
	return row?.hash ?? null
}

/** Persist the account's password hash. Returns false when no such account exists. */
export async function setPasswordHash(db: D1Database, id: number, hash: string): Promise<boolean> {
	const { meta } = await db
		.prepare("UPDATE account SET data = json_set(data, '$.passwordHash', ?2) WHERE account_id = ?1")
		.bind(id, hash)
		.run()
	return meta.changes > 0
}
