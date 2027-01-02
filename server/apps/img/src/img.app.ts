import { crop, PhotonImage, resize, SamplingFilter } from '@cf-wasm/photon'
import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	BlobStoreNotConfiguredError,
	blobEtag,
	getBlob,
	headBlob,
	parseRangeHeader,
} from '@repo/blob-store'
import { withCleanSpec, withNotFound, withOnError } from '@repo/hono-helpers'

import { imageBytes, json, ServiceStatus } from './openapi'
import { EMBEDDED_PREVIEWS } from './embedded-previews'
import recoveredStoreThumbnails from '../static/recovered-store-thumbnails.json'
import bundledRoomImages from '../static/room-image-assets.json'

import type { BlobBinding, BlobRead } from '@repo/blob-store'
import type { Context } from 'hono'
import type { App, Env } from './context'

/** Key id the client uses to look up the public half of the signing key. */
const SIGNATURE_KEY_ID = 'KEY:RSA:p1.rec.net'

/** Prefix extensionless keys resolve under in the shared `recflare-cdn` bucket. */
const CDN_IMAGE_PREFIX = 'image/'
const CANONICAL_IMAGE_ORIGIN = 'https://img.recflare.net'
const BUNDLED_ROOM_IMAGES = bundledRoomImages as Record<string, { path: string; contentType: string }>

/** Recover first-party avatar images and item thumbnails on a local blob-store miss. */
async function fetchCanonicalImage(c: Context<App>, key: string): Promise<Response | null> {
	const isAvatarImage = key.startsWith('avatar/')
	const isStoreItemThumbnail = /^[a-z0-9]{25}\.png$/i.test(key)
	if (!isAvatarImage && !isStoreItemThumbnail) return null

	const url = new URL(c.req.url)
	// On production the worker itself owns img.recflare.net. A cache miss used to
	// request that exact same URL as its "canonical" fallback, recursively re-entering
	// this handler until the timeout. Store grids issue many requests in parallel, so
	// those loops amplified into visible slow loading. Only use the canonical host as
	// an upstream when the original request arrived through a different host.
	if (url.origin === CANONICAL_IMAGE_ORIGIN) return null
	url.protocol = 'https:'
	url.host = new URL(CANONICAL_IMAGE_ORIGIN).host
	url.pathname = `/${key}`

	// Edge cache: thumbnails used to be re-fetched upstream on EVERY request (store grids,
	// backpack, profile photos fire dozens in parallel), which is why photos/thumbnails
	// loaded slowly. Cache hits and remember misses for an hour.
	url.search = ''
	const cache = (caches as unknown as { default: Cache }).default
	const hitKey = new Request(url.toString(), { method: 'GET' })
	const missKey = new Request(`${url.toString()}?__miss=1`, { method: 'GET' })
	try {
		const hit = await cache.match(hitKey)
		if (hit && hit.ok) return hit
		if (await cache.match(missKey)) return null
	} catch {
		// cache unavailable (tests / local)
	}
	const remember = (key: Request, res: Response) => {
		try {
			c.executionCtx.waitUntil(cache.put(key, res))
		} catch {
			// no execution context (tests)
		}
	}
	try {
		const headers = new Headers(c.req.raw.headers)
		headers.delete('host')
		headers.delete('content-length')
		headers.delete('range')
		headers.delete('if-none-match')
		// Never forward caller credentials to the canonical host.
		headers.delete('authorization')
		headers.delete('cookie')
		const response = await fetch(
			new Request(url, {
				method: 'GET',
				headers,
				signal: AbortSignal.timeout(5_000),
			})
		)
		const contentType = response.headers.get('content-type') ?? ''
		const contentLength = response.headers.get('content-length')
		// The canonical image host serves DefaultProfileImage.jpg for unknown PNG keys.
		// Do not treat that JPEG as a valid store thumbnail: it makes hundreds of
		// unrelated consumables all display the same fallback image. 2025 item and
		// avatar thumbnails use PNG bytes, so their filename and MIME type must agree.
		const mimeType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
		const matchesPngKey = !key.toLowerCase().endsWith('.png') || mimeType === 'image/png'
		if (
			(response.ok || response.status === 304) &&
			contentType.startsWith('image/') &&
			contentLength !== '67' &&
			matchesPngKey
		) {
			const body = await response.arrayBuffer()
			const out = new Headers({ 'content-type': contentType, 'cache-control': CACHE_CONTROL })
			remember(hitKey, new Response(body, { headers: out }))
			return new Response(body, { headers: out })
		}
		if (response.status === 404 || contentLength === '67' || !matchesPngKey) {
			remember(missKey, new Response('miss', { headers: { 'cache-control': 'public, max-age=3600' } }))
		}
	} catch {
		// A canonical-host outage should fall through to local storage/fallback.
	}
	return null
}

/**
 * Cache-Control for served images — 30 days (86400 × 30), matching what `cdn` serves its
 * blobs with. `immutable` rides along because an uploaded image never changes under its
 * key: a new image simply uses a new one, so there is nothing for a browser to revalidate
 * inside the window.
 */
const CACHE_CONTROL = `public, max-age=${86400 * 30}, immutable, stale-while-revalidate=86400, stale-if-error=604800`

/**
 * Edge-cache key version. The edge cache is keyed by full URL with a 30-day
 * max-age, so a fix that changes what a URL serves (the 256px store
 * thumbnail default) would otherwise keep serving stale bytes until the old
 * entries expire. Bumping this orphans every old entry at once: the next
 * request for any URL misses, re-serves fresh from origin, and re-caches
 * under the new key. No zone purge needed.
 *
 * v3: the 87 Flavor Cake preview was replaced — the old file showed a single
 * slice, the item is a whole cake — so cached copies of the slice must die.
 * v7: 4K share-camera photos — 3840 joins the allowed dimensions and large
 * photo variants re-encode at quality 92 instead of 82, so cached q82
 * full-view variants must die.
 * v8: announcement banners join loading screens under the 2048px JPEG cap
 * (they were served as multi-MB original PNGs), so cached PNG banner
 * entries must die.
 * v9: loading screens cap at 1024px wide (2048px served up to 912 KB,
 * slow enough to miss short room loads), so cached 2048px loading
 * entries must die.
 */
const CACHE_VERSION = 9

/**
 * Allowed output dimensions. Restricting resizes to a small fixed set caps the
 * number of distinct variants an attacker can request, so they can't blow past
 * the edge cache and force the (expensive) WASM resize on every hit.
 */
// 3840 is the share-camera 4K original width: an explicit ?width=3840 (the
// in-game full-photo view after the client rewrite, the website fullUrl)
// covers the stored photo, so resizeImage serves the original bytes
// untouched instead of snapping down to 2048 and re-encoding.
const ALLOWED_DIMENSIONS = [128, 256, 512, 1024, 2048, 3840]

