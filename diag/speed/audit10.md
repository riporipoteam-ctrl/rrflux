# audit10 cdn + subroom data path
--- cdn worker files
total 48
drwxr-xr-x 3 runner runner  4096 Dec 26 11:00 .
drwxr-xr-x 4 runner runner  4096 Dec 26 11:00 ..
-rw-r--r-- 1 runner runner 23860 Dec 26 11:00 cdn.app.ts
-rw-r--r-- 1 runner runner  1195 Dec 26 11:00 context.ts
-rw-r--r-- 1 runner runner  4830 Dec 26 11:00 openapi.ts
drwxr-xr-x 3 runner runner  4096 Dec 26 11:00 test

--- cdn.app.ts head 120
import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler, resolver } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	BlobStoreNotConfiguredError,
	blobEtag,
	getBlob,
	headBlob,
	parseRangeHeader,
} from '@repo/blob-store'
import {
	withCleanSpec,
	withDefaultCors,
	withNotFound,
	withOnError,
} from '@repo/hono-helpers'

import loadingScreenTipData from '../static/loading-screen-tip-data.json'
import bundledRoomAssets from '../static/bundled-room-assets.json'
import {
	assetResponses,
	CONDITIONAL_HEADERS,
	json,
	JsonValue,
	keyParam,
	LoadingScreenTip,
	ServiceStatus,
} from './openapi'

import type { Context } from 'hono'
import type { App } from './context'

const CANONICAL_CDN_ORIGIN = 'https://cdn.recflare.net'
const BUNDLED_ROOM_ASSETS = bundledRoomAssets as Record<
	string,
	{ path: string; size: number; sha256: string }
>

/**
 * Serve a verified room save shipped with this worker. These few public base-room
 * bundles are recovered from the upstream catalog; ordinary player saves continue
 * to use the shared blob store. The manifest is an allowlist, so this cannot turn
 * the static asset binding into a general file server.
 */
