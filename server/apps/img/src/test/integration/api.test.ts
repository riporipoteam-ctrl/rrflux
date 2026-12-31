import { PhotonImage } from '@cf-wasm/photon'
import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { putBlob } from '@repo/blob-store'

import app from '../../img.app'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

/** Decode a JPEG and read back its pixel dimensions. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } {
	const img = PhotonImage.new_from_byteslice(bytes)
	try {
		return { width: img.get_width(), height: img.get_height() }
	} finally {
		img.free()
	}
}

// A tiny valid JPEG magic-number blob — enough to assert round-tripping.
const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Public half (SPKI DER, base64) of the dev IMG_SIGNING_KEY in wrangler.jsonc —
// used to verify the Content-Signature header.
const PUBLIC_SPKI_B64 =
	'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA1EIcBzPCvOFRy3WYuG8ICaRyr/OpotABJBpiMq2zcZHsSPXQw7NC+N082JDqYLy627oB9qJ+wC3idtbzFTANLkIYIEWMWJC9hjWl56vBVXOIroji2+lOpR4hV9JRdgmJfBYXmJPtHRP4GAl8np9xcnZpbMJdauR+HIJiQT3QHc2RomLXWCUfOb564cW8Ks7CLlmXPWf4M77DufHhY+788uWq6bI0+QSJ1qrUi3gaou0HPj7YPTl7pUTwX4VOmHKN5Nw+/jB9f2JNpRKp9niylCVUgdHnmHz5iqMW86HRf7EJcalSyYn7cC6b1ng9GPYryybipZ7QuTgl52qu2GQDaQIDAQAB'

// A blob-store-only key that has no matching file in `static/`, so it exercises
// the blob path rather than a static asset.
const BLOB_KEY = 'user-photo.jpg'

// An extensionless name, as returned by the `storage` worker for a FileType 3
// upload — served from the `CDN_ASSETS` namespace under `image/`, not `IMAGES`.
const CDN_NAME = '2028-06-01/12345-67890-12345'

/**
 * Fetch with real signing turned OFF — the deployed default. `vitest.config.ts`
 * binds `IMG_SIGNING_ENABLED` on so the RSA path stays covered, so the placeholder
 * path has to drive the app directly with an overridden env.
 */
async function unsignedFetch(url: string): Promise<Response> {
	const ctx = createExecutionContext()
	const res = await app.fetch(new Request(url), { ...env, IMG_SIGNING_ENABLED: false }, ctx)
	await waitOnExecutionContext(ctx)
	return res
}

beforeEach(async () => {
	// Wipe the fake Firestore between tests so every test seeds its own hermetic
	// state, then seed the keys the suite reads through the blob store.
	await env.FIRESTORE_TEST_BACKEND!.fetch('https://firestore.test/__reset', { method: 'POST' })
	await putBlob(env, 'IMAGES', BLOB_KEY, IMAGE_BYTES.buffer, { contentType: 'image/jpeg' })
	await putBlob(env, 'CDN_ASSETS', `image/${CDN_NAME}`, IMAGE_BYTES.buffer, {
		contentType: 'image/jpeg',
	})
	// Seed a blob under a key that ALSO exists in `static/` to prove static wins.
	await putBlob(env, 'IMAGES', '3DCharades.jpg', IMAGE_BYTES.buffer, {
		contentType: 'image/jpeg',
	})
})

