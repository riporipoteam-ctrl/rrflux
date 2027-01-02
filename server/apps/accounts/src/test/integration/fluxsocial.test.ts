import { adminSecretsStore, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import '../../accounts.app'

import { hashPassword, SCHEMA_DDL } from '@repo/domain'

import { IMAGE_SCHEMA_DDL } from '@repo/domain'
import { FLUXSOCIAL_SCHEMA_DDL } from '../../fluxsocial-db'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

// Seed the account schema (for /fluxsocial/me lookups) plus the Flux Social
// tables (migration 0010) into the test D1.
beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create('test-signing-key')
	for (const stmt of SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of FLUXSOCIAL_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	// The image table (owned by the img worker) holds in-game photos; the
	// /fluxsocial/photos routes read it.
	for (const stmt of IMAGE_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	const insert = env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
	await env.DB.batch([
		insert.bind(
			JSON.stringify({
				accountId: 42,
				username: 'Player42',
				displayName: 'Player 42',
				profileImage: 'DefaultProfileImage.jpg',
			})
		),
	])
	// Two in-game photos: one owned by account 42, one by someone else.
	const insertPhoto = env.DB.prepare('INSERT OR IGNORE INTO image (data) VALUES (?1)')
	await env.DB.batch([
		insertPhoto.bind(
			JSON.stringify({
				Id: 101,
				ImageName: 'sharecamera/2026-12-11/photo101.jpg',
				PlayerId: 42,
				RoomId: 13,
				CreatedAt: '2026-12-11T10:00:00.000Z',
			})
		),
		insertPhoto.bind(
			JSON.stringify({
				Id: 102,
				ImageName: 'sharecamera/2026-12-11/photo102.jpg',
				PlayerId: 999,
				RoomId: 13,
				CreatedAt: '2026-12-11T10:05:00.000Z',
			})
		),
	])
})

// Mint a token the way the `auth` worker does, signing with the shared test key.
const TEST_SECRET = 'test-signing-key'

const bearer = async (sub = '42'): Promise<Record<string, string>> => {
	const b64 = (input: ArrayBuffer | string): string => {
		const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
		let binary = ''
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(
		JSON.stringify({ sub, exp: now + 3600 })
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	return { Authorization: `Bearer ${signingInput}.${b64(sig)}` }
}

const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
	method: 'POST',
	headers: { 'Content-Type': 'application/json', ...headers },
	body: JSON.stringify(body),
})

/** Mint a code in-game, then exchange it on the website — the full happy path. */
async function linkAccount(sub = '42'): Promise<{ token: string; accountId: number }> {
	const mintRes = await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
		method: 'POST',
		headers: await bearer(sub),
	})
	expect(mintRes.status).toBe(200)
	const { code } = (await mintRes.json()) as { code: string }
	const exchangeRes = await exports.default.fetch(
		`${ORIGIN}/fluxsocial/exchange`,
		postJson({ code })
	)
	expect(exchangeRes.status).toBe(200)
	const body = (await exchangeRes.json()) as { token: string; accountId: number }
	return { token: body.token, accountId: body.accountId }
}

describe('Flux Social pairing codes', () => {
	test('POST /account/me/fluxsocial/linkcode 401s without a token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
			method: 'POST',
		})
		expect(res.status).toBe(401)
	})

	test('mint returns a 6-digit code with a 600s expiry', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
			method: 'POST',
			headers: await bearer(),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as { code: string; expiresIn: number }
		expect(body.code).toMatch(/^\d{6}$/)
		expect(body.expiresIn).toBe(600)
	})

	test('minting again invalidates the previous code', async () => {
		const headers = await bearer()
		const first = (await (
			await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
				method: 'POST',
				headers,
			})
		).json()) as { code: string }
		await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
			method: 'POST',
			headers,
		})
		// The old code is dead — the exchange burns it as invalid.
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code: first.code })
		)
		expect(res.status).toBe(400)
	})

	test('exchange rejects a malformed code with 400', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code: 'not-a-code' })
		)
		expect(res.status).toBe(400)
	})

	test('exchange rejects an unknown code with 400', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code: '000000' })
		)
		expect(res.status).toBe(400)
	})

	test('exchange rejects an expired code with 410 and burns it', async () => {
		const headers = await bearer()
		const { code } = (await (
			await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
				method: 'POST',
				headers,
			})
		).json()) as { code: string }
		// Age the code past its TTL directly in D1.
		const past = Math.floor(Date.now() / 1000) - 3600
		await env.DB.prepare(`UPDATE flux_link_codes SET expires_at = ?1`).bind(past).run()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code })
		)
		expect(res.status).toBe(410)
		// Burned: a second attempt is 400 (unknown), not 410.
		const again = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code })
		)
		expect(again.status).toBe(400)
	})

	test('exchange is throttled per IP after 20 bad attempts', async () => {
		const ip = '203.0.113.99'
		for (let i = 0; i < 20; i++) {
			const res = await exports.default.fetch(
				`${ORIGIN}/fluxsocial/exchange`,
				postJson({ code: '000000' }, { 'CF-Connecting-IP': ip })
			)
			expect(res.status).toBe(400)
		}
		const throttled = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code: '000000' }, { 'CF-Connecting-IP': ip })
		)
		expect(throttled.status).toBe(429)
	})
})