/** JPEG quality used when re-encoding a resized tile/thumbnail. */
const RESIZE_JPEG_QUALITY = 82

/**
 * JPEG quality for large photo variants (requested width/height >= 1024):
 * a full-view photo re-encoded at tile quality 82 is visibly mushy, and
 * these variants are one-per-photo-view, not per-tile, so the extra bytes
 * do not tax Watch/store grids.
 */
const PHOTO_RESIZE_JPEG_QUALITY = 92

/** The eight-byte PNG signature. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * Whether these bytes are a PNG, by signature rather than the stored content-type: the
 * type on a stored blob is whatever the uploader claimed, and a custom avatar item's
 * design is posted under a `.bin` filename.
 */
function isPng(bytes: Uint8Array): boolean {
	return PNG_SIGNATURE.every((b, i) => bytes[i] === b)
}

/** A requested transform, from `?width=`/`?height=`/`?cropSquare=1`. At least one applies. */
interface Transform {
	width?: number
	height?: number
	/** Center-crop the source to a square before resizing (`?cropSquare=1`). */
	cropSquare: boolean
}

/** Parse a dimension query param, or `undefined` if absent or not an allowed size. */
function parseDimension(value: string | undefined): number | undefined {
	if (value === undefined) return undefined
	const n = Number(value)
	if (!Number.isFinite(n) || n <= 0) return undefined
	// Snap UP to the next allowed size instead of ignoring the request: an
	// unlisted width (the client/website ask for 300/384/720 in places) used
	// to fall through to the full-size original, which is the slowest possible
	// answer. Snapping keeps the variant count bounded for the edge cache.
	return ALLOWED_DIMENSIONS.find((d) => d >= n) ?? ALLOWED_DIMENSIONS[ALLOWED_DIMENSIONS.length - 1]
}

/** Build a `Transform` from the request query, or `null` when none is requested. */
function parseTransform(
	width: string | undefined,
	height: string | undefined,
	cropSquare: string | undefined
): Transform | null {
	const w = parseDimension(width)
	const h = parseDimension(height)
	const square = cropSquare === '1'
	if (w === undefined && h === undefined && !square) return null
	return { width: w, height: h, cropSquare: square }
}

/**
 * Store item thumbnails are 2048px renders (`avatar/<25-char>.png`) served for
 * ~200px grid tiles. A grid of 10 is ~7.5MB of PNG plus a 16MB decoded texture
 * per tile — that is what makes the store crawl. Default them to 256px wide
 * when the client asks for no size: the tiles show nothing more than that, the
 * URL keeps working, and a grid drops to ~400KB. An explicit `?width=` still
 * wins over this default.
 *
 * The same default covers the Backpack Items tab, whose tiles are the same
 * size: consumable previews (`store/consumable-previews/<name>.png`, 384px
 * renders) and the versioned backpack fallbacks (`store-backpack-*.png`).
 * Without it those tiles stream in full-size while the avatar grid is already
 * small, so the backpack tab looks empty for far longer than the store.
 */
const STORE_THUMBNAIL_KEY =
	/^((avatar\/)?[A-Za-z0-9_-]{22,25}|store\/consumable-previews\/[^/]+|store-backpack-[^/]+)\.png$/i
const STORE_THUMBNAIL_WIDTH = 256

/**
 * Profile photos (`profile/<date>/<uuid>.jpg`) render in ~100-256px slots but
 * had NO default size, so every bare request (people lists, profile cards,
 * the website avatar) shipped the full upload (~150KB measured live) instead
 * of a ~13KB tile. Outfit/invention thumbnails are the same shape.
 */
const PROFILE_THUMBNAIL_KEY = /^(profile|outfit|invention)\//i
const PROFILE_THUMBNAIL_WIDTH = 256

/**
 * Flat catalog art (`Crescendo.jpg`, `Orientation.jpg`, …): only the 36 keys
 * in the bundled room-image map got the 512px room default; the other static
 * catalog images were served full-size bare (Crescendo: 519KB of PNG bytes
 * under a .jpg name, measured live). Default every flat image to tile size
 * except known full-screen art.
 */
const FLAT_CATALOG_KEY = /^[^/]+\.(jpe?g|png)$/i
const FULL_SCREEN_KEY = /^(flux-rec-(loading|auth)|tip\.)/i

/**
 * Photo keys whose PNG source is an opaque photograph, not alpha art: room
 * covers, sharecamera/profile photos and flat catalog .jpgs. Re-encoding
 * those as PNG cost 145-196KB at 512px live; JPEG is ~25KB. Store/avatar
 * thumbnails keep PNG — their alpha is real.
 */
const PHOTO_KEY =
	/^(sharecamera|profile|room)\/|^\d{4}-\d{2}-\d{2}\//i

/**
 * Room thumbnails on Home/Play/Create tiles: bundled catalog art (`Name.jpg`),
 * storage uploads (`<date>/<uuid>`, the template/UGC room images) and
 * sharecamera photos used as room covers. Served full-size these are
 * 50KB–2.7MB each and a carousel of them streams in for a minute — tiles
 * render blank until the watch is reopened. Default them to tile size when
 * the client asks for no size, exactly like store thumbnails; an explicit
 * `?width=` still wins (the website photo page asks for more).
 */
const ROOM_THUMBNAIL_KEY =
	/^\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}$|^(sharecamera|room|none)\/.+\.(jpe?g|png)$/i
const ROOM_THUMBNAIL_WIDTH = 512

/**
 * Full-screen/banner art uploaded through admin: loading screens
 * (`loading-screens/<date>/<uuid>.png`) and announcement banners
 * (`announcements/<date>/<uuid>.png`). Both are opaque promo art published
 * as multi-MB PNGs (measured live 2026-12-31: loading 3.26 MB / 1.62 MB,
 * announcements 3.73 MB at 1600×1600 and 1.62 MB at 1672×941). Loading
 * screens got the 2048px JPEG treatment overnight; announcements had NO
 * default transform at all, so every home-screen open streamed the raw
 * PNG originals and decoded them on the client — that is the slow
 * announcement/loading UI. Serve both as same-dimension (capped at
 * 2048px, never downscaled below it) JPEG at the large-variant quality:
 * identical pixels at display size, roughly a tenth of the bytes.
 *
 * Loading screens ignore an explicit `?width=` (a thumbnail width made
 * them blurry) and are capped at 1024px wide: at the 2048px cap the
 * newest live screen served 912 KB of JPEG, slow enough to miss short
 * room loads entirely (the client then shows its default screen, which
 * reads as "the admin screen never appears"). 1024px q92 is roughly a
 * quarter of the bytes and still fills the loading slot. Announcements
 * honour an explicit size — the banner slot is smaller than full-screen —
 * but cap it at 2048 so no spelling can pull the raw original back.
 */
