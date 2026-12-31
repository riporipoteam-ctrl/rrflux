import { adminSecretsStore, env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { resetAnnouncementViewTableCache } from '@repo/domain/src/official-messages'

import app from '../../cards.app'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create('iam-test-secret')
})

beforeEach(async () => {
	resetAnnouncementViewTableCache()
	await env.DB.prepare('DROP TABLE IF EXISTS announcement_view').run()
	await env.DB.prepare('DROP TABLE IF EXISTS announcement').run()
	await env.DB.prepare(
		`CREATE TABLE announcement (
		announcement_id INTEGER, title TEXT, body TEXT, image_name TEXT,
		created_at TEXT, target_account_ids TEXT, expires_at TEXT
	)`
	).run()
})

async function seed(id: number, targets: string | null = null, expires: string | null = null) {
	await env.DB.prepare(
		`INSERT INTO announcement VALUES (?, 'Custom title', 'Custom body',
		'announcements/banner.jpg', '2026-12-16T15:03:14.601Z', ?, ?)`
	)
		.bind(id, targets, expires)
		.run()
}

async function bearer(id: number) {
	const b64 = (text: string) =>
		btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
	const part =
		b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) +
		'.' +
		b64(JSON.stringify({ sub: String(id), exp: Math.floor(Date.now() / 1000) + 3600 }))
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode('iam-test-secret'),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const bytes = new Uint8Array(
		await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(part))
	)
	return 'Bearer ' + part + '.' + b64(String.fromCharCode(...bytes))
}

const read = (authorization?: string, channel = 'Announcements') =>
	app.request(
		`/iam/me/channels/${channel}`,
		{ headers: authorization ? { Authorization: authorization } : {} },
		env
	)

describe('Official IAM channel', () => {
	it('serializes custom rows using the recovered 2026 string Content contract', async () => {
		await seed(1_840_571_796_071_717)
		const response = await read()
		expect(response.status).toBe(200)
		expect(response.headers.get('Cache-Control')).toBe('private, no-store')
		const messages = (await response.json()) as Array<Record<string, unknown>>
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({
			MessageId: '1840571796071717',
			SenderMessageId: '1840571796071717',
			Channel: 1,
			ContentType: 1,
			IsRead: false,
			IsBroadcast: true,
			PlatformTypeMask: -1,
			SentAt: '2026-12-16T15:03:14.601Z',
		})
		expect(typeof messages[0]!.Content).toBe('string')
		expect(JSON.parse(messages[0]!.Content as string)).toMatchObject({
			Title: 'Custom title',
			Body: 'Custom body',
			ImageNames: ['announcements/banner.jpg'],
			Buttons: [],
		})
	})

	it('never leaks targeted, malformed-target, or expired rows to anonymous/invalid callers', async () => {
		await seed(1)
		await seed(2, '[42]')
		await seed(3, 'corrupt-targets')
		await seed(4, null, '2000-01-01T00:00:00Z')
		for (const auth of [undefined, 'Bearer invalid']) {
			const rows = (await (await read(auth)).json()) as Array<{ MessageId: string }>
			expect(rows.map((row) => row.MessageId)).toEqual(['1'])
		}
	})

	it('includes a targeted message only for its authenticated recipient', async () => {
		await seed(1)
		await seed(2, '[42]')
		expect(((await (await read(await bearer(42))).json()) as unknown[]).length).toBe(2)
		expect(((await (await read(await bearer(43))).json()) as unknown[]).length).toBe(1)
	})

	it('viewed announcements stay listed in Official but stop showing as unread', async () => {
		await seed(11)
		await seed(12)
		const auth = await bearer(42)
		const first = (await (await read(auth)).json()) as Array<{ MessageId: string; IsRead: boolean }>
		expect(first).toHaveLength(2)
		expect(first.every((m) => m.IsRead === false)).toBe(true)
		// Second serve: still in Official, now read — no re-popup/re-badge.
		const second = (await (await read(auth)).json()) as Array<{ MessageId: string; IsRead: boolean }>
		expect(second.map((m) => m.MessageId).sort()).toEqual(['11', '12'])
		expect(second.every((m) => m.IsRead === true)).toBe(true)
		// Another player has not viewed them yet.
		const other = (await (await read(await bearer(43))).json()) as Array<{ IsRead: boolean }>
		expect(other.every((m) => m.IsRead === false)).toBe(true)
		// Admin removal: gone from Official entirely.
		await env.DB.prepare('DELETE FROM announcement WHERE announcement_id = 11').run()
		const afterDelete = (await (await read(auth)).json()) as Array<{ MessageId: string }>
		expect(afterDelete.map((m) => m.MessageId)).toEqual(['12'])
	})

	it('explicit mark-read records viewed state', async () => {
		await seed(21)
		const auth = await bearer(42)
		const res = await app.request(
			'/iam/me/messages/21/read',
			{ method: 'POST', headers: { Authorization: auth } },
			env
		)
		expect(res.status).toBe(200)
		const rows = (await (await read(auth)).json()) as Array<{ IsRead: boolean }>
		expect(rows[0]!.IsRead).toBe(true)
	})

	it('keeps unknown channels empty', async () => {
		await seed(1)
		expect(await (await read(undefined, 'Unknown')).json()).toEqual([])
	})

	it('returns [] for a missing table without creating or altering storage', async () => {
		await env.DB.prepare('DROP TABLE announcement').run()
		const response = await read()
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([])
		expect(
			await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'announcement'").first()
		).toBeNull()
	})

	it('survives unavailable bindings', async () => {
		const response = await app.request('/iam/me/channels/Announcements', {}, {
			NAME: 'cards',
		} as Env)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([])
	})
})