describe('Flux Social website sessions', () => {
	test('full link flow: mint → exchange → me', async () => {
		const { token, accountId } = await linkAccount()
		expect(accountId).toBe(42)
		expect(typeof token).toBe('string')
		expect(token.length).toBeGreaterThan(32)
		// The raw code and raw token are never stored — only hashes.
		const codeRows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM flux_link_codes`)
			.first<{ n: number }>()
		expect(codeRows?.n).toBe(0)
		const meRes = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(meRes.status).toBe(200)
		const me = (await meRes.json()) as Record<string, unknown>
		expect(me).toMatchObject({
			accountId: 42,
			username: 'Player42',
			displayName: 'Player 42',
			privacy: { showProfile: true, showRooms: true, showPhotos: true, showInventions: true },
		})
	})

	test('a code is single-use', async () => {
		const headers = await bearer()
		const { code } = (await (
			await exports.default.fetch(`${ORIGIN}/account/me/fluxsocial/linkcode`, {
				method: 'POST',
				headers,
			})
		).json()) as { code: string }
		const first = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code })
		)
		expect(first.status).toBe(200)
		const second = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/exchange`,
			postJson({ code })
		)
		expect(second.status).toBe(400)
	})

	test('GET /fluxsocial/me 401s with a garbage token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: 'Bearer <redacted>' },
		})
		expect(res.status).toBe(401)
	})

	test('unlink revokes the session instantly (website token)', async () => {
		const { token } = await linkAccount()
		const unlinkRes = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/unlink`,
			postJson({}, { Authorization: `Bearer ${token}` })
		)
		expect(unlinkRes.status).toBe(200)
		const meRes = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(meRes.status).toBe(401)
	})

	test('unlink works with the game JWT too', async () => {
		const { token } = await linkAccount()
		const unlinkRes = await exports.default.fetch(`${ORIGIN}/fluxsocial/unlink`, {
			method: 'POST',
			headers: await bearer(),
		})
		expect(unlinkRes.status).toBe(200)
		const meRes = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(meRes.status).toBe(401)
	})

	test('relink replaces the session — the old token dies', async () => {
		const first = await linkAccount()
		const second = await linkAccount()
		expect(second.token).not.toBe(first.token)
		const oldMe = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${first.token}` },
		})
		expect(oldMe.status).toBe(401)
		const newMe = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${second.token}` },
		})
		expect(newMe.status).toBe(200)
	})

	test('unlink is idempotent', async () => {
		const headers = await bearer()
		for (let i = 0; i < 2; i++) {
			const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/unlink`, {
				method: 'POST',
				headers,
			})
			expect(res.status).toBe(200)
		}
	})
})

