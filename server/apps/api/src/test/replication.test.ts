import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, test } from 'vitest'

import app from '../api.app'
import { resetAnnouncementTableCache } from '../announcements-db'
import {
	enqueueReplicationEvent,
	ensureReplicationTables,
	resetReplicationTableCache,
} from '../replication-db'

/**
 * CF side of VM ⇄ CF replication (vm-server/CF-REPLICATION.md), ported from
 * vm-server/replication.test.mjs scenarios: auth gate, duplicate delivery,
 * out-of-order (stale LWW, deferred-then-applied, tombstone), origin
 * tiebreak, username conflict, set-state replay, econ/password rejection,
 * self-origin drop, no echo, ack idempotency.
 */

const TOKEN = 'test-repl-token'
const TEST_ENV = {
	NAME: 'api',
	ENVIRONMENT: 'vitest',
	DB: env.DB,
	REPL_TOKEN: TOKEN,
} as never
const NO_TOKEN_ENV = { NAME: 'api', ENVIRONMENT: 'vitest', DB: env.DB } as never

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const call = (path: string, init: RequestInit = {}, testEnv: never = TEST_ENV) =>
	app.request(path, init, testEnv)
const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
	call(path, { method: 'POST', headers, body: JSON.stringify(body) })

type Ev = Record<string, unknown>
const ev = (
	entity: string,
	entityId: string,
	op: string,
	version: number,
	payload: Record<string, unknown>,
	origin = 'vm'
): Ev => ({
	entity,
	entityId,
	op,
	version,
	origin,
	payload,
	idempotencyKey: `${origin}:${entity}:${entityId}:${version}`,
	createdAt: 1_766_500_000_000,
})

async function apply(events: Ev[]): Promise<Array<{ status: string; reason?: string }>> {
	const res = await post('/replication/apply', { events })
	expect(res.status).toBe(200)
	return ((await res.json()) as { results: Array<{ status: string; reason?: string }> })
		.results
}
const statuses = async (events: Ev[]) => (await apply(events)).map((r) => r.status)

const REPLICATION_TABLES = [
	'outbox',
	'applied_events',
	'entity_versions',
	'replication_state',
	'replicated_accounts',
	'replicated_settings',
	'replicated_rooms',
	'replicated_room_favorites',
	'replicated_chat_threads',
	'replicated_chat_messages',
	'replicated_wishlist_items',
]

beforeEach(async () => {
	resetReplicationTableCache()
	resetAnnouncementTableCache()
	await ensureReplicationTables(env.DB)
	for (const table of REPLICATION_TABLES)
		await env.DB.prepare(`DELETE FROM ${table}`).run()
	await env.DB.prepare(
		'DELETE FROM announcement WHERE announcement_id IN (424242, 424243)'
	)
		.run()
		.catch(() => {})
	// Real auth-owned accounts shape (JSON blob + generated columns), so the
	// username-conflict and cf:<id> reference checks run against it.
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS accounts (
			data TEXT NOT NULL,
			account_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.accountId')) VIRTUAL,
			username_lower TEXT GENERATED ALWAYS AS (lower(json_extract(data, '$.username'))) VIRTUAL
		)`
	).run()
	await env.DB.prepare(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_account_id ON accounts (account_id)`
	).run()
	await env.DB.prepare(`DELETE FROM accounts WHERE account_id IN (5, 6)`).run()
})

