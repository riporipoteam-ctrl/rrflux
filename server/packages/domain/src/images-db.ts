/**
 * Image-metadata storage on the shared `recflare` D1 database. Each image is a
 * single JSON blob in the `data` column; queryable fields (Id, ImageName,
 * PlayerId, RoomId) are SQLite generated (virtual) columns extracted from that
 * JSON — the same JSON-blob pattern the rooms/accounts tables use.
 *
 * The `img` worker owns the schema/migrations (migrations/0001_image.sql and
 * 0002_image_interaction.sql, applied with its own `migrations_table` so they don't
 * clash with the other workers' migrations on the shared database); the `api` worker
 * handles uploads, cheers and the photo feeds. Other workers (`clubs`, for a club's
 * gallery) only read: they store an image *name* but have to serve the client the
 * whole image record, since the client deserializes those into its `SavedImage`
 * type, not into strings.
 */

import { chunkForBinds } from './d1-binds'

/** Schema DDL (mirror of the `img` worker's migrations, sans any seed rows). */
export const IMAGE_SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS image (
		data TEXT NOT NULL,
		id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.Id')) VIRTUAL,
		image_name TEXT GENERATED ALWAYS AS (json_extract(data, '$.ImageName')) VIRTUAL,
		player_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.PlayerId')) VIRTUAL,
		room_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.RoomId')) VIRTUAL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_image_id ON image (id)`,
	`CREATE INDEX IF NOT EXISTS idx_image_image_name ON image (image_name)`,
	`CREATE INDEX IF NOT EXISTS idx_image_player_id ON image (player_id)`,
	`CREATE INDEX IF NOT EXISTS idx_image_room_id ON image (room_id)`,
	// A player's interaction with a saved image — one row per (player, image). Only
	// `cheered` for now; named generically so other per-user interactions (e.g.
	// favorited) can be added as columns. The `api` worker writes it (cheer endpoints)
	// and keeps the image's denormalized `CheerCount` in sync from it.
	`CREATE TABLE IF NOT EXISTS image_interaction (
		player_id INTEGER NOT NULL,
		saved_image_id INTEGER NOT NULL,
		cheered INTEGER NOT NULL DEFAULT 0,
		created_at TEXT,
		PRIMARY KEY (player_id, saved_image_id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_image_interaction_image ON image_interaction (saved_image_id)`,
]

/**
 * Saved-image categories from the reference's `SavedImageType` enum — the value of a
 * stored image's `Type` (and the client's `imgMeta.savedImageType` on upload). Lives
 * here in the image data layer so both the upload route and the slideshow query share
 * one definition.
 */
export const SavedImageType = {
	None: 0,
	ShareCamera: 1,
	OutfitThumbnail: 2,
	RoomThumbnail: 3,
	ProfileThumbnail: 4,
	InventionThumbnail: 5,
} as const

/** A stored image record (the client-facing SavedImage shape). */
export interface SavedImage {
	Id: number
	/** A {@link SavedImageType} value. */
	Type: number
	Accessibility: number
	AccessibilityLocked: boolean
	ImageName: string
	Description: string | null
	PlayerId: number
	TaggedPlayerIds: number[]
	RoomId: number | null
	PlayerEventId: number | null
	CreatedAt: string
	CheerCount: number
	CommentCount: number
}

interface ImageRow {
	data: string
}

/** Build the `?1,?2,…` placeholder list for an `IN (…)` clause. */
const placeholders = (n: number): string =>
	Array.from({ length: n }, (_, i) => `?${i + 1}`).join(',')

/**
 * Run one `… IN (…)` query per bind-safe chunk in parallel and concatenate.
 * D1 caps a statement at 100 bound parameters; several lists here (a
 * player's friends, a club gallery's names, a feed page's photographers)
 * pass 100 exactly when the server gets popular, and the unchunked shape
 * 500s the whole endpoint instead of degrading.
 */
async function selectInChunks<Row>(
	db: D1Database,
	values: Array<number | string>,
	sql: (placeholders: string) => string
): Promise<Row[]> {
	const pages = await Promise.all(
		chunkForBinds(values).map(async (chunk) => {
			const { results } = await db
				.prepare(sql(placeholders(chunk.length)))
				.bind(...chunk)
				.all<Row>()
			return results
		})
	)
	return pages.flat()
}

/** Fields supplied at upload time (from `imgMeta`); everything else defaults. */
export interface NewImage {
	imageName: string
	playerId: number
	type?: number
	accessibility?: number
	roomId?: number | null
	description?: string | null
	taggedPlayerIds?: number[]
	playerEventId?: number | null
}