async function serveBundledRoomAsset(c: Context<App>, key: string): Promise<Response | null> {
	if (!key.startsWith('room/')) return null
	const bundled = BUNDLED_ROOM_ASSETS[key.slice('room/'.length)]
	if (!bundled) return null

	const asset = await c.env.ASSETS.fetch(new Request(new URL(`/${bundled.path}`, c.req.url)))
	if (!asset.ok) return null
	const bytes = new Uint8Array(await asset.arrayBuffer())
	if (bytes.byteLength !== bundled.size) return null

	const etag = `"${bundled.sha256}"`
	const headers = new Headers({
		'etag': etag,
		'content-type': 'application/octet-stream',
		'accept-ranges': 'bytes',
		'cache-control': CACHE_CONTROL,
	})
	const ifNoneMatch = c.req.header('if-none-match')
	if (
		ifNoneMatch?.split(',').some((candidate) => {
			const normalized = candidate.trim().replace(/^W\//, '')
			return normalized === '*' || normalized === etag
		})
	) {
		return new Response(null, { status: 304, headers })
	}

	const range = parseRangeHeader(c.req.header('range'), bundled.size)
	if (!range) return new Response(bytes, { headers })

	const end = range.offset + range.length - 1
	headers.set('content-length', String(range.length))
	headers.set('content-range', `bytes ${range.offset}-${end}/${bundled.size}`)
	return new Response(bytes.slice(range.offset, end + 1), { status: 206, headers })
}

/**
 * The workers.dev account does not contain every original avatar bundle. The
 * canonical CDN does, so recover first-party avatar bundles there on a local
 * miss while keeping user room/data blobs in their own namespace.
 */
async function fetchCanonicalAvatarAsset(c: Context<App>, key: string): Promise<Response | null> {
	if (!key.startsWith('avatar/')) return null

	const url = new URL(c.req.url)
	if (url.origin === CANONICAL_CDN_ORIGIN) return null // never recurse into ourselves
	url.protocol = 'https:'
	url.host = new URL(CANONICAL_CDN_ORIGIN).host
	url.search = ''

	// Edge-cache the WHOLE upstream object and answer ranges from it ourselves. Before
	// this, every backpack/gift item bundle was re-fetched upstream on every request with
	// a 1 s timeout: anything slower than 1 s 404'd ("failed to load item, saved to
	// inventory", missing backpack items in the store watch page).
	const cacheKey = new Request(url.toString(), { method: 'GET' })
	const cache = (caches as unknown as { default: Cache }).default
	let bytes: Uint8Array | null = null
	try {
		const hit = await cache.match(cacheKey)
		if (hit && hit.ok) bytes = new Uint8Array(await hit.arrayBuffer())
	} catch {
		// cache unavailable (tests / local) — fall through to the upstream
	}
	if (bytes === null) {
		try {
			const response = await fetch(new Request(url, { method: 'GET', signal: AbortSignal.timeout(20_000) }))
			if (!response.ok) return null
			bytes = new Uint8Array(await response.arrayBuffer())
			const toCache = new Response(bytes, {
				headers: { 'content-type': 'application/octet-stream', 'cache-control': CACHE_CONTROL },
			})
			try {
				c.executionCtx.waitUntil(cache.put(cacheKey, toCache))
			} catch {
				// no execution context (tests)

--- rooms subroom data handler (search)
3747:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves',
3814:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves/no_unity_assets',
3872:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves/:saveId{[0-9]+}',
3921:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/data',
4022:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/modify',
4112:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/publish_save',
4187:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/accessibility',
4249:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/permissions',
4309:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/clone',
4410:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}',

--- rooms.app.ts 3900-3990

			// Scoped through the room, like the list, so a subroom id from another room can't
			// be used to read its saves.
			const { accountId, access } = await savesGate(c, roomId, subRoomId)
			if (accountId === null) return unauthorized(c)
			if (!access || !access.hasSubRoom) return c.notFound()
			const [allowed, save] = await Promise.all([
				canReadSaves(c, access.creatorAccountId, roomId, accountId),
				getSubRoomSaveById(c.env.DB, subRoomId, saveId),
			])
			if (!allowed) return c.body(null, 403)
			return save ? c.json(toSaveResponse(save)) : c.notFound()
		}
	)

	// Save a subroom's data (room save). Auth-gated (401 with empty body). Editable
	// by the room creator or a Creator/CoOwner role holder. Points the subroom at
	// the uploaded data blobs and records the revision's fields against that SUBROOM,
	// notifies the owner, and returns the updated ROOM in the lowercase
	// `{ success, error, value }` envelope the reference's SetRoomData uses.
	.post(
		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/data',
		describeRoute({
			tags: ['Subrooms'],
			summary: 'Save a subroom’s data (room save)',
			description: [
				'Records a save against the subroom from the blobs the client has already uploaded',
				'through the `storage` worker. Everything the body carries describes THAT revision',
				'and lands on the save and its subroom — `Description` is the save comment, NOT the',
				'room’s description (only `PUT /rooms/{roomId}/description` sets that). Nothing here',
				'writes to the room. Editable by the room’s creator or a co-owner (403 otherwise); a',
				'missing token is an EMPTY-body 401, unlike the other room writes.',
				'',
				'`AutoPublish: true` makes the save live immediately. Otherwise it is STAGED: it',
				'lands on `StagedSubRoomDataSaveId` with the live `CurrentSave` untouched, so',
				'players keep loading the last published version until the owner calls',
				'`POST …/subrooms/{subRoomId}/publish_save`. DORMS always publish — they have no',
				'publish step in the client, so staging one would hide the player’s own edits.',
				'',
				'`value` carries BOTH the updated `room` and the `subRoomDataSave` just created,',
				'and `error` is NULL here rather than the empty string the other room envelopes',
				'use. The save is projected in camelCase with a different field set from the',
				'PascalCase `CurrentSave` embedded in the room — the two are not the same shape.',
				'A subroom with no `CreatorAccountId` yet (the seeded rooms start null) gets the',
				'saver’s id here, because the client NREs on a null one.',
			].join('\n'),
			security: AUTHED,
			parameters: [roomIdParam, subRoomIdParam],
			requestBody: jsonBody(SaveSubRoomDataRequest, 'The uploaded blob keys and save fields'),
			responses: {
				200: json(RoomSaveEnvelope, 'The updated room + the new save, or a rejection'),
				401: UNAUTHORIZED_EMPTY,
				403: FORBIDDEN_RESPONSE,
			},
		}),
		async (c) => {
			const accountId = await authedAccountId(c)
			if (accountId === null) return c.body(null, 401)

			const roomId = Number.parseInt(c.req.param('roomId'), 10)
			const subRoomId = Number.parseInt(c.req.param('subRoomId'), 10)

			const room = await getRoomById(c.env.DB, roomId)
			if (!room) {
				return c.json({ success: false, error: 'This room does not exist!', value: null })
			}
			// A valid token but not the room's owner/co-owner → 403 (the auth gate above
			// already returned 401 for a missing/invalid token).
			if (!canManageRoom(room, accountId)) return c.body(null, 403)

			// The client uploads BOTH blobs to `storage` first and sends their keys here:
			// `SubRoomData` is the scene blob (what the loader downloads), `RoomData` the
			// metadata blob. `OwnershipProof` is accepted and ignored.
			const body = (await c.req.json().catch(() => ({}))) as {
				RoomData?: { Filename?: string }
				SubRoomData?: { Filename?: string; Hash?: string | null }
				UnityAssetId?: string | null
				Description?: string
				PersistenceVersion?: number
				InventionUsage?: string
				AutoPublish?: boolean
			}

			const result = await saveSubRoomData(c.env.DB, roomId, subRoomId, accountId, {
				subRoomDataFilename: body.SubRoomData?.Filename,
				subRoomDataHash:
					typeof body.SubRoomData?.Hash === 'string' ? body.SubRoomData.Hash : undefined,
				roomDataFilename: body.RoomData?.Filename,
				unityAssetId: typeof body.UnityAssetId === 'string' ? body.UnityAssetId : undefined,
				autoPublish: body.AutoPublish === true,
				description: typeof body.Description === 'string' ? body.Description : undefined,