const BANNER_KEY = /^(loading-screens|announcements)\//
const BANNER_WIDTH = 2048
const LOADING_SCREEN_WIDTH = 1024

function bannerTransform(key: string, asked: Transform | null): Transform | null {
	if (key.startsWith('loading-screens/')) {
		return { width: LOADING_SCREEN_WIDTH, height: undefined, cropSquare: false }
	}
	if (key.startsWith('announcements/')) {
		if (!asked) return { width: BANNER_WIDTH, height: undefined, cropSquare: false }
		return {
			width:
				asked.width !== undefined
					? Math.min(asked.width, BANNER_WIDTH)
					: asked.height !== undefined
						? undefined
						: BANNER_WIDTH,
			height: asked.height !== undefined ? Math.min(asked.height, BANNER_WIDTH) : undefined,
			cropSquare: asked.cropSquare,
		}
	}
	return null
}

/** Room ImageNames whose bytes never landed — serve a real image, not the 1x1. */
const DEAD_ROOM_IMAGE_REMAP: Readonly<Record<string, string>> = {
	...recoveredStoreThumbnails,
	'PaintballVR.jpg': 'Paintball.jpg',
	'bjmya6o1ald5fv8qj83iyms2u.png': 'GoldenTrophy.jpg',
}

/** A transformed image and the type it was encoded as. */
interface Transformed {
	bytes: Uint8Array
	contentType: 'image/png' | 'image/jpeg'
}

/**
 * Decode `input`, apply the requested transform (optional center-crop to a
 * square, then resize preserving aspect ratio when only one dimension is given),
 * and re-encode. A PNG source stays PNG — JPEG has no alpha channel, and flattening
 * a transparent design onto black is what broke custom avatar items in-game;
 * anything else becomes JPEG. Runs the Photon WASM codec in-isolate; edge caching
 * (see `wrangler.jsonc`) means each variant only pays this cost once.
 */
function resizeImage(input: Uint8Array, transform: Transform, forceJpeg = false): Transformed | null {
	const png = isPng(input) && !forceJpeg
	let img = PhotonImage.new_from_byteslice(input)
	// Already at/under the requested size and no crop: serve the stored bytes
	// untouched. Re-encoding a native 256px backpack PNG at width=256 only
	// burned Photon CPU and made the file bigger (33KB -> 36KB live). The
	// same applies to a JPEG photo asked at ?width=3840: forceJpeg exists to
	// convert PNG photo sources for tiles, not to re-encode a JPEG original
	// that already fits — that re-encode was quietly degrading every
	// full-size photo view. A PNG source with forceJpeg still converts.
	if (
		!transform.cropSquare &&
		(transform.width === undefined || img.get_width() <= transform.width) &&
		(transform.height === undefined || img.get_height() <= transform.height) &&
		(!forceJpeg || !isPng(input))
	) {
		img.free()
		return null
	}
	// Every PhotonImage we allocate (source + each stage) must be freed.
	const owned = [img]
	try {
		if (transform.cropSquare) {
			const w = img.get_width()
			const h = img.get_height()
			const side = Math.min(w, h)
			const x = Math.floor((w - side) / 2)
			const y = Math.floor((h - side) / 2)
			img = crop(img, x, y, x + side, y + side)
			owned.push(img)
		}

		let { width, height } = transform
		if (width !== undefined || height !== undefined) {
			const srcW = img.get_width()
			const srcH = img.get_height()
			// Never upscale: a 256px source asked at 1024 stays 256px.
			if (width !== undefined) width = Math.min(width, srcW)
			if (height !== undefined) height = Math.min(height, srcH)
			if (width !== undefined && height === undefined) {
				height = Math.max(1, Math.round((srcH / srcW) * width))
			} else if (height !== undefined && width === undefined) {
				width = Math.max(1, Math.round((srcW / srcH) * height))
			}
			// Skip the Lanczos pass when the target is the source size: a
			// same-dimension force-JPEG conversion (loading screens and
			// announcement banners at/under 2048px) only needs the encode,
			// and a full-frame Lanczos3 over a 1600×1600 banner was pure
			// added latency on every edge-cache miss.
			if (width !== srcW || height !== srcH) {
				img = resize(img, width!, height!, SamplingFilter.Lanczos3)
				owned.push(img)
			}
		}

		return png
			? { bytes: img.get_bytes(), contentType: 'image/png' }
			: {
					bytes: img.get_bytes_jpeg(
						(transform.width ?? 0) >= 1024 || (transform.height ?? 0) >= 1024
							? PHOTO_RESIZE_JPEG_QUALITY
							: RESIZE_JPEG_QUALITY
					),
					contentType: 'image/jpeg',
				}
	} finally {
		for (const image of owned) image.free()
	}
}

/**
 * Which blob-store namespace (and under which key) a requested path resolves in.
 *
 * Every blob the `api` worker writes under `IMAGES` keeps a file extension
 * (`.jpg` is forced when the upload has none), so an extensionless key can only be
 * a `storage` upload: FileType 3 lands in the shared `CDN_ASSETS` namespace as
 * `image/<date>/<uuid>` and the client references it by the bare `<date>/<uuid>`
 * name it got back. That makes the extension a reliable discriminator —
 * `/2028-06-01/<uuid>` here is `CDN_ASSETS`' `image/2028-06-01/<uuid>`.
 */
function resolveObject(key: string): { binding: BlobBinding; objectKey: string } {
	const filename = key.slice(key.lastIndexOf('/') + 1)
	return filename.includes('.')
		? { binding: 'IMAGES', objectKey: key }
		: { binding: 'CDN_ASSETS', objectKey: CDN_IMAGE_PREFIX + key }
}

// Import the signing key once per isolate. The key material is constant for the
// lifetime of the Worker, so caching the promise is safe.
let signingKey: Promise<CryptoKey | null> | undefined

function getSigningKey(env: Env): Promise<CryptoKey | null> {
	if (signingKey === undefined) {
		signingKey = (async () => {
			if (!env.IMG_SIGNING_KEY) return null
			const der = Uint8Array.from(atob(env.IMG_SIGNING_KEY), (ch) => ch.charCodeAt(0))
			return crypto.subtle.importKey(
				'pkcs8',
				der,
				{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-1' },
				false,
				['sign']
			)
		})()
	}
	return signingKey
}

/** RSA-SHA1 sign the bytes, base64-encoded. */
async function signImage(env: Env, bytes: BufferSource): Promise<string | null> {
	const key = await getSigningKey(env)
	if (!key) return null
	const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, bytes)
	let binary = ''
	for (const byte of new Uint8Array(sig)) binary += String.fromCharCode(byte)
	return btoa(binary)
}

