import { adminSecretsStore, env, SELF } from 'cloudflare:test'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import app, { withHubTimeout } from '../../playersettings.app'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

beforeAll(async () => {
	// Seed the shared JWT signing key into the local Secrets Store so .get() resolves.
	await adminSecretsStore(env.JWT_SECRET).create('test-signing-key')
})

// Mint a token the way the `auth` worker does, signing with the shared test key seeded into the JWT_SECRET store.
const TEST_SECRET = 'test-signing-key'

function b64url(input: ArrayBuffer | string): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function bearer(sub = '42'): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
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
	return { Authorization: `Bearer ${signingInput}.${b64url(sig)}` }
}

function putForm(
	fields: Record<string, string>,
	headers: Record<string, string> = {}
): RequestInit {
	return {
		method: 'PUT',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
		body: new URLSearchParams(fields).toString(),
	}
}

function deleteForm(
	fields: Record<string, string>,
	headers: Record<string, string> = {}
): RequestInit {
	return {
		method: 'DELETE',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
		body: new URLSearchParams(fields).toString(),
	}
}

describe('playersettings endpoints', () => {
	it('GET / reports service status', async () => {
		const res = await SELF.fetch(`${ORIGIN}/`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ service: 'playersettings', status: 'ok' })
	})

	it('GET /playersettings 401s without a token', async () => {
		const res = await SELF.fetch(`${ORIGIN}/playersettings`)
		expect(res.status).toBe(401)
	})

	it('GET /playersettings seeds and returns the default settings on first read', async () => {
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, { headers: await bearer('100') })
		expect(res.status).toBe(200)
		const settings = (await res.json()) as Array<{ PlayerId: number; Key: string; Value: string }>
		expect(settings.length).toBeGreaterThan(0)
		expect(settings.every((s) => s.PlayerId === 100)).toBe(true)
		expect(settings.find((s) => s.Key === 'Recroom.OOBE')?.Value).toBe('77')
		expect(settings.find((s) => s.Key === 'TUTORIAL_COMPLETE_MASK')?.Value).toBe('0')

		// Defaults were persisted to KV.
		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:100',
			'json'
		)
		expect(stored?.['Recroom.OOBE']).toBe('77')
	})

	it('GET /playersettings heals HasCreatedPassword/HasChosenUsername for a website account', async () => {
		// Website signup writes username + passwordHash and setup.credentials,
		// but no playersettings flags; the seeded defaults said false/false and
		// the game prompted Choose username/password into a changepassword 400
		// loop (Timopiece, 2027-01-02). GET must derive the flags from the
		// account row.
		await env.DB!.prepare(
			'CREATE TABLE IF NOT EXISTS account (account_id INTEGER PRIMARY KEY, data TEXT, username_lower TEXT)'
		).run()
		await env.DB!.prepare(
			'INSERT OR REPLACE INTO account (account_id, data, username_lower) VALUES (?1, ?2, ?3)'
		)
			.bind(
				7001,
				JSON.stringify({ username: 'Timopiece', passwordHash: 'c2FsdA==:aGFzaA==' }),
				'timopiece'
			)
			.run()

		const res = await SELF.fetch(`${ORIGIN}/playersettings`, { headers: await bearer('7001') })
		expect(res.status).toBe(200)
		const entries = (await res.json()) as Array<{ Key: string; Value: string }>
		const byKey = Object.fromEntries(entries.map((e) => [e.Key, e.Value]))
		expect(byKey['Recroom.AccountCreation.HasChosenUsername']).toBe('true')
		expect(byKey['Recroom.AccountCreation.HasCreatedPassword']).toBe('true')
		// Defaults still seeded alongside the healed flags.
		expect(byKey['Recroom.OOBE']).toBe('77')
		// Healed flags persisted, not just rendered.
		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:7001',
			'json'
		)
		expect(stored?.['Recroom.AccountCreation.HasCreatedPassword']).toBe('true')
	})

	it('GET /playersettings keeps false flags for an account with no credentials', async () => {
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, { headers: await bearer('7002') })
		const entries = (await res.json()) as Array<{ Key: string; Value: string }>
		const byKey = Object.fromEntries(entries.map((e) => [e.Key, e.Value]))
		expect(byKey['Recroom.AccountCreation.HasCreatedPassword']).toBe('false')
	})

	it('GET /playersettings reflects a value written by PUT', async () => {
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'PlayerSessionCount', value: '99' }, await bearer('101'))
		)
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, { headers: await bearer('101') })
		const settings = (await res.json()) as Array<{ Key: string; Value: string }>
		// PUT created the only entry, so GET returns it without seeding defaults.
		expect(settings).toEqual([{ PlayerId: 101, Key: 'PlayerSessionCount', Value: '99' }])
	})

	it('GET reads the strong hub copy over a stale KV copy (refresh refetch race)', async () => {
		// Regression (v88 lane 5): readSettings read KV first and only consulted
		// the hub when KV was empty. KV is eventually consistent across colos, so
		// the refetch PlayerSettings.Refresh triggers could read the pre-toggle
		// map and flip the switch back until re-entry. Seed KV stale, hub fresh.
		const id = 4242
		await env.RECFLARE_PLAYER_SETTINGS.put(
			`player:${id}`,
			JSON.stringify({ Toggle: 'off' })
		)
		await env.RECFLARE_NOTIFICATIONS_HUB.getByName('global').setPlayerSettings(id, {
			Toggle: 'on',
		})
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, {
			headers: await bearer(String(id)),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([{ PlayerId: id, Key: 'Toggle', Value: 'on' }])
	})

	it('PUT /playersettings 401s without a token', async () => {
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, putForm({ key: 'X', value: '1' }))
		expect(res.status).toBe(401)
	})

	it('PUT /playersettings persists the form key/value into KV and answers with the updated settings', async () => {
		const res = await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'PlayerSessionCount', value: '1' }, await bearer('7'))
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([
			{ PlayerId: 7, Key: 'PlayerSessionCount', Value: '1' },
		])

		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:7',
			'json'
		)
		expect(stored).toEqual({ PlayerSessionCount: '1' })
	})

	it('PUT /playersettings merges instead of replacing', async () => {
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'A', value: '1' }, await bearer('8'))
		)
		const res = await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'B', value: '2' }, await bearer('8'))
		)
		expect(await res.json()).toEqual([
			{ PlayerId: 8, Key: 'A', Value: '1' },
			{ PlayerId: 8, Key: 'B', Value: '2' },
		])

		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:8',
			'json'
		)
		expect(stored).toEqual({ A: '1', B: '2' })
	})

	it('PUT /playersettings 200s with no parseable settings', async () => {
		const res = await SELF.fetch(`${ORIGIN}/playersettings`, putForm({}, await bearer('9')))
		expect(res.status).toBe(200)
	})

	it('DELETE /playersettings 401s without a token', async () => {
		const res = await SELF.fetch(
			`${ORIGIN}/playersettings`,
			deleteForm({ key: 'PlayerShoppingBagId' })
		)
		expect(res.status).toBe(401)
	})

	it('DELETE /playersettings removes the named key and leaves the rest', async () => {
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'PlayerShoppingBagId', value: 'bag-1' }, await bearer('20'))
		)
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'PlayerSessionCount', value: '3' }, await bearer('20'))
		)

		const res = await SELF.fetch(
			`${ORIGIN}/playersettings`,
			deleteForm({ key: 'PlayerShoppingBagId' }, await bearer('20'))
		)
		expect(res.status).toBe(200)

		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:20',
			'json'
		)
		expect(stored).toEqual({ PlayerSessionCount: '3' })
	})

	it('DELETE /playersettings reads a body with no content-type', async () => {
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'PlayerShoppingBagId', value: 'bag-2' }, await bearer('21'))
		)

		const res = await SELF.fetch(`${ORIGIN}/playersettings`, {
			method: 'DELETE',
			headers: await bearer('21'),
			body: 'key=PlayerShoppingBagId',
		})
		expect(res.status).toBe(200)

		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:21',
			'json'
		)
		expect(stored).toEqual({})
	})

	it('DELETE /playersettings 200s for an unknown key and an empty body', async () => {
		await SELF.fetch(
			`${ORIGIN}/playersettings`,
			putForm({ key: 'A', value: '1' }, await bearer('22'))
		)

		const unknown = await SELF.fetch(
			`${ORIGIN}/playersettings`,
			deleteForm({ key: 'NotStored' }, await bearer('22'))
		)
		expect(unknown.status).toBe(200)

		const empty = await SELF.fetch(`${ORIGIN}/playersettings`, deleteForm({}, await bearer('22')))
		expect(empty.status).toBe(200)

		// Neither call touched the stored map.
		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:22',
			'json'
		)
		expect(stored).toEqual({ A: '1' })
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
		// an incomplete spec.
		const documented = new Set(
			Object.entries(spec.paths).flatMap(([path, ops]) =>
				Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`)
			)
		)
		expect([...documented].sort()).toEqual([
			'DELETE /playersettings',
			'GET /',
			'GET /playersettings',
			'PUT /playersettings',
		])

		// Every operation carries a summary — a path present but undescribed is not
		// documentation.
		for (const ops of Object.values(spec.paths)) {
			for (const op of Object.values(ops)) expect(op.summary).toBeTruthy()
		}

		// Schemas are inlined rather than $ref'd into components: a `.meta({ id })`'d
		// schema used in a response emits a $ref this hono-openapi + zod v4 setup does
		// not always hoist, leaving a dangling reference.
		expect(JSON.stringify(spec).includes('"$ref"')).toBe(false)
	})
})

describe('settings hub degradation', () => {
	function unavailableHub(method: 'reject' | 'hang') {
		const unavailable = () =>
			method === 'hang'
				? new Promise<never>(() => {})
				: Promise.reject(new Error('RPC not deployed'))
		const notifyPlayerEphemeral = vi.fn(async () => ({ delivered: 0 }))
		const notifyPlayer = vi.fn(() => new Promise<never>(() => {}))
		return { getPlayerSettings: unavailable, setPlayerSettings: unavailable, notifyPlayerEphemeral, notifyPlayer }
	}

	it('bounds a never-settling RPC and handles a synchronous missing binding', async () => {
		await expect(withHubTimeout(() => new Promise(() => {}), 10)).rejects.toThrow('timeout')
		await expect(
			withHubTimeout(() => {
				throw new Error('missing binding')
			})
		).rejects.toThrow('missing binding')
	})

	it.each(['reject', 'hang'] as const)(
		'preserves KV reads and saves writes without waiting on a dead hub (%s)',
		async (mode) => {
			const hub = unavailableHub(mode)
			const fallbackEnv = {
				...env,
				RECFLARE_NOTIFICATIONS_HUB: { getByName: () => hub },
			} as unknown as Env
			const headers = await bearer('900')
			await env.RECFLARE_PLAYER_SETTINGS.put('player:900', JSON.stringify({ Preserved: 'yes' }))
			const read = await app.request('/playersettings', { headers }, fallbackEnv)
			expect(read.status).toBe(200)
			expect(read.headers.get('Cache-Control')).toBe('private, no-store')
			expect(await read.json()).toEqual([{ PlayerId: 900, Key: 'Preserved', Value: 'yes' }])
			const write = await app.request(
				'/playersettings',
				putForm({ key: 'New', value: 'value' }, headers),
				fallbackEnv
			)
			expect(write.status).toBe(200)
			expect(await env.RECFLARE_PLAYER_SETTINGS.get('player:900', 'json')).toEqual({
				Preserved: 'yes',
				New: 'value',
			})
			expect(hub.notifyPlayerEphemeral).not.toHaveBeenCalled()
		}
	)

	it('returns defaults when no settings exist and hub methods are missing', async () => {
		const hub = unavailableHub('reject')
		const res = await app.request('/playersettings', { headers: await bearer('901') }, {
			...env,
			RECFLARE_NOTIFICATIONS_HUB: { getByName: () => hub },
		} as unknown as Env)
		expect(res.status).toBe(200)
		expect(((await res.json()) as unknown[]).length).toBeGreaterThan(0)
	})

	it('answers the write from KV at once and serves the new value even if refresh delivery hangs', async () => {
		let settings: Record<string, string> | null = null
		const kv = new Map<string, string>()
		const fallbackEnv = {
			...env,
			RECFLARE_PLAYER_SETTINGS: {
				get: async (key: string) => (kv.has(key) ? JSON.parse(kv.get(key)!) : null),
				put: async (key: string, value: string) => { kv.set(key, value) },
			},
			RECFLARE_NOTIFICATIONS_HUB: {
				getByName: () => ({
					getPlayerSettings: async () => settings,
					setPlayerSettings: async (_id: number, value: Record<string, string>) => {
						settings = value
					},
					notifyPlayer: () => new Promise<never>(() => {}),
				}),
			},
		} as unknown as Env
		const headers = await bearer('903')
		await fallbackEnv.RECFLARE_PLAYER_SETTINGS.put('player:903', JSON.stringify({ Toggle: 'old' }))
		const write = await app.request(
			'/playersettings',
			putForm({ key: 'Toggle', value: 'new' }, headers),
			fallbackEnv
		)
		expect(write.status).toBe(200)
		const read = await app.request('/playersettings', { headers }, fallbackEnv)
		expect(await read.json()).toEqual([{ PlayerId: 903, Key: 'Toggle', Value: 'new' }])
	})

	it('does not backfill a potentially stale KV read into the hub', async () => {
		const setPlayerSettings = vi.fn()
		await env.RECFLARE_PLAYER_SETTINGS.put('player:902', JSON.stringify({ Existing: 'value' }))
		const res = await app.request('/playersettings', { headers: await bearer('902') }, {
			...env,
			RECFLARE_NOTIFICATIONS_HUB: {
				getByName: () => ({
					getPlayerSettings: async () => null,
					setPlayerSettings,
				}),
			},
		} as unknown as Env)
		expect(res.status).toBe(200)
		expect(setPlayerSettings).not.toHaveBeenCalled()
	})
})