describe('Flux Social privacy', () => {
	test('defaults are all visible', async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/privacy`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			showProfile: true,
			showRooms: true,
			showPhotos: true,
			showInventions: true,
		})
	})

	test('partial update merges over current values', async () => {
		const { token } = await linkAccount()
		const headers = { Authorization: `Bearer ${token}` }
		const updateRes = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/privacy`,
			postJson({ showPhotos: false, showRooms: false }, headers)
		)
		expect(updateRes.status).toBe(200)
		expect(await updateRes.json()).toEqual({
			showProfile: true,
			showRooms: false,
			showPhotos: false,
			showInventions: true,
		})
		const readRes = await exports.default.fetch(`${ORIGIN}/fluxsocial/privacy`, { headers })
		expect(await readRes.json()).toEqual({
			showProfile: true,
			showRooms: false,
			showPhotos: false,
			showInventions: true,
		})
	})

	test('privacy is reachable with the game JWT as well', async () => {
		const headers = await bearer()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/privacy`, { headers })
		expect(res.status).toBe(200)
	})

	test('status reflects link state', async () => {
		const headers = await bearer()
		// Fresh account 43 has no session yet.
		const before = await exports.default.fetch(`${ORIGIN}/fluxsocial/status`, {
			headers: await bearer('43'),
		})
		expect(before.status).toBe(200)
		expect(((await before.json()) as { linked: boolean }).linked).toBe(false)
		await linkAccount()
		const after = await exports.default.fetch(`${ORIGIN}/fluxsocial/status`, { headers })
		expect((((await after.json()) as { linked: boolean }).linked)).toBe(true)
	})

	test('privacy endpoints 401 without any credential', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/privacy`)
		expect(res.status).toBe(401)
	})
})