/** Length of an RSA-2048 signature, matched by the placeholder below. */
const SIGNATURE_BYTES = 256

/**
 * A placeholder `Content-Signature` value derived from the object key.
 *
 * The client requires the header to be PRESENT when it asks for `?sig=p1` — it
 * does not check the value — and a real signature is this worker's dominant CPU
 * cost, so by default we fabricate one. Being a pure function of the key it needs
 * no access to the body, which is the whole point: the stub path never has to
 * read the blob at all, instead of buffering it into the isolate to be hashed.
 *
 * FNV-1a over the key seeds an xorshift32 PRNG that fills a full RSA-2048-length
 * signature, so the value looks structurally right and is stable for a given key
 * (a cached response and a fresh one agree). It is NOT verifiable: turn on
 * `IMG_SIGNING_ENABLED` if anything ever needs to check it.
 */
function stubSignature(key: string): string {
	let state = 0x811c9dc5
	for (let i = 0; i < key.length; i++) {
		state = Math.imul(state ^ key.charCodeAt(i), 0x01000193) >>> 0
	}
	// xorshift32 is a fixed point at zero; the FNV basis makes this unreachable in
	// practice, but a degenerate all-zero signature is worth ruling out outright.
	if (state === 0) state = 0x811c9dc5

	let binary = ''
	for (let i = 0; i < SIGNATURE_BYTES; i++) {
		state = (state ^ (state << 13)) >>> 0
		state = state ^ (state >>> 17)
		state = (state ^ (state << 5)) >>> 0
		binary += String.fromCharCode(state & 0xff)
	}
	return btoa(binary)
}

/**
 * How this request's `Content-Signature` header gets produced.
 *
 * - `none` — no `?sig=p1` was asked for; no header.
 * - `stub` — the value is a pure function of the object key and is already
 *   computed, so the body never has to be read. The default.
 * - `rsa` — a real RSA-SHA1 signature over the bytes actually returned, which
 *   forces the whole body through the isolate.
 */
type Signing = { mode: 'none' } | { mode: 'stub'; value: string } | { mode: 'rsa' }

function resolveSigning(env: Env, sig: string | undefined, key: string): Signing {
	if (sig !== 'p1') return { mode: 'none' }
	if (env.IMG_SIGNING_ENABLED === true) return { mode: 'rsa' }
	return { mode: 'stub', value: stubSignature(key) }
}

function signatureHeader(value: string): string {
	return `key-id=${SIGNATURE_KEY_ID}; data=${value}`
}

/**
 * Apply the key-derived placeholder signature, if that's the mode in play. Called
 * before the body is touched — a stub never forces buffering.
 */
function applyStubSignature(headers: Headers, signing: Signing): void {
	if (signing.mode === 'stub') headers.set('content-signature', signatureHeader(signing.value))
}

/** Whether serving this response requires the full body in the isolate. */
function needsBody(transform: Transform | null, signing: Signing): boolean {
	return transform !== null || signing.mode === 'rsa'
}

/**
 * Upper bound for a single blob-store round trip. Reads against Firestore normally
 * land in a few hundred milliseconds; if one hasn't answered by now something is
 * wrong upstream, and the request answers with the missing-image fallback instead
 * of hanging the thumbnail.
 */
const BLOB_READ_TIMEOUT_MS = 8000

/** Rejection reason when a blob-store read exceeds {@link BLOB_READ_TIMEOUT_MS}. */
class BlobReadTimeoutError extends Error {
	constructor() {
		super('blob store read timed out')
		this.name = 'BlobReadTimeoutError'
	}
}

/**
 * Race `promise` against a timer. The caller's `catch` treats a
 * {@link BlobReadTimeoutError} like a missing blob and serves the fallback, so a
 * stalled upstream degrades to a fast placeholder instead of a hanging request.
 */
function withBlobTimeout<T>(promise: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new BlobReadTimeoutError()), BLOB_READ_TIMEOUT_MS)
	})
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Given the full image bytes and prepared response `headers`, optionally resize
 * (Photon) and/or RSA-SHA1 sign before returning the `Response`. Both operations
 * need the whole body, so callers buffer before calling this. A `stub` signature
 * is already on `headers` by this point.
 */
const resizedImages = new Map<string, { bytes: Uint8Array; contentType: string }>()
let resizedImageBytes = 0
const RESIZE_CACHE_BYTES = 16 * 1024 * 1024

async function cachedResize(bytes: ArrayBuffer, transform: Transform, forceJpeg = false) {
	// Key by actual content, so overwriting an image never serves an old resize.
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
	const key = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') + JSON.stringify(transform) + (forceJpeg ? ':jpg' : '')
	const cached = resizedImages.get(key)
	if (cached) {
		resizedImages.delete(key)
		resizedImages.set(key, cached)
		return cached
	}
	const output = resizeImage(new Uint8Array(bytes), transform, forceJpeg)
	if (!output) return null
	if (output.bytes.byteLength <= RESIZE_CACHE_BYTES / 2) {
		while (resizedImages.size && (resizedImageBytes + output.bytes.byteLength > RESIZE_CACHE_BYTES || resizedImages.size >= 32)) {
			const oldest = resizedImages.keys().next().value!
			resizedImageBytes -= resizedImages.get(oldest)!.bytes.byteLength
			resizedImages.delete(oldest)
		}
		resizedImages.set(key, output)
		resizedImageBytes += output.bytes.byteLength
	}
	return output
}

async function finalizeImage(
	env: Env,
	bytes: ArrayBuffer,
	headers: Headers,
	transform: Transform | null,
	signing: Signing,
	forceJpeg = false
): Promise<Response> {
	let body: BufferSource = bytes
	if (transform) {
		const out = await cachedResize(bytes, transform, forceJpeg)
		if (out) {
			body = out.bytes
			// The output is re-encoded (PNG stays PNG, everything else is JPEG), and the
			// source etag no longer describes the body.
			headers.set('content-type', out.contentType)
			headers.delete('etag')
		}
	}
	headers.set('content-length', String((body as ArrayBuffer).byteLength ?? (body as Uint8Array).byteLength))

	if (signing.mode === 'rsa') {
		const signature = await signImage(env, body)
		if (signature) headers.set('content-signature', signatureHeader(signature))
	}

	return new Response(body, { headers })
}

/**
 * Serve a static asset `Response` with our standard cache headers, honouring
 * `?width`/`?height` (resize) and `?sig=p1` (signing). A transform or a real
 * signature requires the full body, so the asset is buffered; otherwise it is
 * streamed through untouched.
 */