/** Insert a new image record for an upload, returning the stored row. */
export async function createImage(db: D1Database, input: NewImage): Promise<SavedImage> {
	// Sequential id: one past the current max (the table starts empty).
	const row = await db
		.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM image')
		.first<{ next: number }>()
	const image: SavedImage = {
		Id: row?.next ?? 1,
		Type: input.type ?? 1,
		Accessibility: input.accessibility ?? 1,
		AccessibilityLocked: false,
		ImageName: input.imageName,
		Description: input.description ?? null,
		PlayerId: input.playerId,
		TaggedPlayerIds: input.taggedPlayerIds ?? [],
		RoomId: input.roomId ?? null,
		PlayerEventId: input.playerEventId ?? null,
		CreatedAt: new Date().toISOString(),
		CheerCount: 0,
		CommentCount: 0,
	}
	await db.prepare('INSERT INTO image (data) VALUES (?1)').bind(JSON.stringify(image)).run()
	return image
}

/**
 * Recompute an image's `CheerCount` from the `image_interaction` rows and write it
 * back into the blob (nothing reads a generated column for it, but the client-facing
 * blob must stay accurate). CAST to INTEGER: D1 binds a JS number as a SQLite REAL,
 * which json_set would otherwise store as `"CheerCount":3.0`. Returns the fresh count.
 */
async function syncImageCheerCount(db: D1Database, savedImageId: number): Promise<number> {
	const row = await db
		.prepare(
			'SELECT COUNT(*) AS n FROM image_interaction WHERE saved_image_id = ?1 AND cheered = 1'
		)
		.bind(savedImageId)
		.first<{ n: number }>()
	const count = row?.n ?? 0
	await db
		.prepare(
			"UPDATE image SET data = json_set(data, '$.CheerCount', CAST(?2 AS INTEGER)) WHERE id = ?1"
		)
		.bind(savedImageId, count)
		.run()
	return count
}

/**
 * Set (or clear) a player's cheer on a saved image — upserts the one row per
 * (player, image) — then resyncs the image's `CheerCount`. Idempotent: re-cheering
 * an already-cheered image is a no-op on the count.
 */
