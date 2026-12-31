import { adminSecretsStore, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { beforeAll, describe, expect, test } from 'vitest'

import { BALANCE_SCHEMA_DDL } from '../balance-db'
import { CHALLENGE_STATUS_SCHEMA_DDL } from '../challenge-db'
import { CATALOG_SCHEMA_DDL } from '../catalog-db'

import type { Env } from '../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

// Same test signing key the integration suite seeds (see api.test.ts).
const TEST_SECRET = 'test-signing-key'

function b64url(input: ArrayBuffer | string): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * A bearer token for `sub`. `roles` becomes the `role` claim the auth worker stamps from an
 * account's flags — pass `['gameClient', 'developer']` for an elevated account; the default
 * is no claim at all, which reads as no roles.
 */
async function bearer(
	sub = '42',
	roles?: string[],
	/** The client build to stamp as `rn.ver` — omitted, like a token minted before the claim. */
	version?: string,
	/**
	 * Stamp `rn.plus`, as auth does for an account with `hasPlus`. This is the ONLY thing
	 * that makes a caller a Rec Room Plus subscriber — the `developer` role does not — so
	 * every subscriber-priced test passes it.
	 */
	plus = false
): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const claims: Record<string, unknown> = { sub, exp: now + 3600 }
	if (roles !== undefined) claims.role = roles
	if (version !== undefined) claims['rn.ver'] = version
	// Omitted when false, exactly as generateToken omits it — so these tokens match the
	// shape of a real non-subscriber's.
	if (plus) claims['rn.plus'] = true
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
		JSON.stringify(claims)
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	return { Authorization: `Bearer ${signingInput}.${b64url(sig)}` }
}

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create(TEST_SECRET)
	for (const stmt of BALANCE_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of CHALLENGE_STATUS_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of CATALOG_SCHEMA_DDL) await env.DB.prepare(stmt).run()
})

// Lane B cache headers: the storefront catalog body is caller-independent
// (identity and client build are not inputs), so it is public and
// edge-cacheable; money and per-player progress must never declare public
// or enter the scoped storefront edge cache.
describe('storefront cache headers', () => {
	test('catalogs are public-300/SWR with no Authorization/build Vary', async () => {
		const PUBLIC = 'public, max-age=300, stale-while-revalidate=300'
		for (const path of [
			'/api/storefronts/v3/3',
			'/api/storefronts/v3/giftdropstore/3',
			'/api/storefronts/v4/room/39',
		]) {
			const res = await exports.default.fetch(`${ORIGIN}${path}`, {
				headers: await bearer('42'),
			})
			expect(res.status, path).toBe(200)
			expect(res.headers.get('Cache-Control'), path).toBe(PUBLIC)
			expect(res.headers.get('Vary') ?? '', path).not.toContain('Authorization')
			expect(res.headers.get('Vary') ?? '', path).not.toContain('rn.ver')
			await res.arrayBuffer()
		}
	})

	test('sf3 carries a strong ETag and answers If-None-Match with 304, no body', async () => {
		// 4.4MB / 4006 items: a revalidation must not re-download the catalog.
		const first = await exports.default.fetch(`${ORIGIN}/api/storefronts/v3/3`)
		expect(first.status).toBe(200)
		const etag = first.headers.get('ETag')
		expect(etag).toMatch(/^"[0-9a-f]{64}"$/)
		await first.arrayBuffer()

		const conditional = await exports.default.fetch(`${ORIGIN}/api/storefronts/v3/3`, {
			headers: { 'If-None-Match': etag as string },
		})
		expect(conditional.status).toBe(304)
		expect(conditional.headers.get('ETag')).toBe(etag)
		expect(await conditional.text()).toBe('')

		// Weak form matches too; a different tag gets the full catalog.
		const weak = await exports.default.fetch(`${ORIGIN}/api/storefronts/v3/3`, {
			headers: { 'If-None-Match': `W/${etag}` },
		})
		expect(weak.status).toBe(304)
		const stale = await exports.default.fetch(`${ORIGIN}/api/storefronts/v3/3?take=1`, {
			headers: { 'If-None-Match': '"0000"' },
		})
		expect(stale.status).toBe(200)
		await stale.arrayBuffer()
	})

	test('giftdropstore and v4 room catalogs carry ETags and answer 304', async () => {
		// Same caller-independent public catalogs as v3/:id — a revalidation
		// must not re-download them either.
		for (const path of [
			'/api/storefronts/v3/giftdropstore/100',
			'/api/storefronts/v3/giftdropstore/100?take=1',
			'/api/storefronts/v4/room/39',
			'/api/storefronts/v4/room/2',
		]) {
			const first = await exports.default.fetch(`${ORIGIN}${path}`)
			expect(first.status, path).toBe(200)
			const etag = first.headers.get('ETag')
			expect(etag, path).toMatch(/^"[0-9a-f]{64}"$/)
			await first.arrayBuffer()

			const conditional = await exports.default.fetch(`${ORIGIN}${path}`, {
				headers: { 'If-None-Match': etag as string },
			})
			expect(conditional.status, path).toBe(304)
			expect(conditional.headers.get('ETag'), path).toBe(etag)
			expect(await conditional.text(), path).toBe('')
		}
	})

	test('balance stays private no-store', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/storefronts/v4/balance/2`, {
			headers: await bearer('42'),
		})
		expect(res.status).toBe(200)
		expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0')
	})

	test('challenge rotation is public only when unauthenticated', async () => {
		const anon = await exports.default.fetch(`${ORIGIN}/api/challenge/v2/getCurrent`)
		expect(anon.status).toBe(200)
		expect(anon.headers.get('Cache-Control')).toBe(
			'public, max-age=60, stale-while-revalidate=300'
		)
		const authed = await exports.default.fetch(`${ORIGIN}/api/challenge/v2/getCurrent`, {
			headers: await bearer('42'),
		})
		expect(authed.status).toBe(200)
		expect(authed.headers.get('Cache-Control') ?? '').not.toContain('public')
	})
})