async function serveStaticAsset(
	env: Env,
	asset: Response,
	transform: Transform | null,
	signing: Signing,
	forceJpeg = false
): Promise<Response> {
	const headers = new Headers()
	const contentType = asset.headers.get('content-type')
	if (contentType) headers.set('content-type', contentType)
	const contentLength = asset.headers.get('content-length')
	if (contentLength && !transform) headers.set('content-length', contentLength)
	const assetEtag = asset.headers.get('etag')
	if (assetEtag && !transform) headers.set('etag', assetEtag)
	headers.set('cache-control', CACHE_CONTROL)
	applyStubSignature(headers, signing)

	if (needsBody(transform, signing)) {
		const bytes = await asset.arrayBuffer()
		return finalizeImage(env, bytes, headers, transform, signing, forceJpeg)
	}

	return new Response(asset.body, { headers })
}

const app = new Hono<App>()
	.use(
		'*',
		// middleware
		(c, next) =>
			useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
	)

	.use('*', async (c, next) => {
		// Public images: the website downloads/shares photos cross-origin
		// (fetch/blob), which <img> alone never needed. Without ACAO the
		// photo-page Download fell back to opening a tab.
		await next()
		c.header('Access-Control-Allow-Origin', '*')
	})

	.onError(withOnError())
	.notFound(withNotFound())

	.get(
		'/',
		describeRoute({
			tags: ['Images'],
			summary: 'Service status',
			description: 'Liveness probe. Always `{ service: "img", status: "ok" }`.',
			responses: { 200: json(ServiceStatus, 'The worker is up') },
		}),
		(c) => c.json({ service: 'img', status: 'ok' })
	)

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
//
// Registered BEFORE the `/:key{.+}` catch-all below: that route matches every path and
// always returns a Response (the 1x1 transparent PNG fallback when nothing is
// stored), so anything declared after it is unreachable. The spec is still complete —
// `openAPIRouteHandler` walks `app.routes` at request time, after the catch-all has
// been registered.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare img',
					version: '1.0.0',
					description: [
						'Image hosting for recflare, a private-server reimplementation of the Rec Room',
						'backend. Serves every image the client renders — profile photos, room thumbnails,',
						'club banners and the photo feed — out of the Firestore blob store, with',
						'bundled static assets (`static/`) taking precedence over stored blobs and',
						'`/DefaultProfileImage.jpg` (now a neutral 1x1 white JPEG) as the default',
					'when a key is missing. Keys',
						'with an extension come from the `IMAGES` namespace; extensionless ones are',
						'`storage` uploads and come from the shared `CDN_ASSETS` namespace under its',
						'`image/` prefix. Optional center-crop and resize',
						'run through the Photon WASM codec; `?sig=p1` adds the `Content-Signature` header',
						'the client expects against `KEY:RSA:p1.rec.net` — a key-derived placeholder',
						'unless the `IMG_SIGNING_ENABLED` flag turns on real RSA-SHA1 signing.',
						'',
						'Note that this worker only serves bytes: the image metadata the client lists (the',
						'`SavedImage` records behind `/api/images/...`) lives in the `api` worker, which',
						'points at keys here.',
					].join('\n'),
				},
				servers: [{ url: 'https://img.recflare.net', description: 'Production' }],
			},
		})
	)
)