describe('replication endpoints', () => {
	test('503 when REPL_TOKEN unset, 401 when wrong/missing, status when correct', async () => {
		expect((await call('/replication/status', {}, NO_TOKEN_ENV)).status).toBe(503)
		expect(
			(await post('/replication/apply', { events: [] }, { 'content-type': 'application/json' }))
				.status
		).toBe(401)
		expect(
			(
				await call('/replication/status', {
					headers: { authorization: 'Bearer wrong-token' },
				})
			).status
		).toBe(401)
		const ok = await call('/replication/status', { headers: auth })
		expect(ok.status).toBe(200)
		expect(ok.headers.get('Cache-Control')).toContain('no-store')
		const body = (await ok.json()) as { origin: string; outboxPending: number }
		expect(body.origin).toBe('cf')
		expect(body.outboxPending).toBe(0)
	})

	test('duplicate delivery applies once; no echo into outbox', async () => {
		const batch = [
			ev('account', 'vm:7', 'upsert', 100, {
				username: 'VmUser',
				displayName: 'VM',
				email: 'vm@example.com',
				createdAt: 1,
			}),
			ev('chat_thread', 'vm:9', 'upsert', 101, {
				name: 'vm-thread',
				createdByReplicationId: 'vm:7',
				memberReplicationIds: ['vm:7'],
				createdAt: 2,
			}),
			ev('chat_message', 'vm:11', 'append', 102, {
				threadReplicationId: 'vm:9',
				accountReplicationId: 'vm:7',
				body: 'from vm',
				createdAt: 3,
			}),
		]
		expect(await statuses(batch)).toEqual(['applied', 'applied', 'applied'])
		expect(await statuses(batch)).toEqual(['duplicate', 'duplicate', 'duplicate'])
		const messages = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM replicated_chat_messages'
		).first<{ n: number }>()
		expect(messages?.n).toBe(1)
		// Profile shadow only: no real account minted, no login credential.
		const shadow = await env.DB.prepare(
			'SELECT cf_account_id FROM replicated_accounts WHERE replication_id = ?1'
		)
			.bind('vm:7')
			.first<{ cf_account_id: number | null }>()
		expect(shadow?.cf_account_id).toBeNull()
		const outbox = await call('/replication/outbox', { headers: auth })
		expect(((await outbox.json()) as { events: unknown[] }).events).toEqual([])
	})

	test('out-of-order: stale LWW ignored, deferred chat retries, tombstone holds', async () => {
		await apply([
			ev('account', 'vm:7', 'upsert', 100, { username: 'VmUser', displayName: 'First' }),
		])
		expect(
			await statuses([
				ev('account', 'vm:7', 'upsert', 200, {
					username: 'VmUser',
					displayName: 'Newer Name',
				}),
			])
		).toEqual(['applied'])
		expect(
			await statuses([
				ev('account', 'vm:7', 'upsert', 150, {
					username: 'VmUser',
					displayName: 'Older Name',
				}),
			])
		).toEqual(['stale'])
		const shadow = await env.DB.prepare(
			'SELECT display_name FROM replicated_accounts WHERE replication_id = ?1'
		)
			.bind('vm:7')
			.first<{ display_name: string }>()
		expect(shadow?.display_name).toBe('Newer Name')

		const early = ev('chat_message', 'vm:21', 'append', 210, {
			threadReplicationId: 'vm:20',
			accountReplicationId: 'vm:19',
			body: 'early',
			createdAt: 4,
		})
		expect(await statuses([early])).toEqual(['deferred'])
		await apply([
			ev('account', 'vm:19', 'upsert', 211, { username: 'LateUser', displayName: 'Late' }),
			ev('chat_thread', 'vm:20', 'upsert', 212, {
				name: 'late',
				createdByReplicationId: 'vm:19',
				memberReplicationIds: ['vm:19'],
			}),
		])
		expect(await statuses([early])).toEqual(['applied'])
		expect(await statuses([early])).toEqual(['duplicate'])

		// Announcement delete (v300) then stale create (v250) must not resurrect.
		expect(
			await statuses([ev('announcement', '424242', 'delete', 300, { announcementId: 424242 })])
		).toEqual(['applied'])
		expect(
			await statuses([
				ev('announcement', '424242', 'upsert', 250, {
					announcementId: 424242,
					title: 'Zombie',
					body: 'back',
				}),
			])
		).toEqual(['stale'])
		const zombie = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM announcement WHERE announcement_id = 424242'
		).first<{ n: number }>()
		expect(zombie?.n).toBe(0)
	})

	test('announcement upsert lands in the real table; targeted stays fail-closed', async () => {
		expect(
			await statuses([
				ev('announcement', '424243', 'upsert', 100, {
					announcementId: 424243,
					title: 'Hi from VM',
					body: 'there',
					targetReplicationIds: ['vm:404'],
				}),
			])
		).toEqual(['applied'])
		const row = await env.DB.prepare(
			'SELECT title, target_account_ids FROM announcement WHERE announcement_id = 424243'
		).first<{ title: string; target_account_ids: string | null }>()
		expect(row?.title).toBe('Hi from VM')
		// Unmapped target must not widen into a broadcast.
		expect(row?.target_account_ids).toBe('[-1]')
	})

	test('conflict: equal version breaks ties by origin; username clash conflicts', async () => {
		await apply([ev('account', 'vm:1', 'upsert', 10, { username: 'OwnerOne' })])
		expect(
			await statuses([
				ev('settings', 'vm:1|theme', 'set', 400, {
					accountReplicationId: 'vm:1',
					key: 'theme',
					value: 'dark',
				}, 'aaa'),
			])
		).toEqual(['applied'])
		expect(
			await statuses([
				ev('settings', 'vm:1|theme', 'set', 400, {
					accountReplicationId: 'vm:1',
					key: 'theme',
					value: 'light',
				}, 'zzz'),
			])
		).toEqual(['applied'])
		const losingTie = {
			...ev('settings', 'vm:1|theme', 'set', 400, {
				accountReplicationId: 'vm:1',
				key: 'theme',
				value: 'dark',
			}, 'aaa'),
			idempotencyKey: 'aaa:settings:theme:400-retry-as-new-event',
		}
		expect(await statuses([losingTie])).toEqual(['stale'])

		// Different replication id, same username (case-insensitive) → conflict,
		// and conflict is not recorded, so redelivery re-evaluates.
		const impostor = ev('account', 'vm:999', 'upsert', 500, { username: 'ownerone' })
		expect(await statuses([impostor])).toEqual(['conflict'])
		expect(await statuses([impostor])).toEqual(['conflict'])

		// Username held by a real CF account is the same conflict, no auto-link.
		await env.DB.prepare('INSERT INTO accounts (data) VALUES (?1)')
			.bind(JSON.stringify({ accountId: 5, username: 'RealCfUser' }))
			.run()
		expect(
			await statuses([ev('account', 'vm:998', 'upsert', 501, { username: 'realcfuser' })])
		).toEqual(['conflict'])
	})

	test('set-state favorite/wishlist replay cannot flip twice', async () => {
		await apply([
			ev('account', 'vm:1', 'upsert', 10, { username: 'FavUser' }),
			ev('room', 'vm:2', 'upsert', 11, {
				name: 'FavRoom',
				creatorReplicationId: 'vm:1',
				accessibility: 1,
			}),
		])
		const fav = ev('room_favorite', 'vm:1|vm:2', 'set', 600, {
			accountReplicationId: 'vm:1',
			roomReplicationId: 'vm:2',
			present: true,
		})
		expect(await statuses([fav])).toEqual(['applied'])
		expect(await statuses([fav])).toEqual(['duplicate'])
		expect(
			await statuses([
				ev('room_favorite', 'vm:1|vm:2', 'set', 599, {
					accountReplicationId: 'vm:1',
					roomReplicationId: 'vm:2',
					present: false,
				}),
			])
		).toEqual(['stale'])
		const row = await env.DB.prepare(
			'SELECT present FROM replicated_room_favorites WHERE account_replication_id = ?1'
		)
			.bind('vm:1')
			.first<{ present: number }>()
		expect(row?.present).toBe(1)
	})

	test('econ, session, password payloads rejected; batch continues; self-origin dropped', async () => {
		const results = await apply([
			ev('balance', 'vm:1', 'set', 700, { tokens: 999999 }),
			ev('wallet', 'vm:1', 'set', 701, { amount: 5 }),
			ev('session', 'x', 'upsert', 702, { token: 'nope' }),
			ev('account', 'vm:50', 'upsert', 703, {
				username: 'SneakyUser',
				password: 'hunter2',
			}),
			ev('account', 'vm:51', 'upsert', 704, {
				username: 'SneakyTwo',
				pass_hash: '$2b$whatever',
			}),
			{ entity: 'account', entityId: 'vm:1', op: 'delete', version: 705, origin: 'vm', idempotencyKey: 'k1', payload: {} },
			ev('account', 'cf:1', 'upsert', 706, { username: 'EchoUser' }, 'cf'),
			ev('account', 'vm:1', 'upsert', 707, { username: 'GoodUser' }),
			ev('wishlist_item', 'vm:1|ItemId:gem', 'set', 708, {
				accountReplicationId: 'vm:1',
				itemKey: 'ItemId:gem',
				present: true,
				item: { ItemId: 'gem' },
			}),
		])
		expect(results.map((r) => r.status)).toEqual([
			'rejected',
			'rejected',
			'rejected',
			'rejected',
			'rejected',
			'rejected',
			'duplicate',
			'applied',
			'applied',
		])
		expect(results[6]?.reason).toBe('self_origin')
		const shadows = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM replicated_accounts'
		).first<{ n: number }>()
		expect(shadows?.n).toBe(1)
	})

	test('cf-origin references resolve against real tables (no false deferred)', async () => {
		await env.DB.prepare('INSERT INTO accounts (data) VALUES (?1)')
			.bind(JSON.stringify({ accountId: 6, username: 'CfNative' }))
			.run()
		expect(
			await statuses([
				ev('settings', 'cf:6|theme', 'set', 100, {
					accountReplicationId: 'cf:6',
					key: 'theme',
					value: 'dark',
				}),
			])
		).toEqual(['applied'])
		expect(
			await statuses([
				ev('settings', 'cf:404|theme', 'set', 101, {
					accountReplicationId: 'cf:404',
					key: 'theme',
					value: 'dark',
				}),
			])
		).toEqual(['deferred'])
	})

	test('outbox: enqueue helper, cursor paging, ack idempotency, lamport advance', async () => {
		// Observing a remote version advances our lamport clock.
		await apply([ev('account', 'vm:1', 'upsert', 900, { username: 'ClockUser' })])
		const first = await enqueueReplicationEvent(env.DB, 'cf', 'announcement', '777', 'upsert', {
			announcementId: 777,
			title: 'Local',
			body: 'hi',
		})
		expect(first.version).toBe(901)
		await enqueueReplicationEvent(env.DB, 'cf', 'announcement', '777', 'delete', {
			announcementId: 777,
		})
		await expect(
			enqueueReplicationEvent(env.DB, 'cf', 'balance', 'cf:1', 'set', { tokens: 1 })
		).rejects.toThrow()

		const page1 = (await (
			await call('/replication/outbox?after=0&limit=1', { headers: auth })
		).json()) as { events: Array<{ id: number; entity: string }>; nextCursor: number }
		expect(page1.events).toHaveLength(1)
		expect(page1.events[0]?.entity).toBe('announcement')
		const page2 = (await (
			await call(`/replication/outbox?after=${page1.nextCursor}&limit=500`, {
				headers: auth,
			})
		).json()) as { events: Array<{ id: number; op: string }> }
		expect(page2.events).toHaveLength(1)
		expect(page2.events[0]?.op).toBe('delete')

		const ids = [page1.events[0]!.id, page2.events[0]!.id]
		const ack = (await (await post('/replication/outbox/ack', { ids })).json()) as {
			acked: number
		}
		expect(ack.acked).toBe(2)
		const reack = (await (await post('/replication/outbox/ack', { ids })).json()) as {
			acked: number
		}
		expect(reack.acked).toBe(0)
		const status = (await (
			await call('/replication/status', { headers: auth })
		).json()) as { outboxPending: number; outboxDelivered: number; lamport: number }
		expect(status.outboxPending).toBe(0)
		expect(status.outboxDelivered).toBe(2)
		expect(status.lamport).toBe(902)
	})

	test('malformed batches are 400, oversized batches are 400', async () => {
		expect((await post('/replication/apply', {})).status).toBe(400)
		expect((await post('/replication/apply', { events: 'nope' })).status).toBe(400)
		const huge = Array.from({ length: 501 }, (_, i) =>
			ev('settings', `vm:1|k${i}`, 'set', i, { accountReplicationId: 'vm:1', key: `k${i}` })
		)
		expect((await post('/replication/apply', { events: huge })).status).toBe(400)
		expect((await post('/replication/outbox/ack', {})).status).toBe(400)
	})
})