describe('Flux Social photo visibility', () => {
	// The privacy block above sets showPhotos=false for account 42, which
	// makes GET /fluxsocial/photos return []. Reset it here.
	beforeAll(async () => {
		await exports.default.fetch(`${ORIGIN}/fluxsocial/privacy`, {
			...postJson({ showPhotos: true }, await bearer()),
			method: 'POST',
		})
	})

	test('GET /fluxsocial/photos returns the photo as private by default', async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos`, {
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(res.status).toBe(200)
		const { photos } = (await res.json()) as {
			photos: Array<{ imageId: number; visibility: string }>
		}
		expect(photos).toHaveLength(1)
		expect(photos[0].imageId).toBe(101)
		expect(photos[0].visibility).toBe('private')
	})

	test('PATCH sets a photo public and GET shows it', async () => {
		const { token } = await linkAccount()
		const headers = { Authorization: `Bearer ${token}` }
		const patch = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson({ visibility: 'public' }, headers),
			method: 'PATCH',
		})
		expect(patch.status).toBe(200)
		expect(await patch.json()).toEqual({ imageId: 101, visibility: 'public' })

		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos`, { headers })
		const { photos } = (await res.json()) as {
			photos: Array<{ imageId: number; visibility: string }>
		}
		expect(photos.find((p) => p.imageId === 101)?.visibility).toBe('public')

		// And back to private.
		const back = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson({ visibility: 'private' }, headers),
			method: 'PATCH',
		})
		expect(back.status).toBe(200)
		expect(((await back.json()) as { visibility: string }).visibility).toBe('private')
	})

	test('PATCH rejects anything but public/private with 400', async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson(
				{ visibility: 'everyone' },
				{ Authorization: `Bearer ${token}` }
			),
			method: 'PATCH',
		})
		expect(res.status).toBe(400)
	})

	test("PATCH 404s on a photo the caller doesn't own", async () => {
		const { token } = await linkAccount()
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/102`, {
			...postJson(
				{ visibility: 'public' },
				{ Authorization: `Bearer ${token}` }
			),
			method: 'PATCH',
		})
		expect(res.status).toBe(404)
	})

	test('PATCH works with the game JWT too', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson({ visibility: 'public' }, await bearer()),
			method: 'PATCH',
		})
		expect(res.status).toBe(200)
		// Leave it private again for the other tests.
		await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson({ visibility: 'private' }, await bearer()),
			method: 'PATCH',
		})
	})

	test('in-game Public toggle (Accessibility=1) is public on the website, with caption', async () => {
		// Photo 103: marked Public + caption in the camera, no website row.
		await env.DB.prepare('INSERT OR IGNORE INTO image (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					Id: 103,
					Type: 1,
					Accessibility: 1,
					ImageName: 'sharecamera/2026-12-11/photo103.jpg',
					Description: 'snow day',
					PlayerId: 42,
					RoomId: 13,
					CheerCount: 2,
					CreatedAt: '2026-12-11T11:00:00.000Z',
				})
			)
			.run()

		const pub = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/public/42`)
		expect(pub.status).toBe(200)
		const { photos } = (await pub.json()) as {
			photos: Array<Record<string, unknown>>
		}
		const card = photos.find((p) => p.imageId === 103)
		expect(card?.visibility).toBe('public')
		expect(card?.caption).toBe('snow day')
		expect(card?.fullUrl).toContain('?width=3840')
		expect(card?.thumbUrl).toContain('?width=512')
		// Private photo 101 never leaks into the public list.
		expect(photos.find((p) => p.imageId === 101)).toBeUndefined()

		const one = await exports.default.fetch(`${ORIGIN}/fluxsocial/photo/103`)
		expect(one.status).toBe(200)
		const { photo } = (await one.json()) as { photo: Record<string, unknown> }
		expect(photo.caption).toBe('snow day')
		expect(photo.roomId).toBe(13)

		const room = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/room/13`)
		expect(room.status).toBe(200)
		const roomPhotos = ((await room.json()) as { photos: Array<Record<string, unknown>> })
			.photos
		expect(roomPhotos.find((p) => p.imageId === 103)?.caption).toBe('snow day')
		expect(roomPhotos.find((p) => p.imageId === 101)).toBeUndefined()
		expect(roomPhotos.find((p) => p.imageId === 102)).toBeUndefined()
	})

	test('website make-private hides an in-game public photo and clears Accessibility', async () => {
		const { token } = await linkAccount()
		const headers = { Authorization: `Bearer ${token}` }
		const patch = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/103`, {
			...postJson({ visibility: 'private' }, headers),
			method: 'PATCH',
		})
		expect(patch.status).toBe(200)

		const pub = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/public/42`)
		const { photos } = (await pub.json()) as { photos: Array<{ imageId: number }> }
		expect(photos.find((p) => p.imageId === 103)).toBeUndefined()
		expect((await exports.default.fetch(`${ORIGIN}/fluxsocial/photo/103`)).status).toBe(404)

		const row = await env.DB.prepare(
			"SELECT json_extract(data, '$.Accessibility') AS a FROM image WHERE id = 103"
		).first<{ a: number }>()
		expect(row?.a).toBe(0)

		// Restore public for any later readers.
		await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/103`, {
			...postJson({ visibility: 'public' }, headers),
			method: 'PATCH',
		})
		const row2 = await env.DB.prepare(
			"SELECT json_extract(data, '$.Accessibility') AS a FROM image WHERE id = 103"
		).first<{ a: number }>()
		expect(row2?.a).toBe(1)
	})

	test('photos endpoints 401 without any credential', async () => {
		expect((await exports.default.fetch(`${ORIGIN}/fluxsocial/photos`)).status).toBe(401)
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/photos/101`, {
			...postJson({ visibility: 'public' }),
			method: 'PATCH',
		})
		expect(res.status).toBe(401)
	})
})

describe('POST /fluxsocial/link-credentials', () => {
	// A game account with a real password hash, like one created in-game.
	beforeAll(async () => {
		await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId: 43,
					username: 'Player43',
					displayName: 'Player 43',
					profileImage: 'avatar43.jpg',
					passwordHash: await hashPassword('hunter2hunter2'),
				})
			)
			.run()
	})

	test('correct username + password mints a website session', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/link-credentials`,
			postJson({ username: 'player43', password: 'hunter2hunter2' })
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			token: string
			accountId: number
			username: string
			profileImage: string
		}
		expect(body.accountId).toBe(43)
		expect(body.username).toBe('Player43')
		expect(body.profileImage).toBe('avatar43.jpg')
		// The session works on /me, which reports the role flags too.
		const me = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${body.token}` },
		})
		expect(me.status).toBe(200)
		const meBody = (await me.json()) as { isDeveloper: boolean; isModerator: boolean }
		expect(meBody.isDeveloper).toBe(false)
		expect(meBody.isModerator).toBe(false)
	})

	test('wrong password 401s', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/link-credentials`,
			postJson({ username: 'Player43', password: 'wrong-password' })
		)
		expect(res.status).toBe(401)
	})

	test('unknown username 401s (same as a wrong password)', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/link-credentials`,
			postJson({ username: 'NoSuchPlayer', password: 'hunter2hunter2' })
		)
		expect(res.status).toBe(401)
	})

	test('missing fields 400', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/link-credentials`,
			postJson({ username: 'Player43' })
		)
		expect(res.status).toBe(400)
	})
})