export async function setImageCheer(
	db: D1Database,
	playerId: number,
	savedImageId: number,
	cheer: boolean
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO image_interaction (player_id, saved_image_id, cheered, created_at)
			 VALUES (?1, ?2, ?3, ?4)
			 ON CONFLICT(player_id, saved_image_id) DO UPDATE SET cheered = ?3`
		)
		.bind(playerId, savedImageId, cheer ? 1 : 0, new Date().toISOString())
		.run()
	await syncImageCheerCount(db, savedImageId)
}

/** How many image ids one cheer lookup may bind: D1's 100-parameter cap, less the player id. */
const CHEER_ID_LIMIT = 99

/**
 * Which of the given saved-image ids the player has cheered — the set of cheered
 * ids (a subset of `ids`). Backs the bulk `cheered` lookup. Empty input → empty set.
 */
export async function getCheeredImageIds(
	db: D1Database,
	playerId: number,
	ids: number[]
): Promise<Set<number>> {
	const cheered = new Set<number>()
	// D1 caps a query at 100 bound parameters and the player id takes one of them, so a
	// photo grid asking about more images than that is split across queries rather than
	// failing the whole read. The client really does send a page of ~100 at a time.
	for (let i = 0; i < ids.length; i += CHEER_ID_LIMIT) {
		const page = ids.slice(i, i + CHEER_ID_LIMIT)
		const inList = page.map((_, n) => `?${n + 2}`).join(',')
		const { results } = await db
			.prepare(
				`SELECT saved_image_id AS id FROM image_interaction
			 WHERE player_id = ?1 AND cheered = 1 AND saved_image_id IN (${inList})`
			)
			.bind(playerId, ...page)
			.all<{ id: number }>()
		for (const row of results) cheered.add(row.id)
	}
	return cheered
}

/** Look up an image record by its ImageName (the R2 key / filename), or null. */
export async function getImageByName(db: D1Database, name: string): Promise<SavedImage | null> {
	const row = await db
		.prepare('SELECT data FROM image WHERE image_name = ?1')
		.bind(name)
		.first<ImageRow>()
	return row ? (JSON.parse(row.data) as SavedImage) : null
}

/**
 * Look up image records by name (the R2 key), returned keyed by ImageName. One query
 * for the whole set; names with no record are simply absent from the map.
 */
export async function getSavedImagesByNames(
	db: D1Database,
	names: string[]
): Promise<Map<string, SavedImage>> {
	if (names.length === 0) return new Map()
	const results = await selectInChunks<ImageRow>(
		db,
		names,
		(ph) => `SELECT data FROM image WHERE image_name IN (${ph})`
	)
	return new Map(
		results.map((r) => {
			const image = JSON.parse(r.data) as SavedImage
			return [image.ImageName, image]
		})
	)
}

/** How many image ids one bulk lookup may bind: D1 caps a query at 100 parameters. */
const IMAGE_ID_LIMIT = 100

/**
 * One image by its numeric id, regardless of `Accessibility` — for owner-only
 * operations (visibility changes). The caller enforces authorization; nothing here
 * filters by audience.
 */
export async function getImageById(db: D1Database, imageId: number): Promise<SavedImage | null> {
	const row = await db
		.prepare('SELECT data FROM image WHERE id = ?1')
		.bind(imageId)
		.first<ImageRow>()
	return row ? (JSON.parse(row.data) as SavedImage) : null
}

/**
 * Look up image records by id — the bulk lookup behind `GET /api/images/v5/bulk`.
 * Returned in REQUEST order, so the caller can line the answers up with what it asked
 * for; an id with no record, or one that isn't public, is simply absent rather than a
 * hole in the list.
 *
 * Public-only, like every other image read here ({@link getImagesByPlayer},
 * {@link getImagesByRoom}). Image ids are sequential, so serving whatever an id names
 * would make a private photo readable by anyone who counts.
 */
export async function getImagesByIds(db: D1Database, ids: number[]): Promise<SavedImage[]> {
	if (ids.length === 0) return []

	const found = new Map<number, SavedImage>()
	// D1 caps a query at 100 bound parameters, and the client asks about a whole photo
	// grid at once, so a large request is split rather than failing outright.
	for (let i = 0; i < ids.length; i += IMAGE_ID_LIMIT) {
		const page = ids.slice(i, i + IMAGE_ID_LIMIT)
		const { results } = await db
			.prepare(`SELECT data FROM image WHERE id IN (${placeholders(page.length)})`)
			.bind(...page)
			.all<ImageRow>()
		for (const row of results) {
			const image = JSON.parse(row.data) as SavedImage
			if (image.Accessibility === 1) found.set(image.Id, image)
		}
	}

	return ids.map((id) => found.get(id)).filter((image): image is SavedImage => image !== undefined)
}

/**
 * A minimal SavedImage for an image name with no metadata row — enough for the client
 * to render the picture. Uploads normally write a row first, so this only covers a
 * name that was set directly (or whose row was since deleted).
 */
export function placeholderSavedImage(imageName: string): SavedImage {
	return {
		Id: 0,
		Type: 1,
		Accessibility: 1,
		AccessibilityLocked: false,
		ImageName: imageName,
		Description: null,
		PlayerId: 0,
		TaggedPlayerIds: [],
		RoomId: null,
		PlayerEventId: null,
		CreatedAt: new Date(0).toISOString(),
		CheerCount: 0,
		CommentCount: 0,
	}
}

/**
 * Delete an image's metadata row plus any per-player interactions (cheers) recorded
 * against it, in one batch — the row keyed by ImageName (the R2 key), its interactions
 * by the image's `Id`. Authorization and removing the object from R2 are the caller's
 * responsibility (see the deletesaved route).
 */
export async function deleteImage(db: D1Database, image: SavedImage): Promise<void> {
	await db.batch([
		db.prepare('DELETE FROM image WHERE image_name = ?1').bind(image.ImageName),
		db.prepare('DELETE FROM image_interaction WHERE saved_image_id = ?1').bind(image.Id),
	])
}

/**
 * The public images taken in a room, for the room's photo feed. Only publicly
 * accessible images (Accessibility === 1) are returned. `filter` narrows by
 * `SavedImageType` (0 = all types); `sort` orders the feed — `1` puts the most
 * cheered first (ties broken by newest), anything else is newest-first. Paginated
 * via skip/take; returns a bare array of SavedImage. The room_id index does the
 * lookup and filtering/sorting/paging happens in SQL (see below).
 *
 * NOTE: the exact `sort`/`filter` enum values are best guesses — the client sends
 * `sort=1&filter=1`, and this treats them as most-cheered / ShareCamera.
 */
export async function getImagesByRoom(
	db: D1Database,
	roomId: number,
	sort: number,
	filter: number,
	skip: number,
	take: number
): Promise<SavedImage[]> {
	// Filter/sort/page in SQL, not memory: the old shape read EVERY photo row
	// in the room (JSON-parsed in the isolate) to serve one page — a popular
	// room's feed cost O(room photos) D1 rows per request. Now D1 returns at
	// most `take` rows. Ordering mirrors the old in-memory sort exactly.
	const { limit, offset } = clampPage(skip, take)
	const order =
		sort === 1
			? "json_extract(data, '$.CheerCount') DESC, json_extract(data, '$.CreatedAt') DESC, id DESC"
			: "json_extract(data, '$.CreatedAt') DESC, id DESC"
	const typeClause = filter > 0 ? " AND json_extract(data, '$.Type') = ?2" : ''
	const binds = filter > 0 ? [roomId, filter, limit, offset] : [roomId, limit, offset]
	const { results } = await db
		.prepare(
			`SELECT data FROM image WHERE room_id = ?1 AND json_extract(data, '$.Accessibility') = 1${typeClause} ORDER BY ${order} LIMIT ?${binds.length - 1} OFFSET ?${binds.length}`
		)
		.bind(...binds)
		.all<ImageRow>()
	return results.map((r) => JSON.parse(r.data) as SavedImage)
}

/**
 * Clamp a skip/take page to sane bounds. Negative/huge takes used to reach
 * `slice()` (weird windows) or SQL `LIMIT -1` (unlimited) depending on the
 * route; every feed now pages at most 100 rows, never negative.
 */
export function clampPage(skip: number, take: number): { limit: number; offset: number } {
	const limit = !Number.isFinite(take) ? 100 : take <= 0 ? 0 : Math.min(Math.floor(take), 100)
	const offset = Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0
	return { limit, offset }
}

/** Newest-first order: most recent CreatedAt, ties broken by higher Id. */
const newestFirst = (a: SavedImage, b: SavedImage) =>
	b.CreatedAt.localeCompare(a.CreatedAt) || b.Id - a.Id

/**
 * The public images a player has taken — their photo list, newest first.
 * Paginated via skip/take; returns a bare array of SavedImage. Uses the
 * player_id index; filtering/sorting/paging happens in SQL.
 */
export async function getImagesByPlayer(
	db: D1Database,
	playerId: number,
	sort: number,
	skip: number,
	take: number
): Promise<SavedImage[]> {
	// SQL-side filter/sort/page (see getImagesByRoom): at most `take` rows read.
	const { limit, offset } = clampPage(skip, take)
	const order =
		sort === 1
			? "json_extract(data, '$.CheerCount') DESC, json_extract(data, '$.CreatedAt') DESC, id DESC"
			: "json_extract(data, '$.CreatedAt') DESC, id DESC"
	const { results } = await db
		.prepare(
			`SELECT data FROM image WHERE player_id = ?1 AND json_extract(data, '$.Accessibility') = 1 ORDER BY ${order} LIMIT ?2 OFFSET ?3`
		)
		.bind(playerId, limit, offset)
		.all<ImageRow>()
	return results.map((r) => JSON.parse(r.data) as SavedImage)
}

/**
 * Every image a player has taken, regardless of `Accessibility` — the owner's own
 * photo library, newest first. The caller enforces audience: a player sees all of
 * their own photos here; friends/strangers are filtered down by the route (see
 * `/api/social/v1/photos/player/:playerId`). Paginated via skip/take.
 */
export async function getAllImagesByPlayer(
	db: D1Database,
	playerId: number,
	sort: number,
	skip: number,
	take: number
): Promise<SavedImage[]> {
	// SQL-side sort/page (see getImagesByRoom): at most `take` rows read.
	const { limit, offset } = clampPage(skip, take)
	const order =
		sort === 1
			? "json_extract(data, '$.CheerCount') DESC, json_extract(data, '$.CreatedAt') DESC, id DESC"
			: "json_extract(data, '$.CreatedAt') DESC, id DESC"
	const { results } = await db
		.prepare(
			`SELECT data FROM image WHERE player_id = ?1 ORDER BY ${order} LIMIT ?2 OFFSET ?3`
		)
		.bind(playerId, limit, offset)
		.all<ImageRow>()
	return results.map((r) => JSON.parse(r.data) as SavedImage)
}

/**
 * Change one of the caller's photos' visibility. Only the `Accessibility` field is
 * touched: 1 = public, 2 = friends, anything else = private (owner-only). Returns
 * false when no image row exists for that id. Authorization (owner-only) is the
 * caller's responsibility.
 */
export async function setImageAccessibility(
	db: D1Database,
	imageId: number,
	accessibility: number
): Promise<boolean> {
	const row = await db
		.prepare('SELECT id FROM image WHERE id = ?1')
		.bind(imageId)
		.first<{ id: number }>()
	if (!row) return false
	await db
		.prepare("UPDATE image SET data = json_set(data, '$.Accessibility', CAST(?2 AS INTEGER)) WHERE id = ?1")
		.bind(imageId, accessibility)
		.run()
	return true
}

/**
 * Mirror a photo audience change into the website's visibility table
 * (flux_photo_visibility, owned by the accounts worker). The camera's
 * Public toggle and the website toggle used to write different stores
 * and never converge: a photo marked Public in game stayed private on
 * the site. Accessibility 1 = public, anything else = private here
 * (friends has no website equivalent; the row keeps it off the public
 * site while the game still serves it to friends). Best-effort: a
 * database without the table yet must not fail the game toggle.
 */
export async function mirrorFluxPhotoVisibility(
	db: D1Database,
	accountId: number,
	imageId: number,
	accessibility: number
): Promise<void> {
	try {
		await db
			.prepare(
				`CREATE TABLE IF NOT EXISTS flux_photo_visibility (
					image_id INTEGER PRIMARY KEY,
					account_id INTEGER NOT NULL,
					visibility TEXT NOT NULL,
					updated_at INTEGER NOT NULL
				)`
			)
			.run()
		await db
			.prepare(
				`INSERT INTO flux_photo_visibility (image_id, account_id, visibility, updated_at)
				 VALUES (?1, ?2, ?3, ?4)
				 ON CONFLICT (image_id) DO UPDATE SET
				   account_id = excluded.account_id,
				   visibility = excluded.visibility,
				   updated_at = excluded.updated_at`
			)
			.bind(
				imageId,
				accountId,
				accessibility === 1 ? 'public' : 'private',
				Math.floor(Date.now() / 1000)
			)
			.run()
	} catch {
		/* website mirror is best-effort; Accessibility stays the game truth */
	}
}

/**
 * An image's metadata as `GET /api/images/v6` serves it — the by-name lookup's shape.
 *
 * A THIRD projection of the same row, and deliberately not either of the other two: it
 * renames like `ImagesPlayer` (`Id` → `SavedImageId`, `Type` → `SavedImageType`, no
 * `TaggedPlayerIds`) but adds `ClubId`, and its numbers and strings are never null —
 * `RoomId`, `PlayerEventId` and `ClubId` come out as 0 and `Description` as `""` where the
 * row holds null. The reference's DTO declares them non-nullable, so a null is a decode
 * failure rather than "none".
 *
 * `ClubId` is always 0: nothing here associates an image with a club.
 */
export interface ImageMetadata {
	SavedImageId: number
	ImageName: string
	PlayerId: number
	RoomId: number
	PlayerEventId: number
	ClubId: number
	Description: string
	Accessibility: number
	AccessibilityLocked: boolean
	SavedImageType: number
	CreatedAt: string
	CheerCount: number
	CommentCount: number
}

/** Project a stored image into the {@link ImageMetadata} shape `/api/images/v6` answers. */
export function toImageMetadata(img: SavedImage): ImageMetadata {
	return {
		SavedImageId: img.Id,
		ImageName: img.ImageName,
		PlayerId: img.PlayerId,
		// Null means "not taken in a room" / "no event"; the client's DTO has no null to put
		// there, and 0 is the id it treats as none.
		RoomId: img.RoomId ?? 0,
		PlayerEventId: img.PlayerEventId ?? 0,
		ClubId: 0,
		Description: img.Description ?? '',
		Accessibility: img.Accessibility,
		AccessibilityLocked: img.AccessibilityLocked,
		SavedImageType: img.Type,
		CreatedAt: img.CreatedAt,
		CheerCount: img.CheerCount,
		CommentCount: img.CommentCount,
	}
}

/**
 * The client-facing projection of a saved image for the player photo lists (the
 * reference's `ImagesPlayer`). Same data as the stored record, but the id and type
 * are renamed — `Id` → `SavedImageId`, `Type` → `SavedImageType` — and the tagged
 * player ids aren't part of it. The client deserializes into this shape, so a raw
 * SavedImage leaves it without an image id and its thumbnails come up blank.
 */
export interface ImagesPlayer {
	Accessibility: number
	AccessibilityLocked: boolean
	CheerCount: number
	CommentCount: number
	CreatedAt: string
	Description: string | null
	ImageName: string
	PlayerEventId: number | null
	PlayerId: number
	RoomId: number | null
	SavedImageId: number
	SavedImageType: number
}

/** Project a stored image to the client's ImagesPlayer shape. */
export function toImagesPlayer(img: SavedImage): ImagesPlayer {
	return {
		Accessibility: img.Accessibility,
		AccessibilityLocked: img.AccessibilityLocked,
		CheerCount: img.CheerCount,
		CommentCount: img.CommentCount,
		CreatedAt: img.CreatedAt,
		Description: img.Description,
		ImageName: img.ImageName,
		PlayerEventId: img.PlayerEventId,
		PlayerId: img.PlayerId,
		RoomId: img.RoomId,
		SavedImageId: img.Id,
		SavedImageType: img.Type,
	}
}

/** How many recent images the slideshow feed returns when the caller doesn't say. */
export const SLIDESHOW_LIMIT = 10

/**
 * The most a caller can ask the slideshow feed for. The endpoint is public and
 * unauthenticated, so the cap is what keeps an arbitrary `take` from turning into a
 * scan of the whole image table plus the two batched joins behind it.
 */
export const SLIDESHOW_MAX_LIMIT = 100

/** The slideshow projection of an image — creator username + room name joined in. */
export interface SlideshowImage {
	SavedImageId: number
	ImageName: string
	Username: string
	RoomName: string | null
	RoomId: number | null
	SavedImageType: number
	PlayerEventId: number | null
	Accessibility: number
	PlayerIds: number[]
}

/** Map account ids → username, resolved from the shared accounts table. */
async function getUsernames(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	if (ids.length === 0) return new Map()
	const results = await selectInChunks<{ id: number; username: string }>(
		db,
		ids,
		(ph) =>
			`SELECT account_id AS id, json_extract(data, '$.username') AS username
			 FROM account WHERE account_id IN (${ph})`
	)
	return new Map(results.map((r) => [r.id, r.username]))
}

/** Map room ids → room name, resolved from the shared rooms table. */
async function getRoomNames(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	if (ids.length === 0) return new Map()
	const results = await selectInChunks<{ id: number; name: string }>(
		db,
		ids,
		(ph) =>
			`SELECT room_id AS id, json_extract(data, '$.Name') AS name
			 FROM room WHERE room_id IN (${ph})`
	)
	return new Map(results.map((r) => [r.id, r.name]))
}

/**
 * The global slideshow feed — the most recent publicly-listable ShareCamera photos
 * across all rooms (Accessibility 0 or 1, Type 1), newest first, capped at `limit`.
 * Only ShareCamera images are surfaced (not room/profile/invention thumbnails). Each
 * row is joined to its creator's username and (if any) its room's name. Returns the
 * projected SlideshowImage shape. Usernames/room names are resolved in two batched
 * lookups to avoid an N+1 across the (at most `limit`) images.
 */
export async function getSlideshowImages(
	db: D1Database,
	limit = SLIDESHOW_LIMIT
): Promise<SlideshowImage[]> {
	const { results } = await db
		.prepare(
			`SELECT data FROM image
			 WHERE json_extract(data, '$.Accessibility') IN (0, 1)
			   AND json_extract(data, '$.Type') = ?1
			 ORDER BY id DESC LIMIT ?2`
		)
		.bind(SavedImageType.ShareCamera, clampPage(0, limit).limit)
		.all<ImageRow>()
	const images = results.map((r) => JSON.parse(r.data) as SavedImage)

	const roomIds = [...new Set(images.map((i) => i.RoomId).filter((v): v is number => v != null))]
	const usernames = await getUsernames(db, [...new Set(images.map((i) => i.PlayerId))])
	const roomNames = await getRoomNames(db, roomIds)

	return images.map((img) => ({
		SavedImageId: img.Id,
		ImageName: img.ImageName,
		// Fall back to the synthesized "Player<id>" name for accounts not in the table.
		Username: usernames.get(img.PlayerId) ?? `Player${img.PlayerId}`,
		RoomName: img.RoomId != null ? (roomNames.get(img.RoomId) ?? null) : null,
		RoomId: img.RoomId,
		SavedImageType: img.Type,
		PlayerEventId: img.PlayerEventId,
		Accessibility: img.Accessibility,
		PlayerIds: img.TaggedPlayerIds,
	}))
}

/**
 * A player's photo feed — the public images they took plus the ones they're
 * tagged in (TaggedPlayerIds). Newest first, paginated via skip/take; returns a
 * bare array of SavedImage. The tagged-in match uses json_each over the stored
 * TaggedPlayerIds array (there's no index for it).
 */
export async function getPlayerFeed(
	db: D1Database,
	playerId: number,
	skip: number,
	take: number
): Promise<SavedImage[]> {
	// Accessibility/order/page in SQL: the old shape materialized every match
	// (the tagged-in arm has no index, so this scanned) and sliced in memory.
	const { limit, offset } = clampPage(skip, take)
	const { results } = await db
		.prepare(
			`SELECT data FROM image
			 WHERE (player_id = ?1
			    OR EXISTS (SELECT 1 FROM json_each(image.data, '$.TaggedPlayerIds') WHERE value = ?1))
			   AND json_extract(data, '$.Accessibility') = 1
			 ORDER BY json_extract(data, '$.CreatedAt') DESC, id DESC
			 LIMIT ?2 OFFSET ?3`
		)
		.bind(playerId, limit, offset)
		.all<ImageRow>()
	return results.map((r) => JSON.parse(r.data) as SavedImage)
}

/**
 * A single account's username, or the synthesized `Player<id>` fallback when the
 * account row is missing (mirrors the slideshow feed's fallback). Named
 * `getImageUsername` because `rooms-db` already exports a `getUsername`.
 */
export async function getImageUsername(db: D1Database, id: number): Promise<string> {
	const names = await getUsernames(db, [id])
	return names.get(id) ?? `Player${id}`
}

/**
 * Publish a photo to Flux Social: set its audience (`Accessibility`: 1 public /
 * 2 friends / 0 private), the room it was taken in (`RoomId`, kept when `roomId`
 * is undefined, cleared when null) and its caption (`Description`, kept when
 * `description` is undefined, cleared when null). Only the caller's own photos
 * may be published — authorization is the caller's responsibility. Returns
 * `false` when no image row exists for that id.
 */
export async function publishPhoto(
	db: D1Database,
	imageId: number,
	opts: { accessibility: number; roomId?: number | null; description?: string | null }
): Promise<boolean> {
	const image = await getImageById(db, imageId)
	if (!image) return false
	const roomId = opts.roomId === undefined ? image.RoomId : opts.roomId
	const description = opts.description === undefined ? image.Description : opts.description
	// CAST the audience to INTEGER: D1 binds a JS number as a SQLite REAL, which
	// json_set would otherwise store as `"Accessibility":1.0`.
	await db
		.prepare(
			`UPDATE image SET data = json_set(
				data,
				'$.Accessibility', CAST(?2 AS INTEGER),
				'$.RoomId', ?3,
				'$.Description', ?4
			) WHERE id = ?1`
		)
		.bind(imageId, opts.accessibility, roomId, description)
		.run()
	return true
}

/**
 * Account ids whose Flux Social photos are hidden from everyone but themselves
 * (`flux_social_privacy.show_photos = 0`, owned by the auth worker's 0010
 * migration). Defensive: a missing table (migration not applied on this
 * database) means nobody is hidden — the default is visible.
 */
export async function getPhotosHiddenAccountIds(
	db: D1Database,
	ids: number[]
): Promise<Set<number>> {
	if (ids.length === 0) return new Set()
	try {
		const results = await selectInChunks<{ id: number }>(
			db,
			ids,
			(ph) =>
				`SELECT account_id AS id FROM flux_social_privacy
				 WHERE account_id IN (${ph}) AND show_photos = 0`
		)
		return new Set(results.map((r) => r.id))
	} catch {
		return new Set()
	}
}

/** One photo in the Flux Social global feed. */
export interface SocialFeedImage {
	SavedImageId: number
	ImageName: string
	Username: string
	PlayerId: number
	RoomName: string | null
	RoomId: number | null
	Accessibility: number
	CreatedAt: string
	CheerCount: number
	Description: string | null
}

/**
 * The Flux Social global photo feed — the newest ShareCamera photos the caller
 * may see, newest first, paginated via skip/take.
 *
 * Audience is enforced in SQL so pagination stays correct:
 * - public photos (Accessibility 1): everyone, including anonymous callers
 * - friends-visible (Accessibility 2): only the caller's friends (and the
 *   photographer themselves, via the `player_id = caller` arm)
 * - private (Accessibility 0): only the photographer
 * - anonymous callers see public photos only
 *
 * Only ShareCamera images (Type 1) are surfaced — not room/profile/invention
 * thumbnails. A photographer's Flux Social privacy toggle
 * (`flux_social_privacy.show_photos = 0`) hides their photos from everyone but
 * themselves; it is applied after the SQL pass over a small over-fetch, since
 * hidden rows are rare. Each row is joined to the photographer's username and
 * (if any) the room's name in two batched lookups, like the slideshow feed.
 */
export async function getSocialFeedImages(
	db: D1Database,
	opts: { callerId: number | null; friendIds: number[]; skip: number; take: number }
): Promise<SocialFeedImage[]> {
	const { callerId, friendIds } = opts
	// Clamp first: an unclamped negative take made `limit` negative, and
	// SQLite treats LIMIT -1 as UNLIMITED — one request could read the
	// whole image table. Over-fetch: the privacy pass can only remove rows.
	const { limit: pageLimit, offset } = clampPage(opts.skip, opts.take)
	const limit = offset + pageLimit + 25
	let results: ImageRow[]
	if (callerId === null) {
		const r = await db
			.prepare(
				`SELECT data FROM image
				 WHERE json_extract(data, '$.Type') = ?1
				   AND json_extract(data, '$.Accessibility') = 1
				 ORDER BY id DESC LIMIT ?2`
			)
			.bind(SavedImageType.ShareCamera, limit)
			.all<ImageRow>()
		results = r.results
	} else {
		// Chunk the friend list: D1 caps a statement at 100 binds and this one
		// also spends type/caller/limit, so a caller with >97 friends used to
		// 500 the whole feed. (The old single query also numbered the IN list
		// from ?1 while ?1 was the Type bind — the friend ids were shifted by
		// one, dropping the last friend and including account 1.) Each chunk
		// query repeats the public/own arms; merging dedupes by image id,
		// re-sorts newest-first and re-applies the limit, so pagination is
		// identical to the single-query shape.
		const chunks = friendIds.length > 0 ? chunkForBinds(friendIds, 3) : [[] as number[]]
		const pages = await Promise.all(
			chunks.map(async (chunk) => {
				const friendsArm =
					chunk.length > 0
						? ` OR (json_extract(data, '$.Accessibility') = 2 AND player_id IN (${chunk
								.map((_, i) => `?${i + 2}`)
								.join(',')}))`
						: ''
				const r = await db
					.prepare(
						`SELECT data FROM image
						 WHERE json_extract(data, '$.Type') = ?1
						   AND (json_extract(data, '$.Accessibility') = 1${friendsArm}
						        OR player_id = ?${chunk.length + 2})
						 ORDER BY id DESC LIMIT ?${chunk.length + 3}`
					)
					.bind(SavedImageType.ShareCamera, ...chunk, callerId, limit)
					.all<ImageRow>()
				return r.results
			})
		)
		const byId = new Map<number, ImageRow>()
		for (const row of pages.flat()) {
			const img = JSON.parse(row.data) as SavedImage
			if (!byId.has(img.Id)) byId.set(img.Id, row)
		}
		results = [...byId.entries()]
			.sort((a, b) => b[0] - a[0])
			.slice(0, limit)
			.map(([, row]) => row)
	}
	const images = results.map((r) => JSON.parse(r.data) as SavedImage)
	const hidden = await getPhotosHiddenAccountIds(
		db,
		[...new Set(images.map((i) => i.PlayerId))]
	)
	const visible = images.filter((img) => !hidden.has(img.PlayerId) || img.PlayerId === callerId)
	const page = visible.slice(offset, offset + pageLimit)

	const usernames = await getUsernames(db, [...new Set(page.map((i) => i.PlayerId))])
	const roomIds = [...new Set(page.map((i) => i.RoomId).filter((v): v is number => v != null))]
	const roomNames = await getRoomNames(db, roomIds)

	return page.map((img) => ({
		SavedImageId: img.Id,
		ImageName: img.ImageName,
		Username: usernames.get(img.PlayerId) ?? `Player${img.PlayerId}`,
		PlayerId: img.PlayerId,
		RoomName: img.RoomId != null ? (roomNames.get(img.RoomId) ?? null) : null,
		RoomId: img.RoomId,
		Accessibility: img.Accessibility,
		CreatedAt: img.CreatedAt,
		CheerCount: img.CheerCount,
		Description: img.Description,
	}))
}