describe('img endpoints', () => {
	it('briefly caches public missing placeholders on misses and hits', async () => {
		for (let i = 0; i < 2; i++) {
			const res = await unsignedFetch(`${ORIGIN}/perf-missing/placeholder.png?sig=p1`)
			expect(res.status).toBe(200)
			expect(res.headers.get('cache-control')).toBe('public, max-age=300')
			expect(res.headers.get('x-negative-cache')).toBeNull()
			expect(res.headers.get('content-signature')).toBeTruthy()
			expect(new Uint8Array(await res.arrayBuffer())).toHaveLength(67)
		}
	})

	it('recovers an exact-ID dead store thumbnail from its verified target', async () => {
		const target = 'avatar/03o3a54ctosrg7imcnpivpinq.png'
		const asset = await env.ASSETS.fetch(`${ORIGIN}/store-backpack-camera.png`)
		const storedPng = new Uint8Array(await asset.arrayBuffer())
		await putBlob(env, 'IMAGES', target, storedPng.buffer, { contentType: 'image/png' })
		const mockFetch = vi.fn(async () => new Response(null, { status: 404 }))
		vi.stubGlobal('fetch', mockFetch)
		try {
			const res = await unsignedFetch(`${ORIGIN}/egsz5bap153w61sfwpsx9tgjw.png`)
			expect(res.status).toBe(200)
			expect(jpegSize(new Uint8Array(await res.arrayBuffer())).width).toBe(256)
			if (mockFetch.mock.calls.length) {
				expect(String((mockFetch.mock.calls[0] as unknown as [Request])[0].url)).toContain(`/${target}`)
			}
		} finally { vi.unstubAllGlobals() }
	})

	it('GET / reports service status', async () => {
		const res = await SELF.fetch(`${ORIGIN}/`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ service: 'img', status: 'ok' })
	})

	it('streams an image stored in the blob store with its content type', async () => {
		const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES)
	})

	it('round-trips an upload through the blob store with its content type', async () => {
		// A putBlob-seeded key served back through the worker, bytes and content
		// type intact — the full seed → GET path in one test.
		const key = 'round-trip/seeded-in-test.jpg'
		await putBlob(env, 'IMAGES', key, IMAGE_BYTES.buffer, { contentType: 'image/jpeg' })

		const res = await SELF.fetch(`${ORIGIN}/${key}`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES)
	})

	// Real images use the CDN's 30-day immutable cache, while a missing-key
	// fallback expires quickly so a later uploaded thumbnail is not hidden.
	it('caches real images and briefly caches missing-image fallbacks', async () => {
		const CACHE_CONTROL = `public, max-age=${86400 * 30}, immutable`

		// The stored object and a static asset.
		for (const path of [`/${BLOB_KEY}`, `/${CDN_NAME}`]) {
			const res = await SELF.fetch(`${ORIGIN}${path}`)
			expect(res.status, path).toBe(200)
			expect(res.headers.get('cache-control'), path).toBe(CACHE_CONTROL)
		}
		const fallback = await SELF.fetch(`${ORIGIN}/does-not-exist-anywhere.jpg`)
		expect(fallback.status).toBe(200)
		expect(fallback.headers.get('cache-control')).toBe('public, max-age=300')
		expect(fallback.headers.get('cache-control')).not.toContain('immutable')

		// And the transformed variant, which is rebuilt rather than streamed. Uses a real
		// (decodable) JPEG, since a resize has to actually run for this path to be reached.
		const resized = await SELF.fetch(`${ORIGIN}/3DCharades.jpg?width=128`)
		expect(resized.status).toBe(200)
		expect(resized.headers.get('cache-control')).toBe(CACHE_CONTROL)
	})

	it('serves the missing-thumbnail fallback for signed resize requests', async () => {
		const res = await SELF.fetch(`${ORIGIN}/missing-store-item.png?width=256&sig=p1`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/png')
		expect(res.headers.get('content-signature')).toBeTruthy()
		expect(new Uint8Array(await res.arrayBuffer())).toHaveLength(67)
	})

	it('serves bundled thumbnails when the client percent-encodes nested path separators', async () => {
		const res = await SELF.fetch(
			`${ORIGIN}/store%2Fbackpack%2Ffood.png?width=256&sig=p1`
		)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/png')
		expect(res.headers.get('content-signature')).toBeTruthy()
		const bytes = new Uint8Array(await res.arrayBuffer())
		expect([...bytes.slice(0, PNG_MAGIC.length)]).toEqual([...PNG_MAGIC])
		expect(bytes.length).toBeGreaterThan(67)
	})

	it('serves flat bundled store thumbnails without encoded path separators', async () => {
		for (const key of ['food', 'potion', 'unique-box-5']) {
			const res = await SELF.fetch(`${ORIGIN}/store-backpack-${key}-v2.png?width=256&sig=p1`)
			expect(res.status, key).toBe(200)
			expect(res.headers.get('content-type'), key).toBe('image/png')
			expect(res.headers.get('content-signature'), key).toBeTruthy()
			const bytes = new Uint8Array(await res.arrayBuffer())
			expect([...bytes.slice(0, PNG_MAGIC.length)], key).toEqual([...PNG_MAGIC])
			expect(bytes.length, key).toBeGreaterThan(67)
		}
	})

	it('recovers a valid avatar PNG from the canonical image host and honours the resize', async () => {
		// A real decodable PNG (the bundled default profile picture, 600x600) as
		// the canonical body: the recovered bytes run through the requested
		// transform like every other path, instead of being handed back at full
		// size — that bypass is what kept store grids on 2048px thumbnails.
		const pfp = await SELF.fetch(`${ORIGIN}/DefaultPFP.png`)
		const imageBytes = new Uint8Array(await pfp.arrayBuffer())
		expect(imageBytes.length).toBeGreaterThan(67)
		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const request = input instanceof Request ? input : new Request(input)
			const requestUrl = new URL(request.url)
			expect(requestUrl.host).toBe('img.recflare.net')
			expect(requestUrl.pathname).toBe('/avatar/recovered-thumbnail.png')
			return new Response(imageBytes, {
				status: 200,
				headers: { 'content-type': 'image/png', 'content-length': String(imageBytes.length) },
			})
		})
		vi.stubGlobal('fetch', mockFetch)

		try {
			const res = await unsignedFetch(
				`${ORIGIN}/avatar/recovered-thumbnail.png?width=128&sig=p1`
			)
			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('image/png')
			expect(jpegSize(new Uint8Array(await res.arrayBuffer())).width).toBe(128)
			expect(mockFetch).toHaveBeenCalledTimes(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('does not recurse into itself when the request already uses the canonical image host', async () => {
		const mockFetch = vi.fn()
		vi.stubGlobal('fetch', mockFetch)
		try {
			const res = await unsignedFetch(
				'https://img.recflare.net/avatar/missing-store-thumbnail.png?width=256&sig=p1'
			)
			expect(res.status).toBe(200)
			expect(new Uint8Array(await res.arrayBuffer())).toHaveLength(67)
			expect(mockFetch).not.toHaveBeenCalled()
		} finally {
			vi.unstubAllGlobals()
		}
	})

	// Store grids ask for thumbnails bare: a 2048px PNG per ~200px tile is what
	// made them crawl. The default is 256px wide — an explicit size still wins.
	it('serves store item thumbnails at 256px wide when no size is requested', async () => {
		const key = 'avatar/aaaaaaaaaaaaaaaaaaaaaaaaa.png'
		const pfp = await SELF.fetch(`${ORIGIN}/DefaultPFP.png`)
		const sourceBytes = new Uint8Array(await pfp.arrayBuffer())
		expect(jpegSize(sourceBytes).width).toBe(600)
		await putBlob(env, 'IMAGES', key, sourceBytes.buffer, { contentType: 'image/png' })
		// The canonical host has no such key: answer 404 so the test reads the
		// seeded blob instead of waiting on a real upstream fetch.
		const mockFetch = vi.fn(async () => new Response(null, { status: 404 }))
		vi.stubGlobal('fetch', mockFetch)
		try {
			const res = await SELF.fetch(`${ORIGIN}/${key}`)
			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('image/png')
			const body = new Uint8Array(await res.arrayBuffer())
			expect(jpegSize(body).width).toBe(256)
			expect(body.length).toBeLessThan(sourceBytes.length)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('lets an explicit width win over the store thumbnail default', async () => {
		const key = 'avatar/bbbbbbbbbbbbbbbbbbbbbbbbb.png'
		const pfp = await SELF.fetch(`${ORIGIN}/DefaultPFP.png`)
		const sourceBytes = new Uint8Array(await pfp.arrayBuffer())
		await putBlob(env, 'IMAGES', key, sourceBytes.buffer, { contentType: 'image/png' })
		const mockFetch = vi.fn(async () => new Response(null, { status: 404 }))
		vi.stubGlobal('fetch', mockFetch)
		try {
			const res = await SELF.fetch(`${ORIGIN}/${key}?width=128`)
			expect(res.status).toBe(200)
			expect(jpegSize(new Uint8Array(await res.arrayBuffer())).width).toBe(128)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('serves backpack item thumbnails at 256px wide when no size is requested', async () => {
		// The Backpack Items tab renders the same ~200px tiles as the store
		// grid, so its consumable previews and versioned fallbacks get the
		// same 256px default instead of streaming in full-size.
		const pfp = await SELF.fetch(`${ORIGIN}/DefaultPFP.png`)
		const sourceBytes = new Uint8Array(await pfp.arrayBuffer())
		expect(jpegSize(sourceBytes).width).toBe(600)
		await putBlob(env, 'IMAGES', 'store/consumable-previews/test-item.png', sourceBytes.buffer, {
			contentType: 'image/png',
		})
		await putBlob(env, 'IMAGES', 'store-backpack-weapon-v2.png', sourceBytes.buffer, {
			contentType: 'image/png',
		})
		const mockFetch = vi.fn(async () => new Response(null, { status: 404 }))
		vi.stubGlobal('fetch', mockFetch)
		try {
			for (const key of [
				'store/consumable-previews/test-item.png',
				'store-backpack-weapon-v2.png',
			]) {
				const res = await SELF.fetch(`${ORIGIN}/${key}`)
				expect(res.status).toBe(200)
				expect(res.headers.get('content-type')).toBe('image/png')
				const body = new Uint8Array(await res.arrayBuffer())
				expect(jpegSize(body).width).toBe(256)
				expect(body.length).toBeLessThan(sourceBytes.length)
			}
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('ignores edge-cache entries stored under the old unversioned key', async () => {
		// Pre-fix entries were cached under the bare request URL. Seed one
		// with junk bytes: the versioned key must miss it and serve the real
		// thumbnail instead of the stale bytes.
		const key = 'avatar/ccccccccccccccccccccccccc.png'
		const pfp = await SELF.fetch(`${ORIGIN}/DefaultPFP.png`)
		const sourceBytes = new Uint8Array(await pfp.arrayBuffer())
		await putBlob(env, 'IMAGES', key, sourceBytes.buffer, { contentType: 'image/png' })
		const mockFetch = vi.fn(async () => new Response(null, { status: 404 }))
		vi.stubGlobal('fetch', mockFetch)
		try {
			await caches.default.put(
				new Request(`${ORIGIN}/${key}`),
				new Response(new Uint8Array([1, 2, 3, 4]), {
					headers: { 'content-type': 'image/png' },
				})
			)
			const res = await SELF.fetch(`${ORIGIN}/${key}`)
			expect(res.status).toBe(200)
			const body = new Uint8Array(await res.arrayBuffer())
			expect(jpegSize(body).width).toBe(256)
			expect(body.length).toBeGreaterThan(67)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('rejects the canonical JPEG placeholder for missing 2025 store PNGs', async () => {
		const mockFetch = vi.fn(async () =>
			new Response(new Uint8Array(3_988), {
				status: 200,
				headers: { 'content-type': 'image/jpeg', 'content-length': '3988' },
			})
		)
		vi.stubGlobal('fetch', mockFetch)

		try {
			for (const key of [
				'5h9ul7otj4auhcbdvtdl2velt.png',
				'evdt42n8s2y5vjf5s10ky2esv.png',
			]) {
				const res = await unsignedFetch(`${ORIGIN}/${key}?width=128&sig=p1`)
				expect(res.status, key).toBe(200)
				expect(res.headers.get('content-type'), key).toBe('image/png')
				expect(new Uint8Array(await res.arrayBuffer()), key).toHaveLength(67)
			}
			expect(mockFetch).toHaveBeenCalledTimes(2)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('falls through to a stored item PNG when the canonical host returns its JPEG placeholder', async () => {
		const key = '5h9ul7otj4auhcbdvtdl2velt.png'
		const storedPng = new Uint8Array([...PNG_MAGIC, 1, 2, 3, 4])
		await putBlob(env, 'IMAGES', key, storedPng.buffer, { contentType: 'image/png' })
		const mockFetch = vi.fn(async () =>
			new Response(new Uint8Array(3_988), {
				status: 200,
				headers: { 'content-type': 'image/jpeg', 'content-length': '3988' },
			})
		)
		vi.stubGlobal('fetch', mockFetch)

		try {
			const res = await unsignedFetch(`${ORIGIN}/${key}`)
			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('image/png')
			expect(new Uint8Array(await res.arrayBuffer())).toEqual(storedPng)
			// 0 when an earlier test already cached this key as an upstream miss (1 h miss cache).
			expect(mockFetch.mock.calls.length).toBeLessThanOrEqual(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('serves an extensionless key from the CDN_ASSETS namespace under image/', async () => {
		const res = await SELF.fetch(`${ORIGIN}/${CDN_NAME}`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES)
	})

	it('does not look for an extensionless key in the IMAGES namespace', async () => {
		// Same bare name seeded into `IMAGES` instead: extensionless keys only
		// ever resolve against `CDN_ASSETS`, so this falls through to the default.
		await putBlob(env, 'IMAGES', '2028-06-02/only-in-img', IMAGE_BYTES.buffer)
		const res = await SELF.fetch(`${ORIGIN}/2028-06-02/only-in-img`)
		expect(res.status).toBe(200)
		const body = new Uint8Array(await res.arrayBuffer())
		expect(body.length).toBeGreaterThan(IMAGE_BYTES.length)
	})

	it('resizes an extensionless cdn image', async () => {
		// Exercises the transform path against the CDN_ASSETS namespace, not just the
		// stream-through. Needs a decodable JPEG, so reuse a bundled static asset's
		// bytes.
		const real = await (await SELF.fetch(`${ORIGIN}/3DCharades.jpg`)).arrayBuffer()
		await putBlob(env, 'CDN_ASSETS', 'image/2028-06-03/real-photo', real, {
			contentType: 'image/jpeg',
		})

		const res = await SELF.fetch(`${ORIGIN}/2028-06-03/real-photo?width=128`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		expect(res.headers.get('etag')).toBeNull()
		expect(jpegSize(new Uint8Array(await res.arrayBuffer())).width).toBe(128)
	})

	it('serves a static asset in preference to a stored blob of the same key', async () => {
		const res = await SELF.fetch(`${ORIGIN}/3DCharades.jpg`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toMatch(/^image\/jpeg/)
		// The bundled static JPEG, not the tiny IMAGE_BYTES stub seeded into the
		// blob store.
		const body = new Uint8Array(await res.arrayBuffer())
		expect(body.length).toBeGreaterThan(IMAGE_BYTES.length)
		expect(body[0]).toBe(0xff)
		expect(body[1]).toBe(0xd8)
	})

	it('serves a seeded nested image key', async () => {
		const key = 'Base/Clearcut.jpg'
		await putBlob(env, 'IMAGES', key, IMAGE_BYTES.buffer, { contentType: 'image/jpeg' })
		const res = await SELF.fetch(`${ORIGIN}/${key}`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toMatch(/^image\/jpeg/)
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES)
	})

	it('serves an unseeded bundled static image', async () => {
		const res = await SELF.fetch(`${ORIGIN}/Clearcut.jpg`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toMatch(/^image\/jpeg/)
		const body = new Uint8Array(await res.arrayBuffer())
		expect(body.length).toBeGreaterThan(IMAGE_BYTES.length)
		expect(body[0]).toBe(0xff)
		expect(body[1]).toBe(0xd8)
	})

	it('serves the bundled 2025 backpack thumbnail fallbacks as real PNGs', async () => {
		const keys = [
			'store/backpack/food.png',
			'store/backpack/potion.png',
			'store/backpack/consumable.png',
			'store/backpack/weapon.png',
			'store/backpack/camera.png',
			'store/backpack/maker-pen.png',
			'store/backpack/equipment.png',
			'store/backpack/gift-box.png',
			...Array.from({ length: 6 }, (_, stars) => `store/backpack/unique-box-${stars}.png`),
		]

		for (const key of keys) {
			const res = await SELF.fetch(`${ORIGIN}/${key}`)
			expect(res.status, key).toBe(200)
			expect(res.headers.get('content-type'), key).toMatch(/^image\/png/)
			const bytes = new Uint8Array(await res.arrayBuffer())
			expect(bytes.length, key).toBeGreaterThan(1000)
			expect(bytes.slice(0, 8), key).toEqual(PNG_MAGIC)
		}

		const transformed = await unsignedFetch(`${ORIGIN}/store/backpack/potion.png?width=128&sig=p1`)
		expect(transformed.status).toBe(200)
		expect(transformed.headers.get('content-type')).toBe('image/png')
		expect(transformed.headers.get('content-signature')).toBeTruthy()
		const image = PhotonImage.new_from_byteslice(new Uint8Array(await transformed.arrayBuffer()))
		try {
			expect(image.get_width()).toBe(128)
		} finally {
			image.free()
		}
	})

	it('serves the bundled 2026 consumable model previews as real PNGs', async () => {
		for (const key of [
			'store/consumable-previews/root-beer-ko-cola.png',
			'store/consumable-previews/assorted-donuts.png',
		]) {
			const res = await SELF.fetch(`${ORIGIN}/${key}`)
			expect(res.status, key).toBe(200)
			expect(res.headers.get('content-type'), key).toMatch(/^image\/png/)
			const bytes = new Uint8Array(await res.arrayBuffer())
			expect(bytes.length, key).toBeGreaterThan(1000)
			expect(bytes.slice(0, 8), key).toEqual(PNG_MAGIC)
		}
	})

	it('returns 304 when If-None-Match matches the etag', async () => {
		const first = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`)
		const etag = first.headers.get('etag')
		expect(etag).toBeTruthy()
		const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`, {
			headers: { 'If-None-Match': etag! },
		})
		expect(res.status).toBe(304)
	})

	it('honors a Range request on the stored image with a 206', async () => {
		const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`, { headers: { Range: 'bytes=2-4' } })
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 2-4/8')
		expect(res.headers.get('accept-ranges')).toBe('bytes')
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES.slice(2, 5))
	})

	// parseRangeHeader turns every `bytes=` value — parseable or not — into a
	// concrete range (malformed or unsatisfiable ones become the whole object), and
	// such a request is always answered 206 with a Content-Range that states which
	// bytes the body holds. Handing that back as a bare 200 is the shape that
	// corrupts a chunked download — the client wrote a whole file where it expected
	// a slice — so every one of these still states what the body holds.
	it('never answers a bytes range with a whole-object 200', async () => {
		for (const range of ['bytes=100-200', 'bytes=abc', 'bytes=0-1,3-4', 'bytes=0-7']) {
			const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`, { headers: { Range: range } })
			expect(res.status, range).toBe(206)
			expect(res.headers.get('content-range'), range).toBe('bytes 0-7/8')
		}

		// A unit other than bytes must be ignored outright (RFC 9110), not answered with
		// a byte-denominated Content-Range.
		const other = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`, { headers: { Range: 'items=0-1' } })
		expect(other.status).toBe(200)
		expect(other.headers.get('content-range')).toBeNull()
	})

	// A resize decodes the whole image, so there is no meaningful slice of the source to
	// read — the range is ignored and the whole transformed result served, which is the
	// legal answer. What it must NOT do is claim a 206 over bytes it rebuilt. Runs against
	// the blob-store path (a decodable JPEG borrowed from `static/`), since that is the
	// one that has a range to suppress; the static-asset path is never handed one at all.
	it('ignores a Range when a transform rebuilds the body', async () => {
		const real = await (await SELF.fetch(`${ORIGIN}/3DCharades.jpg`)).arrayBuffer()
		await putBlob(env, 'IMAGES', 'ranged-transform.jpg', real, { contentType: 'image/jpeg' })

		const res = await SELF.fetch(`${ORIGIN}/ranged-transform.jpg?width=128`, {
			headers: { Range: 'bytes=0-9' },
		})
		expect(res.status).toBe(200)
		expect(res.headers.get('content-range')).toBeNull()
		expect(res.headers.get('accept-ranges')).toBeNull()
		expect(jpegSize(new Uint8Array(await res.arrayBuffer())).width).toBe(128)

		// Same for a real RSA signature, which covers the whole body (the test env binds
		// IMG_SIGNING_ENABLED on, so `?sig=p1` takes the signing path rather than the stub).
		const signed = await SELF.fetch(`${ORIGIN}/ranged-transform.jpg?sig=p1`, {
			headers: { Range: 'bytes=0-9' },
		})
		expect(signed.status).toBe(200)
		expect(signed.headers.get('content-range')).toBeNull()
		expect(signed.headers.get('content-signature')).toContain('key-id=KEY:RSA:p1.rec.net')
		expect(new Uint8Array(await signed.arrayBuffer()).byteLength).toBe(real.byteLength)
	})

	it('serves a neutral transparent-PNG fallback for a missing image', async () => {
		const res = await SELF.fetch(`${ORIGIN}/missing.png`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toMatch(/^image\/png/)
		expect(res.headers.get('cache-control')).toBe('public, max-age=300')
		const body = new Uint8Array(await res.arrayBuffer())
		// The blob-store miss falls through to a generated 1x1 transparent PNG —
		// an honest "no image", not a branded placeholder.
		expect(body.length).toBe(67)
		// PNG signature bytes.
		expect(body[0]).toBe(0x89)
		expect(body[1]).toBe(0x50)
		expect(body[2]).toBe(0x4e)
		expect(body[3]).toBe(0x47)
	})

	it('serves the default fallback when the blob store is not configured', async () => {
		// With FIRESTORE_TEST_BACKEND stripped (and no FIRESTORE_SA_JSON), every blob
		// operation throws BlobStoreNotConfiguredError. The read path catches it and
		// serves the default image rather than failing — the 503 mapping in the
		// blob-store docs applies to writes, and this worker only reads (see
		// img.app.ts serveFallback).
		const { FIRESTORE_TEST_BACKEND: _stripped, ...unconfigured } = env
		// BLOB_KEY is seeded and has no static file, so the blob-store lookup is the
		// path that runs — and it falls back to the default all the same.
		const res = await app.request(`/${BLOB_KEY}`, {}, unconfigured)
		expect(res.status).toBe(200)
		const body = new Uint8Array(await res.arrayBuffer())
		// Same neutral 1x1 transparent PNG fallback as a plain blob-store miss.
		const fallback = new Uint8Array(
			await (await SELF.fetch(`${ORIGIN}/missing.png`)).arrayBuffer()
		)
		expect(body).toEqual(fallback)
	})

	it('signs the missing-image fallback with ?sig=p1', async () => {
		const res = await SELF.fetch(`${ORIGIN}/missing.png?sig=p1`)
		expect(res.status).toBe(200)

		const header = res.headers.get('content-signature')
		expect(header).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; data=/)

		const signatureB64 = header!.split('data=')[1]
		const signature = Uint8Array.from(atob(signatureB64), (ch) => ch.charCodeAt(0))
		const body = new Uint8Array(await res.arrayBuffer())

		const publicKey = await crypto.subtle.importKey(
			'spki',
			Uint8Array.from(atob(PUBLIC_SPKI_B64), (ch) => ch.charCodeAt(0)),
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-1' },
			false,
			['verify']
		)
		const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, body)
		expect(ok).toBe(true)
	})

	it('signs the response with ?sig=p1 and the signature verifies', async () => {
		const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}?sig=p1`)
		expect(res.status).toBe(200)

		const header = res.headers.get('content-signature')
		expect(header).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; data=/)

		const signatureB64 = header!.split('data=')[1]
		const signature = Uint8Array.from(atob(signatureB64), (ch) => ch.charCodeAt(0))
		const body = new Uint8Array(await res.arrayBuffer())

		const publicKey = await crypto.subtle.importKey(
			'spki',
			Uint8Array.from(atob(PUBLIC_SPKI_B64), (ch) => ch.charCodeAt(0)),
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-1' },
			false,
			['verify']
		)
		const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, body)
		expect(ok).toBe(true)
	})

	it('does not sign without ?sig=p1', async () => {
		const res = await SELF.fetch(`${ORIGIN}/${BLOB_KEY}`)
		expect(res.headers.get('content-signature')).toBeNull()
	})

	it('returns a placeholder signature when IMG_SIGNING_ENABLED is off', async () => {
		// The deployed default (see wrangler.jsonc). The header must still be there —
		// the client requires it — but the value is derived from the key, so the body
		// is neither buffered nor hashed and streams straight out of the blob store.
		const res = await unsignedFetch(`${ORIGIN}/${BLOB_KEY}?sig=p1`)
		expect(res.status).toBe(200)

		const header = res.headers.get('content-signature')
		expect(header).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; data=/)
		// Same shape as a real RSA-2048 signature, so the client's parser sees no
		// difference between the two modes.
		const signature = Uint8Array.from(atob(header!.split('data=')[1]), (ch) => ch.charCodeAt(0))
		expect(signature.length).toBe(256)
		expect(signature.some((b) => b !== 0)).toBe(true)

		// Still on the streaming path: the source etag survives and the bytes are the
		// stored object, untouched.
		expect(res.headers.get('etag')).toBeTruthy()
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(IMAGE_BYTES)
	})

	it('derives the placeholder signature from the key, stably', async () => {
		const sigFor = async (path: string) =>
			(await unsignedFetch(`${ORIGIN}/${path}?sig=p1`)).headers.get('content-signature')

		// Stable for a key, so a cached response and a fresh one agree...
		expect(await sigFor(BLOB_KEY)).toBe(await sigFor(BLOB_KEY))
		// ...and distinct across keys, so it isn't a single hardcoded constant.
		expect(await sigFor(BLOB_KEY)).not.toBe(await sigFor(CDN_NAME))
	})

	it('signs the fallback and resized bodies with a placeholder too', async () => {
		// The fallback (missing key) and the transform path both go through
		// serveStaticAsset/finalizeImage — the header must survive both.
		const fallback = await unsignedFetch(`${ORIGIN}/missing.png?sig=p1`)
		expect(fallback.headers.get('content-signature')).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; /)

		const resized = await unsignedFetch(`${ORIGIN}/RecCenter.jpg?width=512&sig=p1`)
		expect(resized.headers.get('content-signature')).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; /)
		expect(jpegSize(new Uint8Array(await resized.arrayBuffer())).width).toBe(512)
	})

	it('resizes a static asset to ?width, preserving aspect ratio', async () => {
		const full = new Uint8Array(await (await SELF.fetch(`${ORIGIN}/RecCenter.jpg`)).arrayBuffer())
		const original = jpegSize(full)

		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?width=512`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		// Resized responses carry no etag (the source etag no longer describes them).
		expect(res.headers.get('etag')).toBeNull()

		const body = new Uint8Array(await res.arrayBuffer())
		const resized = jpegSize(body)
		expect(resized.width).toBe(512)
		// Height scales with the source aspect ratio (allow 1px rounding).
		expect(resized.height).toBeCloseTo(Math.round((original.height / original.width) * 512), -0.5)
	})

	it('serves a 4K sharecamera photo at full size on ?width=3840, tile size bare', async () => {
		// A real 3840x2160 JPEG, as the 4K client capture uploads it.
		const rgba = new Uint8Array(3840 * 2160 * 4)
		for (let i = 0; i < rgba.length; i += 4) {
			rgba[i] = 40
			rgba[i + 1] = 90
			rgba[i + 2] = 160
			rgba[i + 3] = 255
		}
		const src = new PhotonImage(rgba, 3840, 2160)
		const photo = src.get_bytes_jpeg(95)
		src.free()
		const key = 'sharecamera/2026-12-31/4k-photo.jpg'
		await putBlob(env, 'IMAGES', key, photo.buffer as ArrayBuffer, { contentType: 'image/jpeg' })

		// Bare fetch stays the 512px tile (Watch grids must not stream 4K).
		const tile = await unsignedFetch(`${ORIGIN}/${key}`)
		expect(jpegSize(new Uint8Array(await tile.arrayBuffer())).width).toBe(512)

		// Explicit full width serves the stored original byte-for-byte.
		const full = await unsignedFetch(`${ORIGIN}/${key}?width=3840`)
		expect(full.status).toBe(200)
		const fullBytes = new Uint8Array(await full.arrayBuffer())
		expect(fullBytes).toEqual(photo)
		expect(jpegSize(fullBytes)).toEqual({ width: 3840, height: 2160 })

		// An unlisted large width snaps up to 3840, not down to 2048.
		const snapped = await unsignedFetch(`${ORIGIN}/${key}?width=3000`)
		expect(new Uint8Array(await snapped.arrayBuffer())).toEqual(photo)

		// A mid-size explicit width still resizes (photo-quality re-encode).
		const mid = await unsignedFetch(`${ORIGIN}/${key}?width=1024`)
		expect(jpegSize(new Uint8Array(await mid.arrayBuffer())).width).toBe(1024)
	}, 30_000)

	it('serves announcement PNGs same-size JPEG and loading screens at 1024px JPEG', async () => {
		// Admin-published banner art: opaque PNG, 1600×900 like the live
		// announcement/loading uploads. Bare fetches used to return the raw
		// PNG for announcements/ keys (3.73 MB live). Announcements serve
		// JPEG at full dimensions; loading screens cap at 1024px wide (at
		// 2048px the live New Year screen was 912 KB and missed short room
		// loads, so players saw the client default instead).
		const rgba = new Uint8Array(1600 * 900 * 4)
		for (let i = 0; i < rgba.length; i += 4) {
			rgba[i] = (i / 4) % 251
			rgba[i + 1] = 90
			rgba[i + 2] = 160
			rgba[i + 3] = 255
		}
		const src = new PhotonImage(rgba, 1600, 900)
		const png = src.get_bytes()
		src.free()
		for (const [key, size] of [
			['announcements/2026-12-31/banner.png', { width: 1600, height: 900 }],
			['loading-screens/2026-12-31/banner.png', { width: 1024, height: 576 }],
		] as const) {
			await putBlob(env, 'IMAGES', key, png.buffer as ArrayBuffer, {
				contentType: 'image/png',
			})
			const bare = await unsignedFetch(`${ORIGIN}/${key}`)
			expect(bare.status).toBe(200)
			expect(bare.headers.get('content-type')).toBe('image/jpeg')
			const bareBytes = new Uint8Array(await bare.arrayBuffer())
			expect(jpegSize(bareBytes)).toEqual(size)
			expect(bareBytes.byteLength).toBeLessThan(png.byteLength)
		}
		// An explicit banner-slot width is honoured for announcements (and
		// still JPEG, never the 643 KB PNG a ?width=512 used to return).
		const slot = await unsignedFetch(
			`${ORIGIN}/announcements/2026-12-31/banner.png?width=512`
		)
		expect(slot.headers.get('content-type')).toBe('image/jpeg')
		expect(jpegSize(new Uint8Array(await slot.arrayBuffer())).width).toBe(512)
		// Loading screens still ignore a thumbnail width (blurry lesson) —
		// the 1024px cap applies whatever width was asked for.
		const loading = await unsignedFetch(
			`${ORIGIN}/loading-screens/2026-12-31/banner.png?width=512`
		)
		expect(jpegSize(new Uint8Array(await loading.arrayBuffer())).width).toBe(1024)
	}, 30_000)

	it('serves the bundled RecHolidayMarket holiday thumbnail as a real JPEG', async () => {
		// v88 Lane 2: RoomId 47's ImageName is RecHolidayMarket.jpg; it must
		// resolve from the bundled room-image map, not the 1x1 fallback.
		const res = await SELF.fetch(`${ORIGIN}/RecHolidayMarket.jpg?width=512`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')
		const size = jpegSize(new Uint8Array(await res.arrayBuffer()))
		expect(size.width).toBe(512)
		expect(size.height).toBe(256)
	})

	it('center-crops to a square and resizes with ?cropSquare=1&width', async () => {
		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?width=256&cropSquare=1`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/jpeg')

		const size = jpegSize(new Uint8Array(await res.arrayBuffer()))
		expect(size.width).toBe(256)
		expect(size.height).toBe(256)
	})

	it('keeps a PNG source as PNG when resizing, alpha intact', async () => {
		// A 64×64 RGBA PNG: left half opaque red, right half fully transparent. Built
		// through Photon so the bytes are a real PNG with an alpha channel.
		const side = 64
		const rgba = new Uint8Array(side * side * 4)
		for (let y = 0; y < side; y++) {
			for (let x = 0; x < side; x++) {
				const i = (y * side + x) * 4
				rgba[i] = 255
				rgba[i + 3] = x < side / 2 ? 255 : 0
			}
		}
		const src = new PhotonImage(rgba, side, side)
		const pngBytes = src.get_bytes()
		src.free()
		// Stored under a `.bin` name with a claimed PNG type, like a custom avatar item's
		// design; the codec must go by the bytes, not the name.
		await putBlob(env, 'IMAGES', 'avatar-item/2026-08-26/abc-design.bin', pngBytes.slice().buffer, {
			contentType: 'image/png',
		})

		const res = await SELF.fetch(`${ORIGIN}/avatar-item/2026-08-26/abc-design.bin?width=128`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/png')
		expect(res.headers.get('etag')).toBeNull()

		const out = PhotonImage.new_from_byteslice(new Uint8Array(await res.arrayBuffer()))
		try {
			expect(out.get_width()).toBe(128)
			const px = out.get_raw_pixels()
			const alphaAt = (x: number, y: number) => px[(y * 128 + x) * 4 + 3]
			// Deep inside each half, away from the Lanczos edge: opaque left, transparent right.
			expect(alphaAt(16, 64)).toBe(255)
			expect(alphaAt(112, 64)).toBe(0)
		} finally {
			out.free()
		}
	})

	it('crops to a square at native size with ?cropSquare=1 alone', async () => {
		const full = jpegSize(
			new Uint8Array(await (await SELF.fetch(`${ORIGIN}/RecCenter.jpg`)).arrayBuffer())
		)
		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?cropSquare=1`)
		expect(res.status).toBe(200)

		const size = jpegSize(new Uint8Array(await res.arrayBuffer()))
		expect(size.width).toBe(size.height)
		// The square's side is the shorter source dimension.
		expect(size.width).toBe(Math.min(full.width, full.height))
	})

	it('ignores an invalid ?width and serves the original', async () => {
		const full = new Uint8Array(await (await SELF.fetch(`${ORIGIN}/RecCenter.jpg`)).arrayBuffer())
		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?width=0`)
		expect(res.status).toBe(200)
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(full)
	})

	it('ignores a ?width outside the allowed sizes and serves the original', async () => {
		const full = new Uint8Array(await (await SELF.fetch(`${ORIGIN}/RecCenter.jpg`)).arrayBuffer())
		// 300 isn't one of 128/256/512/1024, so it's rejected and the source served.
		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?width=300`)
		expect(res.status).toBe(200)
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(full)
	})

	it('signs the resized body with ?width and ?sig=p1', async () => {
		const res = await SELF.fetch(`${ORIGIN}/RecCenter.jpg?width=512&sig=p1`)
		expect(res.status).toBe(200)
		expect(jpegSize(new Uint8Array(await res.clone().arrayBuffer())).width).toBe(512)

		const header = res.headers.get('content-signature')
		expect(header).toMatch(/^key-id=KEY:RSA:p1\.rec\.net; data=/)

		const signature = Uint8Array.from(atob(header!.split('data=')[1]), (ch) => ch.charCodeAt(0))
		const body = new Uint8Array(await res.arrayBuffer())

		const publicKey = await crypto.subtle.importKey(
			'spki',
			Uint8Array.from(atob(PUBLIC_SPKI_B64), (ch) => ch.charCodeAt(0)),
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-1' },
			false,
			['verify']
		)
		// The signature must verify over the RESIZED bytes the client receives.
		const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, body)
		expect(ok).toBe(true)
	})

	it('GET /openapi.json documents every route', async () => {
		const res = await SELF.fetch(`${ORIGIN}/openapi.json`)
		expect(res.status).toBe(200)
		const spec = (await res.json()) as {
			openapi: string
			paths: Record<string, Record<string, { summary?: string }>>
		}
		expect(spec.openapi).toMatch(/^3\.1/)

		// The spec route hides itself.
		expect(spec.paths['/openapi.json']).toBeUndefined()

		// Every route the worker serves is described. This is the drift guard: adding a
		// route without a describeRoute() block fails here rather than silently shipping
		// an incomplete spec. Hono's `:param` syntax becomes OpenAPI's `{param}`.
		const documented = new Set(
			Object.entries(spec.paths).flatMap(([path, ops]) =>
				Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`)
			)
		)
		expect([...documented].sort()).toEqual(['GET /', 'GET /{key}'])

		// Every operation carries a summary — a path present but undescribed is not
		// documentation.
		for (const ops of Object.values(spec.paths)) {
			for (const op of Object.values(ops)) expect(op.summary).toBeTruthy()
		}

		// Schemas must inline: a `$ref` here is a dangling reference (see openapi.ts).
		expect(JSON.stringify(spec).includes('"$ref"')).toBe(false)
	})
})