// Stream an image straight from the blob store by key, e.g.
// `GET /DefaultProfileImage.jpg`. The key may contain slashes for nested
// objects. Supports conditional requests via If-None-Match.
//
// When the client appends `?sig=p1`, the response body is RSA-SHA1 signed and
// the signature returned in a `Content-Signature` header. Signing requires the
// full body, so the blob is buffered.
app.get(
	'/:key{.+}',
	describeRoute({
		tags: ['Images'],
		summary: 'Serve an image by key',
		description: [
			'Serves the image stored under `key`, which may contain slashes for nested objects',
			'(e.g. `Base/Clearcut.jpg`). A bundled static asset always wins over a stored blob of',
			'the same key; when neither exists a generated 1x1 transparent PNG is served',
			'with a 200 rather than a 404, so the client never renders a broken image.',
			'',
			'Which blob-store namespace the key resolves in depends on its extension. A key with one (always',
			'the case for an `api` image upload) comes from `IMAGES`. A key WITHOUT one is',
			'a `storage` upload and comes from the shared `CDN_ASSETS` namespace under its',
			'`image/` prefix, so `/2028-06-01/<uuid>` here serves `image/2028-06-01/<uuid>`',
			'there.',
			'',
			'Responses carry `Cache-Control: public, max-age=31536000, immutable` — an uploaded',
			'image is never rewritten in place, a new image gets a new key.',
			'',
			'`?width`/`?height`/`?cropSquare=1` run the body through the Photon codec and',
			're-encode it — a PNG source stays PNG (alpha preserved), anything else becomes JPEG —',
			'with no `ETag` (the source etag no longer describes the body), and the',
			'`If-None-Match` precondition is skipped. An out-of-range or non-integer dimension is',
			'ignored and the original is served — never an error.',
			'',
			'Store item thumbnails (`avatar/<25-char>.png`) are served 256px wide when no size',
			'is requested — the grid tiles they render in are ~200px, and the 2048px originals',
			'are what made store grids crawl. An explicit size still wins.',
			'',
			'A `Range` is honoured (206) only on the untouched stream, which is the only response',
			'that advertises `Accept-Ranges`. A transform decodes the whole image and a real',
			'signature covers the whole body, so those serve the entire result and ignore the',
			'header. Where a range does apply, a `bytes=` request is never answered with a bare',
			'200: the `Content-Range` always states which bytes the body holds.',
		].join('\n'),
		parameters: [
			{
				name: 'key',
				in: 'path',
				required: true,
				description: 'Object key; may contain slashes. A key containing `..` is rejected (400).',
				schema: { type: 'string' },
			},
			{
				name: 'width',
				in: 'query',
				required: false,
				description: [
					'Output width. Only 128, 256, 512 or 1024 are honoured — any other value is',
					'ignored and the source served untouched. Given alone, height follows the aspect ratio.',
				].join(' '),
				schema: { type: 'integer', enum: [128, 256, 512, 1024], example: 512 },
			},
			{
				name: 'height',
				in: 'query',
				required: false,
				description:
					'Output height, same allowed set as `width`. Given alone, width follows the aspect ratio.',
				schema: { type: 'integer', enum: [128, 256, 512, 1024], example: 512 },
			},
			{
				name: 'cropSquare',
				in: 'query',
				required: false,
				description: [
					'`1` center-crops the source to a square before any resize. Used for the square',
					'profile/thumbnail slots. Any other value is ignored.',
				].join(' '),
				schema: { type: 'string', enum: ['1'] },
			},
			{
				name: 'sig',
				in: 'query',
				required: false,
				description: [
					'`p1` returns a `Content-Signature: key-id=KEY:RSA:p1.rec.net; data=<base64>`',
					'header. By default `data` is a PLACEHOLDER derived from the object key, not a',
					'real signature — the client requires the header to be present but does not',
					'verify it, and signing for real costs the streaming fast path. Set',
					'`IMG_SIGNING_ENABLED` for a true RSA-SHA1 signature over the bytes actually',
					'returned (i.e. the resized body when a transform applies); that also needs an',
					'`IMG_SIGNING_KEY`, without which the header is omitted entirely.',
				].join(' '),
				schema: { type: 'string', enum: ['p1'] },
			},
			{
				name: 'If-None-Match',
				in: 'header',
				required: false,
				description:
					'Conditional request against the stored blob etag. Ignored when a transform is requested.',
				schema: { type: 'string' },
			},
			{
				name: 'Range',
				in: 'header',
				required: false,
				description: [
					'A single byte range, resolved by the worker. Honoured with a 206 on the untouched',
					'stream only — ignored when a transform or a real signature applies, since both',
					'need the whole image. A `bytes=` value never yields a bare 200: the',
					'`Content-Range` names the bytes enclosed even where that is all of them.',
				].join(' '),
				schema: { type: 'string', example: 'bytes=0-1023' },
			},
		],
		responses: {
			200: imageBytes('The image bytes (or the 1x1 transparent PNG fallback)'),
			206: imageBytes('A byte range of the stored image, when the request carried a `Range`'),
			304: { description: 'If-None-Match matched the stored object etag; no body' },
			400: { description: 'The key contained `..`; no body' },
		},
	}),
	async (c) => edgeCached(c, async () => {
		const encodedKey = c.req.param('key')
		let key: string
		try {
			// Unity's image client percent-encodes nested separators (for example,
			// `store%2Fbackpack%2Ffood.png`). Hono or the runtime may already have
			// decoded them; decoding once here is safe in either case and lets the
			// static asset lookup use the same slash-separated key as direct requests.
			key = decodeURIComponent(encodedKey)
		} catch {
			return c.body(null, 400)
		}
		if (key.includes('..')) return c.body(null, 400)
		key = DEAD_ROOM_IMAGE_REMAP[key] ?? key

		// `?sig=p1` always answers with a Content-Signature header — the client needs
		// one to be there — but by default the value is a cheap placeholder derived
		// from the key rather than a real RSA-SHA1 signature over the body. See
		// stubSignature(); IMG_SIGNING_ENABLED switches back to real signing.
		const signing = resolveSigning(c.env, c.req.query('sig'), key)
		const transform = parseTransform(
			c.req.query('width'),
			c.req.query('height'),
			c.req.query('cropSquare')
		)
		// Store thumbnails asked for with no size get the 256px default (see
		// STORE_THUMBNAIL_KEY): the grid tiles they render in are ~200px, and the
		// 2048px originals are what made store grids crawl. An explicit size
		// still wins. Every path below uses the effective transform, so a
		// thumbnail is small whether it comes from static assets, the canonical
		// host, or the blob store.
		// Loading screens and announcement banners: see bannerTransform.
		// JPEG instead of the multi-MB PNG originals (announcements
		// same-dimension capped at 2048px, loading screens capped at
		// 1024px); loading screens still ignore an explicit ?width=.
		const effectiveTransform = bannerTransform(key, transform) ??
			(transform ??
			(STORE_THUMBNAIL_KEY.test(key) || PROFILE_THUMBNAIL_KEY.test(key)
				? { width: STORE_THUMBNAIL_WIDTH, height: undefined, cropSquare: false }
				: ROOM_THUMBNAIL_KEY.test(key) ||
					  key in BUNDLED_ROOM_IMAGES ||
					  (FLAT_CATALOG_KEY.test(key) && !FULL_SCREEN_KEY.test(key))
					? { width: ROOM_THUMBNAIL_WIDTH, height: undefined, cropSquare: false }
					: null))
		const forceJpeg =
			effectiveTransform !== null &&
			(BANNER_KEY.test(key) || PHOTO_KEY.test(key) ||
				key in BUNDLED_ROOM_IMAGES || /\.jpe?g$/i.test(key)) &&
			!STORE_THUMBNAIL_KEY.test(key)

		// Room catalog thumbnails are immutable upstream assets. Keep the small
		// recovered catalog set local so newly restored templates do not render as
		// transparent 1x1 placeholders when the shared image blob store lacks them.
		// Embedded model previews (base64 in code; see embedded-previews.ts).
		const embeddedPreview = EMBEDDED_PREVIEWS[key]
		if (embeddedPreview) {
			const bytes = Uint8Array.from(atob(embeddedPreview), (ch) => ch.charCodeAt(0))
			return serveStaticAsset(
				c.env,
				new Response(bytes, {
					headers: { 'content-type': /\.jpe?g$/i.test(key) ? 'image/jpeg' : 'image/png' },
				}),
				effectiveTransform,
				signing,
				forceJpeg
			)
		}

		const bundledRoomImage = BUNDLED_ROOM_IMAGES[key]
		if (bundledRoomImage) {
			const staticAsset = await c.env.ASSETS.fetch(
				new URL(`/${bundledRoomImage.path}`, c.req.url)
			)
			if (staticAsset.ok) {
				const headers = new Headers(staticAsset.headers)
				headers.set('content-type', bundledRoomImage.contentType)
				return serveStaticAsset(
					c.env,
					new Response(staticAsset.body, { headers }),
					effectiveTransform,
					signing,
					forceJpeg
				)
			}
		}

		// Prefer a bundled static asset when one exists for this key, before hitting
		// the blob store. This lets us ship canonical images (e.g. room thumbnails in
		// `static/`) that always win over whatever, if anything, is stored.
		//
		// Every bundled asset carries an extension, so an extensionless key — every
		// room thumbnail, which is a `storage` upload resolved into `CDN_ASSETS` —
		// can never match one: skip the assets subrequest for those instead of
		// paying it on every room-thumbnail request.
		const { binding, objectKey } = resolveObject(key)
		const mayBeStatic = !key.includes('/') || key.startsWith('store/') || key.startsWith('room-images/')
		if (binding === 'IMAGES' && mayBeStatic) {
			const staticAsset = await c.env.ASSETS.fetch(new URL(`/${key}`, c.req.url))
			if (staticAsset.ok) {
				return serveStaticAsset(c.env, staticAsset, effectiveTransform, signing, forceJpeg)
			}
		}

		// Recover original avatar/item PNGs from the canonical image host before
		// checking Firestore. Missing PNG keys must not accept its JPEG profile-image
		// placeholder; fetchCanonicalImage validates the extension/content type.
		const canonicalImage = await fetchCanonicalImage(c, key)
		if (canonicalImage) {
			// The recovery used to hand the stored bytes back untouched, so a
			// `?width=256` the client asked for was silently ignored and the grid
			// got 2048px images anyway. Run the requested (or default) transform
			// over the recovered bytes, exactly like the blob path below. A 304
			// carries no body, so it passes through untouched.
			if (canonicalImage.ok && needsBody(effectiveTransform, signing)) {
				const headers = new Headers(canonicalImage.headers)
				applyStubSignature(headers, signing)
				return finalizeImage(
					c.env,
					await canonicalImage.arrayBuffer(),
					headers,
					effectiveTransform,
					signing,
					forceJpeg
				)
			}
			return canonicalImage
		}

		// Conditional requests only make sense for the untransformed object: a
		// resized response carries no etag, so the client can never send a matching
		// one. Skip the precondition when a transform is requested.
		const ifNoneMatch = effectiveTransform ? undefined : c.req.header('if-none-match')?.replace(/"/g, '')

		// Serve a 1x1 transparent PNG when the key is in neither static assets nor
		// the blob store — an honest "no image" instead of a branded placeholder.
		// The old DefaultProfileImage.jpg fallback showed Flux Rec branding on
		// custom shirts and other items that simply have no image, which users
		// reported as placeholder spam. A transparent pixel is the neutral
		// stand-in: not invented art, just empty.
		const serveFallback = async () => {
				// 1x1 transparent PNG (67 bytes) — generated, not a branded asset.
				const transparentPng = new Uint8Array([
					137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
					0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
					0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5,
					0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
				])
				const headers = new Headers()
				headers.set('content-type', 'image/png')
				if (!effectiveTransform) headers.set('content-length', String(transparentPng.byteLength))
				// The fallback is a stand-in for a missing key, not the real object: never
				// cache it as immutable, or clients keep the wrong image for 30 days after
				// the real upload lands under this key.
				headers.set('cache-control', 'public, max-age=300')
				// Edge-only negative cache (see edgeCached): dead keys (1,133 of
				// 4,063 storefront thumbnails are bare hashes that resolve to
				// this 1x1) otherwise pay ASSETS + canonical + Firestore on
				// EVERY request, forever. Clients recheck after 300 seconds.
				headers.set('x-negative-cache', '60')
				applyStubSignature(headers, signing)
				// This 1×1 image is deliberately only a missing-object placeholder. Passing
				// it through Photon for the client's common `?width=256&sig=p1` request
				// fails in production and returns HTTP 500, leaving the Store card broken.
				// The signature stub is already present; return the valid PNG directly.
				if (signing.mode === 'rsa') {
					return finalizeImage(
						c.env,
						transparentPng.slice().buffer as ArrayBuffer,
						headers,
						null,
						signing
					)
				}
				return new Response(transparentPng, { status: 200, headers })
			}

		// Read the blob (and its metadata, which rides along with the bytes) in a
		// single blob-store round trip. The old code did a separate `headBlob` first
		// and then `getBlob` re-read the same metadata document, doubling the
		// Firestore reads on every cache miss. Every read is bounded by
		// BLOB_READ_TIMEOUT_MS: a stalled upstream answers with the missing-image
		// fallback instead of hanging the thumbnail.
		//
		// A `Range` still needs the object size up front to resolve against, so a
		// ranged read of the untouched stream keeps the metadata-first lookup.
		const rangeHeader = !needsBody(effectiveTransform, signing) ? c.req.header('range') : null

		let read: BlobRead | null
		let parsedRange: { offset: number; length: number } | null = null
		try {
			if (rangeHeader) {
				const meta = await withBlobTimeout(headBlob(c.env, binding, objectKey))
				if (!meta) return serveFallback()
				parsedRange = parseRangeHeader(rangeHeader, meta.size)
				read = await withBlobTimeout(
					getBlob(c.env, binding, objectKey, parsedRange ? { range: parsedRange } : undefined)
				)
			} else {
				read = await withBlobTimeout(getBlob(c.env, binding, objectKey))
			}
		} catch (e) {
			if (e instanceof BlobStoreNotConfiguredError) return serveFallback()
			if (e instanceof BlobReadTimeoutError) {
				// A timeout is transient, not proof that the image is missing. Returning
				// the successful 1x1 placeholder caused clients/CDN caches to keep a black
				// thumbnail after a brief blob-store stall. Let clients retry instead.
				const headers = new Headers({
					'cache-control': 'no-store',
					'retry-after': '1',
				})
				applyStubSignature(headers, signing)
				return new Response(null, { status: 503, headers })
			}
			throw e
		}
		if (!read) return serveFallback()

		// The deterministic etag replaces the R2 `httpEtag` the old code served: a
		// new upload under an existing key changes `updatedAt`, so conditional
		// requests keep working.
		const etag = await blobEtag(read)

		const headers = new Headers()
		headers.set('content-type', read.contentType)
		headers.set('etag', etag)
		headers.set('cache-control', CACHE_CONTROL)

		// Precondition matched (If-None-Match) → no body.
		if (ifNoneMatch !== undefined && ifNoneMatch === etag) {
			return new Response(null, { status: 304, headers })
		}

		// Set after the 304 above so both signing modes behave alike: the header only
		// ever rides a response that actually carries bytes.
		applyStubSignature(headers, signing)

		if (needsBody(effectiveTransform, signing)) {
			return finalizeImage(c.env, read.data, headers, effectiveTransform, signing, forceJpeg)
		}

		// A `Range` applies only to the untouched stream. Resizing decodes the whole
		// image and an RSA signature covers the whole body, so a ranged read there
		// would produce bytes that are not the range asked for — resolve the range
		// only when we are going to hand its bytes straight back. `parseRangeHeader`
		// turns every `bytes=` value into a concrete range (malformed or unsatisfiable
		// ones become the whole object), and such a request is always answered 206
		// with a `Content-Range`, never a bare 200.
		//
		// Only the untouched stream can honour a range, so only it advertises the fact.
		// The transformed and static-asset paths above serve the whole thing regardless,
		// which is the legal answer to a range you cannot honour — but claiming
		// `accept-ranges` there would invite a client to expect otherwise.
		headers.set('accept-ranges', 'bytes')
		if (parsedRange) {
			headers.set('content-length', String(parsedRange.length))
			headers.set(
				'content-range',
				`bytes ${parsedRange.offset}-${parsedRange.offset + parsedRange.length - 1}/${read.size}`
			)
			return new Response(read.data, { status: 206, headers })
		}

		return new Response(read.data, { headers })
	})
)

/**
 * Whole-response edge cache for GET /:key. A miss pays the blob-store read (a
 * Firestore round trip), the optional WASM resize and signing; a hit is one local
 * cache lookup. Only full 200 answers that are themselves cacheable are stored
 * (never a 503, a 304 or a ranged 206; missing images expire after 60 seconds), keyed by the full
 * URL so every width/sig variant caches separately. Watch/store thumbnails were
 * re-resized per isolate before (the in-memory resize cache holds 32 entries).
 */
async function edgeCached(c: Context<any>, produce: () => Promise<Response>): Promise<Response> {
	const req = c.req.raw
	if (req.method !== 'GET') return produce()
	// A Range request used to bypass the edge cache entirely, so any
	// client that ranges (or probes with one) paid the full Firestore
	// read + Photon re-encode on EVERY request. Serve ranges by slicing
	// the cached full response; only a cache miss falls through to
	// produce(), whose partial 206 must never be stored as the full body.
	const rangeHeader = req.headers.get('range')
	const cache = (caches as unknown as { default?: Cache }).default
	if (!cache) return produce()
	// Normalize the cache key: parameter order, `sig`, and bare-vs-explicit
	// default width used to be distinct entries, so the same thumbnail paid
	// the Firestore + Photon origin cost once per spelling per colo (measured
	// live: ?width=256&sig=p1 and ?sig=p1&width=256 were two ~2s misses).
	// The signature header is re-derived per request on a hit instead.
	const reqUrl = new URL(req.url)
	let keyPath = reqUrl.pathname.slice(1)
	try { keyPath = decodeURIComponent(keyPath) } catch { /* keep raw */ }
	keyPath = DEAD_ROOM_IMAGE_REMAP[keyPath] ?? keyPath
	const asked = parseTransform(
		reqUrl.searchParams.get('width') ?? undefined,
		reqUrl.searchParams.get('height') ?? undefined,
		reqUrl.searchParams.get('cropSquare') ?? undefined
	)
	const eff = bannerTransform(keyPath, asked) ??
		(asked ??
			(STORE_THUMBNAIL_KEY.test(keyPath) || PROFILE_THUMBNAIL_KEY.test(keyPath)
				? { width: STORE_THUMBNAIL_WIDTH, height: undefined, cropSquare: false }
				: ROOM_THUMBNAIL_KEY.test(keyPath) ||
					  keyPath in BUNDLED_ROOM_IMAGES ||
					  (FLAT_CATALOG_KEY.test(keyPath) && !FULL_SCREEN_KEY.test(keyPath))
					? { width: ROOM_THUMBNAIL_WIDTH, height: undefined, cropSquare: false }
					: null))
	const keyUrl = new URL(req.url)
	keyUrl.search = ''
	keyUrl.searchParams.set('cv', String(CACHE_VERSION))
	if (eff?.width) keyUrl.searchParams.set('w', String(eff.width))
	if (eff?.height) keyUrl.searchParams.set('h', String(eff.height))
	if (eff?.cropSquare) keyUrl.searchParams.set('crop', '1')
	keyUrl.searchParams.set('__imageCacheVersion', '2')
	// Signing mode changes the header, not the URL: without this, toggling
	// IMG_SIGNING_ENABLED would keep serving the cached placeholder signature
	// (edge cache survives deploys). Lane B guard, kept on main's key.
	if (reqUrl.searchParams.get('sig') === 'p1' && c.env?.IMG_SIGNING_ENABLED === true) {
		keyUrl.searchParams.set('__rsa', '1')
	}
	const key = new Request(keyUrl.toString(), { method: 'GET' })
	const wantsSig = reqUrl.searchParams.get('sig') === 'p1'
	const fixSignature = (res: Response): Response => {
		const headers = new Headers(res.headers)
		headers.delete('x-negative-cache')
		// Real RSA signing (IMG_SIGNING_ENABLED) signs the exact bytes; never
		// overwrite that with the stub. The stub is a pure function of the key.
		if (c.env?.IMG_SIGNING_ENABLED === true) return new Response(res.body, { status: res.status, headers })
		if (wantsSig) headers.set('content-signature', signatureHeader(stubSignature(keyPath)))
		else headers.delete('content-signature')
		return new Response(res.body, { status: res.status, headers })
	}
	try {
		const hit = await cache.match(key)
		if (hit) {
			const inm = req.headers.get('if-none-match')?.replace(/"/g, '')
			const etag = hit.headers.get('etag')?.replace(/"/g, '')
			if (inm && etag && inm === etag) return new Response(null, { status: 304, headers: hit.headers })
			// A missing object may be cached for only 300 seconds, never immutable
			// (60s made every repeat open re-hit the Worker for known-missing thumbs;
			// 300s bounds new-upload invisibility to 5 min).
			if (hit.headers.get('x-negative-cache')) {
				const headers = new Headers(hit.headers)
				headers.set('cache-control', 'public, max-age=300')
				return fixSignature(new Response(hit.body, { status: hit.status, headers }))
			}
			if (rangeHeader) {
				const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
				if (m && (m[1] !== '' || m[2] !== '')) {
					const body = new Uint8Array(await hit.arrayBuffer())
					const start = m[1] === '' ? Math.max(0, body.byteLength - Number(m[2])) : Number(m[1])
					const end =
						m[1] === '' || m[2] === ''
							? body.byteLength - 1
							: Math.min(Number(m[2]), body.byteLength - 1)
					if (start <= end && start < body.byteLength) {
						const headers = new Headers(hit.headers)
						headers.set('accept-ranges', 'bytes')
						headers.set('content-length', String(end - start + 1))
						headers.set('content-range', `bytes ${start}-${end}/${body.byteLength}`)
						return fixSignature(
							new Response(body.subarray(start, end + 1), { status: 206, headers })
						)
					}
				}
			}
			return fixSignature(hit)
		}
	} catch {
		// cache unavailable: serve normally
	}
	// Cache miss with a Range: produce() answers the partial/transformed
	// response exactly as before, but it is not stored — a 206 slice
	// cached under the full-body key would poison later plain GETs.
	if (rangeHeader) return fixSignature(await produce())
	const res = await produce()
	const cc = res.headers.get('cache-control') ?? ''
	const negativeTtl = res.headers.get('x-negative-cache')
	if (res.status === 200 && (/max-age=\d/.test(cc) && !/no-store|private/.test(cc) || negativeTtl)) {
		try {
			const stored = res.clone()
			const headers = new Headers(stored.headers)
			if (negativeTtl) headers.set('cache-control', `public, max-age=${negativeTtl}`)
			// Synthesize a stable etag for transformed/static responses that
			// carry none, so client revalidation can answer 304 at the edge
			// instead of re-downloading the whole image.
			if (!headers.get('etag')) {
				const digest = await crypto.subtle.digest('SHA-256', await stored.clone().arrayBuffer())
				headers.set('etag', `"${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}"`)
			}
			c.executionCtx.waitUntil(cache.put(key, new Response(stored.body, { status: stored.status, headers })))
		} catch {
			// no execution context (tests)
		}
	}
	return fixSignature(res)
}

export default app

// Deploy trigger for perf swarm 634324b (workflow_dispatch unavailable via connector).