describe('POST /fluxsocial/shop/credit-tokens', () => {
	// A locally generated RSA keypair stands in for Google's securetoken keys;
	// the worker verifies against it via the FIREBASE_JWKS_JSON test override.
	let privateKey: CryptoKey

	const b64url = (input: ArrayBuffer | string): string => {
		const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
		let binary = ''
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}

	const grantToken = async (overrides: Record<string, unknown> = {}): Promise<string> => {
		const now = Math.floor(Date.now() / 1000)
		const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' }))
		const payload = b64url(
			JSON.stringify({
				iss: 'https://securetoken.google.com/flux-544a6',
				aud: 'flux-544a6',
				iat: now,
				exp: now + 600,
				sub: 'fluxrec:42',
				fluxGrant: {
					accountId: 42,
					tokens: 1000,
					packId: 'tokens1000',
					idempotencyKey: 'test-grant-1',
				},
				...overrides,
			})
		)
		const signature = await crypto.subtle.sign(
			'RSASSA-PKCS1-v1_5',
			privateKey,
			new TextEncoder().encode(`${header}.${payload}`)
		)
		return `${header}.${payload}.${b64url(signature)}`
	}

	beforeAll(async () => {
		const pair = (await crypto.subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify']
		)) as CryptoKeyPair
		privateKey = pair.privateKey
		const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<
			string,
			unknown
		>
		jwk.kid = 'test-kid'
		;(env as Record<string, unknown>).FIREBASE_JWKS_JSON = JSON.stringify({ keys: [jwk] })
	})

	test('a valid grant credits tokens through econ', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/credit-tokens`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${await grantToken()}` },
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as { tokens: number; applied: boolean }
		expect(body.tokens).toBe(21000)
		expect(body.applied).toBe(true)
	})

	test('no token 401s', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/credit-tokens`, {
			method: 'POST',
		})
		expect(res.status).toBe(401)
	})

	test('a grant for another Firebase project 401s', async () => {
		const token = await grantToken({
			iss: 'https://securetoken.google.com/other-project',
			aud: 'other-project',
		})
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/credit-tokens`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}` },
		})
		expect(res.status).toBe(401)
	})

	test('a tampered grant 401s', async () => {
		const token = await grantToken()
		const [header, , signature] = token.split('.')
		const now = Math.floor(Date.now() / 1000)
		const forged = b64url(
			JSON.stringify({
				iss: 'https://securetoken.google.com/flux-544a6',
				aud: 'flux-544a6',
				iat: now,
				exp: now + 600,
				fluxGrant: {
					accountId: 42,
					tokens: 999999,
					packId: 'tokens1000',
					idempotencyKey: 'forged',
				},
			})
		)
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/credit-tokens`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${header}.${forged}.${signature}` },
		})
		expect(res.status).toBe(401)
	})
})


describe('POST /fluxsocial/session-from-signin (permanent connection)', () => {
	let privateKey: CryptoKey
	const realFetch = globalThis.fetch
	const b64url = (input: ArrayBuffer | string): string => {
		const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
		let binary = ''
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}
	const idToken = async (email: string): Promise<string> => {
		const now = Math.floor(Date.now() / 1000)
		const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' }))
		const payload = b64url(JSON.stringify({
			iss: 'https://securetoken.google.com/flux-544a6', aud: 'flux-544a6',
			iat: now, exp: now + 600, sub: 'test-uid', email,
		}))
		const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey,
			new TextEncoder().encode(`${header}.${payload}`))
		return `${header}.${payload}.${b64url(signature)}`
	}
	beforeAll(async () => {
		const pair = (await crypto.subtle.generateKey(
			{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
			  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
			true, ['sign', 'verify'])) as CryptoKeyPair
		privateKey = pair.privateKey
		const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>
		jwk.kid = 'test-kid'
		;(env as Record<string, unknown>).FIREBASE_JWKS_JSON = JSON.stringify({ keys: [jwk] })
		;(env as Record<string, unknown>).FIRESTORE_BASE_URL = 'https://firestore.test/documents'
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).startsWith('https://firestore.test/documents/users/')) {
				return Response.json({ fields: {
					fluxRecAccountId: { integerValue: '42' },
					username: { stringValue: 'Player42' },
				} })
			}
			return realFetch(input, init)
		}) as typeof fetch
	})
	afterAll(() => { globalThis.fetch = realFetch })

	test('signed-in user gets a fresh session with no pairing code', async () => {
		await linkAccount() // connected once: a website session row exists
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/session-from-signin`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${await idToken('fluxrec-42@flux.sitey.my')}` },
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as { token: string; username: string }
		expect(body.username).toBe('Player42')
		const me = await exports.default.fetch(`${ORIGIN}/fluxsocial/me`, {
			headers: { Authorization: `Bearer ${body.token}` },
		})
		expect(me.status).toBe(200)
	})

	test('no Firebase token 401s; wrong account email 403s', async () => {
		expect((await exports.default.fetch(`${ORIGIN}/fluxsocial/session-from-signin`, { method: 'POST' })).status).toBe(401)
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/session-from-signin`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${await idToken('fluxrec-999@flux.sitey.my')}` },
		})
		expect(res.status).toBe(403)
	})
})

describe('POST /fluxsocial/shop/buy-token-pack', () => {
	let privateKey: CryptoKey
	let coins = 1000
	const realFetch = globalThis.fetch

	const b64url = (input: ArrayBuffer | string): string => {
		const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
		let binary = ''
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}

	const idToken = async (): Promise<string> => {
		const now = Math.floor(Date.now() / 1000)
		const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' }))
		const payload = b64url(
			JSON.stringify({
				iss: 'https://securetoken.google.com/flux-544a6',
				aud: 'flux-544a6',
				iat: now,
				exp: now + 600,
				sub: 'test-uid',
				email: 'fluxrec-42@flux.sitey.my',
			})
		)
		const signature = await crypto.subtle.sign(
			'RSASSA-PKCS1-v1_5',
			privateKey,
			new TextEncoder().encode(`${header}.${payload}`)
		)
		return `${header}.${payload}.${b64url(signature)}`
	}

	beforeAll(async () => {
		const pair = (await crypto.subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify']
		)) as CryptoKeyPair
		privateKey = pair.privateKey
		const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<
			string,
			unknown
		>
		jwk.kid = 'test-kid'
		;(env as Record<string, unknown>).FIREBASE_JWKS_JSON = JSON.stringify({ keys: [jwk] })
		;(env as Record<string, unknown>).FIRESTORE_BASE_URL = 'https://firestore.test/documents'
		// Stub Firestore REST: profile read + coin debit PATCH.
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input)
			if (url.startsWith('https://firestore.test/documents/users/')) {
				if ((init?.method ?? 'GET') === 'PATCH') {
					const body = JSON.parse(String(init?.body)) as {
						fields: { coins: { integerValue: string } }
					}
					coins = Number(body.fields.coins.integerValue)
					return Response.json({ fields: { coins: { integerValue: String(coins) } } })
				}
				return Response.json({
					fields: {
						coins: { integerValue: String(coins) },
						fluxRecAccountId: { integerValue: '42' },
					},
					updateTime: '2026-12-12T10:00:00Z',
				})
			}
			return realFetch(input, init)
		}) as typeof fetch
	})

	afterAll(() => {
		globalThis.fetch = realFetch
	})

	test('buys a pack: coins debited, tokens credited', async () => {
		coins = 1000
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/buy-token-pack`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${await idToken()}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ packId: 'tokens1000' }),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as { tokens: number; coins: number; packId: string }
		expect(body.coins).toBe(500)
		expect(body.tokens).toBe(21000)
		expect(coins).toBe(500)
	})

	test('insufficient coins 400s without debiting', async () => {
		coins = 100
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/buy-token-pack`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${await idToken()}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ packId: 'tokens1000' }),
		})
		expect(res.status).toBe(400)
		expect(coins).toBe(100)
	})

	test('no token 401s', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/shop/buy-token-pack`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ packId: 'tokens1000' }),
		})
		expect(res.status).toBe(401)
	})
})
