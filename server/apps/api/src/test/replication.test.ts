import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, test } from 'vitest'

import app from '../api.app'
import { resetAnnouncementTableCache } from '../announcements-db'
import {
	backfillReplicationSnapshot,
	ENQUEUE_TRIGGERS,
	enqueueReplicationEvent,
	ensureReplicationTables,
	resetReplicationTableCache,
} from '../replication-db'
import enqueueMigration0033 from '../../migrations/0033_replication_trigger_table_names.sql?raw'
import enqueueMigration0034 from '../../migrations/0034_replication_subscription.sql?raw'
import enqueueMigration0035 from '../../migrations/0035_replication_room_delete_tombstone.sql?raw'
const enqueueMigration = enqueueMigration0033 + enqueueMigration0034 + enqueueMigration0035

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
	'replicated_subscriptions',
	'player_subscription',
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
	// Real auth-owned account shape (JSON blob + generated columns), so the
	// username-conflict and cf:<id> reference checks run against it.
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS account (
			data TEXT NOT NULL,
			account_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.accountId')) VIRTUAL,
			username_lower TEXT GENERATED ALWAYS AS (lower(json_extract(data, '$.username'))) VIRTUAL
		)`
	).run()
	await env.DB.prepare(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_account_id ON account (account_id)`
	).run()
	await env.DB.prepare(`DELETE FROM account WHERE account_id IN (5, 6)`).run()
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
		await env.DB.prepare('INSERT INTO account (data) VALUES (?1)')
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

	test('room delete tombstones the shadow and its favorites; stale upsert cannot resurrect', async () => {
		await apply([
			ev('account', 'vm:1', 'upsert', 10, { username: 'FavUser' }),
			ev('room', 'vm:47', 'upsert', 11, {
				name: 'RecHolidayMarket',
				creatorReplicationId: 'vm:1',
				accessibility: 1,
			}),
			ev('room_favorite', 'vm:1|vm:47', 'set', 12, {
				accountReplicationId: 'vm:1',
				roomReplicationId: 'vm:47',
				present: true,
			}),
		])
		expect(
			await statuses([ev('room', 'vm:47', 'delete', 20, { roomId: 47, name: 'RecHolidayMarket' })])
		).toEqual(['applied'])
		const shadow = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM replicated_rooms WHERE replication_id = ?1'
		)
			.bind('vm:47')
			.first<{ n: number }>()
		expect(shadow?.n).toBe(0)
		const fav = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM replicated_room_favorites WHERE room_replication_id = ?1'
		)
			.bind('vm:47')
			.first<{ n: number }>()
		expect(fav?.n).toBe(0)
		const tombstone = await env.DB.prepare(
			"SELECT deleted FROM entity_versions WHERE entity = 'room' AND entity_id = ?1"
		)
			.bind('vm:47')
			.first<{ deleted: number }>()
		expect(tombstone?.deleted).toBe(1)
		// Older upsert redelivered after the delete must not resurrect it.
		expect(
			await statuses([
				ev('room', 'vm:47', 'upsert', 15, { name: 'RecHolidayMarket', accessibility: 1 }),
			])
		).toEqual(['stale'])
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
		await env.DB.prepare('INSERT INTO account (data) VALUES (?1)')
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

describe('CF write enqueue triggers + backfill', () => {
	async function createSourceTables(): Promise<void> {
		const ddl = [
			`CREATE TABLE IF NOT EXISTS room (
				data TEXT NOT NULL,
				room_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.RoomId')) VIRTUAL)`,
			`CREATE TABLE IF NOT EXISTS interaction (
				player_id INTEGER NOT NULL, room_id INTEGER NOT NULL,
				cheered INTEGER NOT NULL DEFAULT 0, favorited INTEGER NOT NULL DEFAULT 0,
				last_visited_at TEXT, PRIMARY KEY (player_id, room_id))`,
			`CREATE TABLE IF NOT EXISTS message_thread (
				chat_thread_id INTEGER PRIMARY KEY AUTOINCREMENT,
				chat_thread_name TEXT, latest_message_id INTEGER, created_at TEXT NOT NULL)`,
			`CREATE TABLE IF NOT EXISTS thread_member (
				chat_thread_id INTEGER NOT NULL, player_id INTEGER NOT NULL,
				last_read_message_id INTEGER, snoozed_until TEXT,
				is_favorited INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (chat_thread_id, player_id))`,
			`CREATE TABLE IF NOT EXISTS message (
				chat_message_id INTEGER PRIMARY KEY AUTOINCREMENT,
				chat_thread_id INTEGER NOT NULL, sender_player_id INTEGER NOT NULL,
				time_sent TEXT NOT NULL, contents TEXT NOT NULL,
				moderation_state INTEGER NOT NULL DEFAULT 0)`,
			`CREATE TABLE IF NOT EXISTS subroom (
				sub_room_id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL,
				current_save_id INTEGER, data TEXT NOT NULL)`,
			`CREATE TABLE IF NOT EXISTS subroom_save (
				sub_room_data_save_id INTEGER PRIMARY KEY AUTOINCREMENT,
				sub_room_id INTEGER NOT NULL, data TEXT NOT NULL)`,
			`CREATE TABLE IF NOT EXISTS item_wishlist (
				account_id INTEGER NOT NULL, item_key TEXT NOT NULL,
				payload TEXT NOT NULL, created_at TEXT NOT NULL,
				PRIMARY KEY (account_id, item_key))`,
		]
		for (const sql of ddl) await env.DB.prepare(sql).run()
		for (const table of [
			'subroom_save', 'subroom', 'room', 'interaction', 'thread_member', 'message', 'message_thread', 'item_wishlist',
		])
			await env.DB.prepare(`DELETE FROM ${table}`).run()
		await env.DB.prepare(`DELETE FROM account WHERE account_id > 1`).run()
		await env.DB.prepare(
			`DELETE FROM announcement WHERE announcement_id IN (515001, 515002)`
		).run()
		// Triggers install for source tables that exist at ensure time.
		resetReplicationTableCache()
		await ensureReplicationTables(env.DB, 'cf')
		// Seeding above may itself have enqueued; start from a clean outbox.
		await env.DB.prepare(`DELETE FROM outbox`).run()
		await env.DB.prepare(`DELETE FROM entity_versions`).run()
	}

	async function outboxEvents(): Promise<
		Array<{ entity: string; entityId: string; op: string; version: number; payload: Record<string, unknown> }>
	> {
		const res = await call('/replication/outbox?after=0&limit=500', { headers: auth })
		return ((await res.json()) as { events: never[] }).events
	}

	test('migrations 0033-0035 drop every trigger the code installs', () => {
		for (const ddl of Object.values(ENQUEUE_TRIGGERS).flat()) {
			const name = /CREATE TRIGGER IF NOT EXISTS (\w+)/.exec(ddl)?.[1]
			expect(name).toBeTruthy()
			expect(enqueueMigration).toContain(name)
		}
	})

	test('local writes enqueue once, replicated-field changes only', async () => {
		await createSourceTables()
		const account = (displayName: string, xp: number) =>
			JSON.stringify({
				accountId: 42, username: 'TriggerUser', displayName,
				email: 't@example.com', xp, createdAt: '2026-12-20T00:00:00Z',
			})
		await env.DB.prepare(`INSERT INTO account (data) VALUES (?1)`).bind(account('Trig', 1)).run()
		// Unrelated blob churn (XP) must not enqueue.
		await env.DB.prepare(`UPDATE account SET data = ?1 WHERE account_id = 42`)
			.bind(account('Trig', 999)).run()
		await env.DB.prepare(`UPDATE account SET data = ?1 WHERE account_id = 42`)
			.bind(account('Triggy', 999)).run()

		const room = (name: string, visits: number) =>
			JSON.stringify({
				RoomId: 77, Name: name, Description: 'd', CreatorAccountId: 42,
				Accessibility: 1, ImageName: 'r.png', MaxPlayers: 12, CreatedAt: '2026-12-20T00:00:00Z',
				Stats: { VisitCount: visits },
			})
		await env.DB.prepare(`INSERT INTO room (data) VALUES (?1)`).bind(room('Arena', 1)).run()
		await env.DB.prepare(`UPDATE room SET data = ?1 WHERE room_id = 77`)
			.bind(room('Arena', 5000)).run() // visit counter only: no event
		await env.DB.prepare(`UPDATE room SET data = ?1 WHERE room_id = 77`)
			.bind(room('Arena 2', 5000)).run()
		// Scene/save live in subroom: inserting one re-emits the parent
		// room WITH scene fields (the room-47 joinability gap).
		await env.DB.prepare(
			`INSERT INTO subroom_save (sub_room_id, data) VALUES (7700, '{"DataBlob":"2026-09-20/blobkey"}')`
		).run()
		const save = await env.DB.prepare(
			`SELECT MAX(sub_room_data_save_id) AS id FROM subroom_save`
		).first<{ id: number }>()
		await env.DB.prepare(
			`INSERT INTO subroom (sub_room_id, room_id, current_save_id, data) VALUES (7700, 77, ?1, ?2)`
		)
			.bind(
				save!.id,
				JSON.stringify({
					SubRoomId: 7700, RoomId: 77, Name: 'HolidayMarket',
					UnitySceneId: 'scene-guid-1', MaxPlayers: 12, Accessibility: 1,
				})
			)
			.run()

		await env.DB.prepare(
			`INSERT INTO interaction (player_id, room_id, favorited) VALUES (42, 77, 0)`
		).run()
		await env.DB.prepare(
			`UPDATE interaction SET last_visited_at = 'now' WHERE player_id = 42 AND room_id = 77`
		).run()
		await env.DB.prepare(
			`UPDATE interaction SET favorited = 1 WHERE player_id = 42 AND room_id = 77`
		).run()

		await env.DB.prepare(
			`INSERT INTO message_thread (chat_thread_name, created_at) VALUES ('crew', '2026-12-20T00:00:00Z')`
		).run()
		const thread = await env.DB.prepare(`SELECT MAX(chat_thread_id) AS id FROM message_thread`)
			.first<{ id: number }>()
		await env.DB.prepare(
			`INSERT INTO thread_member (chat_thread_id, player_id) VALUES (?1, 42)`
		).bind(thread!.id).run()
		await env.DB.prepare(
			`INSERT INTO message (chat_thread_id, sender_player_id, time_sent, contents)
			 VALUES (?1, 42, '2026-12-20T01:00:00Z', '{"Type":0,"Version":1,"Data":"hello vm"}')`
		).bind(thread!.id).run()

		await env.DB.prepare(
			`INSERT INTO item_wishlist VALUES (42, 'AvatarItemId:9', '{"AvatarItemId":9}', '2026-12-20')`
		).run()
		await env.DB.prepare(`DELETE FROM item_wishlist WHERE account_id = 42`).run()

		await env.DB.prepare(
			`INSERT INTO announcement (announcement_id, title, body, created_by, created_at, target_account_ids)
			 VALUES (515001, 'Hi', 'Body', 42, '2026-12-20 00:00:00', '[42]')`
		).run()
		await env.DB.prepare(`DELETE FROM announcement WHERE announcement_id = 515001`).run()

		const events = await outboxEvents()
		expect(events.map((e) => `${e.entity}/${e.op}`)).toEqual([
			'account/upsert', 'account/upsert',
			'room/upsert', 'room/upsert', 'room/upsert',
			'room_favorite/set',
			'chat_thread/upsert', 'chat_thread/upsert',
			'chat_message/append',
			'wishlist_item/set', 'wishlist_item/set',
			'announcement/upsert', 'announcement/delete',
		])
		expect(events[1]?.payload.displayName).toBe('Triggy')
		expect(events[1]?.entityId).toBe('cf:42')
		expect(events[3]?.payload.name).toBe('Arena 2')
		expect(events[3]?.payload.creatorReplicationId).toBe('cf:42')
		expect(events[4]?.payload.sceneLocation).toBe('scene-guid-1')
		expect(events[4]?.payload.dataBlob).toBe('2026-09-20/blobkey')
		expect(events[4]?.payload.maxCapacity).toBe(12)
		expect(events[4]?.payload.subRooms).toEqual([
			{
				subRoomId: 7700, name: 'HolidayMarket', unitySceneId: 'scene-guid-1',
				dataBlob: '2026-09-20/blobkey', maxPlayers: 12, accessibility: 1,
			},
		])
		expect(events[5]?.payload).toMatchObject({
			accountReplicationId: 'cf:42', roomReplicationId: 'cf:77', present: true,
		})
		expect(events[7]?.payload.memberReplicationIds).toEqual(['cf:42'])
		expect(events[8]?.payload.body).toBe('hello vm')
		expect(events[9]?.payload.present).toBe(true)
		expect(events[10]?.payload.present).toBe(false)
		expect(events[11]?.payload.targetReplicationIds).toEqual(['cf:42'])
		const versions = events.map((e) => e.version)
		expect(versions).toEqual([...versions].sort((a, b) => a - b))
		expect(new Set(versions).size).toBe(versions.length)
	})

	test('applied announcement does not echo into the outbox', async () => {
		await createSourceTables()
		expect(
			await statuses([
				ev('announcement', '515002', 'upsert', 5000, {
					announcementId: 515002, title: 'From VM', body: 'b',
				}),
			])
		).toEqual(['applied'])
		expect(await outboxEvents()).toEqual([])
		const flag = await env.DB.prepare(
			`SELECT value FROM replication_state WHERE key = 'applying'`
		).first<{ value: string }>()
		expect(flag?.value).toBe('0')
	})


	test('subscription set-state applies, projects to player_subscription, unknown entity defers', async () => {
		await env.DB.prepare('INSERT INTO account (data) VALUES (?1), (?2)')
			.bind(
				JSON.stringify({ accountId: 23, username: 'Creator23' }),
				JSON.stringify({ accountId: 24, username: 'Fan24' })
			)
			.run()
		const sub = ev('subscription', 'cf:24|cf:23', 'set', 800, {
			subscriberReplicationId: 'cf:24',
			subscribedToReplicationId: 'cf:23',
			present: true,
		})
		expect(await statuses([sub])).toEqual(['applied'])
		expect(await statuses([sub])).toEqual(['duplicate'])
		const row = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM player_subscription WHERE subscribed_to_id = 23'
		).first<{ n: number }>()
		expect(row?.n).toBe(1)
		// Newer-peer entity defers (never ack-dropped); econ stays rejected.
		expect(await statuses([ev('future_entity', 'vm:1', 'set', 801, { present: true })])).toEqual([
			'deferred',
		])
		await env.DB.prepare('DELETE FROM account WHERE account_id IN (23, 24)').run()
	})

	test('deleting a local room enqueues one room/delete tombstone (cf:47)', async () => {
		await createSourceTables()
		const room47 = JSON.stringify({
			RoomId: 47, Name: 'RecHolidayMarket', Description: 'd', CreatorAccountId: 1,
			Accessibility: 1, ImageName: 'RecHolidayMarket.jpg', MaxPlayers: 12,
			CreatedAt: '2026-12-20T00:00:00Z',
		})
		await env.DB.prepare('INSERT INTO room (data) VALUES (?1)').bind(room47).run()
		await env.DB.prepare(
			'INSERT INTO subroom (sub_room_id, room_id, data) VALUES (5200, 47, ?1)'
		)
			.bind(JSON.stringify({ SubRoomId: 5200, RoomId: 47, Name: 'HolidayMarket' }))
			.run()
		// Rooms migration 0034 order: room first, then its subrooms. The
		// subroom delete must not re-emit a room/upsert after the tombstone.
		await env.DB.prepare('DELETE FROM room WHERE room_id = 47').run()
		await env.DB.prepare('DELETE FROM subroom WHERE room_id = 47').run()
		const events = await outboxEvents()
		expect(events.map((e) => `${e.entity}/${e.op}`)).toEqual([
			'room/upsert', 'room/upsert', 'room/delete',
		])
		expect(events[2]?.entityId).toBe('cf:47')
		expect(events[2]?.payload).toEqual({ roomId: 47, name: 'RecHolidayMarket' })
		const tombstone = await env.DB.prepare(
			"SELECT deleted, version FROM entity_versions WHERE entity = 'room' AND entity_id = 'cf:47'"
		).first<{ deleted: number; version: number }>()
		expect(tombstone?.deleted).toBe(1)
		expect(tombstone?.version).toBe(events[2]?.version)
	})

	test('migration 0035 enqueues the cf:47 tombstone exactly once and clears shadows', async () => {
		// Pre-existing queued upsert + shadow/favorite, lamport at 10.
		await env.DB.prepare(
			`INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
			 VALUES ('room', 'cf:47', 'upsert', '{"name":"RecHolidayMarket"}', 10, 'cf', 'cf:room:cf:47:10', 1)`
		).run()
		await env.DB.prepare("INSERT INTO replication_state VALUES ('lamport', '10')").run()
		await env.DB.prepare(
			`INSERT INTO replicated_rooms(replication_id, name, created_at, version, origin, updated_at)
			 VALUES ('cf:47', 'RecHolidayMarket', 1, 10, 'cf', 1)`
		).run()
		await env.DB.prepare(
			`INSERT INTO replicated_room_favorites VALUES ('cf:42', 'cf:47', 1, 10, 'cf')`
		).run()
		const statements = enqueueMigration0035
			.replace(/^\s*--.*$/gm, '')
			.split(/;\s*\n/)
			.map((s) => s.trim())
			.filter(Boolean)
		const applyMigration = () =>
			env.DB.batch(statements.map((s) => env.DB.prepare(s)))
		await applyMigration()
		await applyMigration() // idempotent re-run
		const deletes = await env.DB.prepare(
			"SELECT entity_id, version, payload FROM outbox WHERE entity = 'room' AND op = 'delete'"
		).all<{ entity_id: string; version: number; payload: string }>()
		expect(deletes.results).toHaveLength(1)
		expect(deletes.results?.[0]?.entity_id).toBe('cf:47')
		expect(deletes.results?.[0]?.version).toBe(11)
		expect(JSON.parse(deletes.results![0]!.payload)).toEqual({
			roomId: 47,
			name: 'RecHolidayMarket',
		})
		const tombstone = await env.DB.prepare(
			"SELECT deleted, version FROM entity_versions WHERE entity = 'room' AND entity_id = 'cf:47'"
		).first<{ deleted: number; version: number }>()
		expect(tombstone).toEqual({ deleted: 1, version: 11 })
		const lamport = await env.DB.prepare(
			"SELECT value FROM replication_state WHERE key = 'lamport'"
		).first<{ value: string }>()
		expect(lamport?.value).toBe('11')
		const shadows = await env.DB.prepare(
			`SELECT (SELECT COUNT(*) FROM replicated_rooms WHERE replication_id = 'cf:47')
			 + (SELECT COUNT(*) FROM replicated_room_favorites WHERE room_replication_id = 'cf:47') AS n`
		).first<{ n: number }>()
		expect(shadows?.n).toBe(0)
	})

	test('backfill snapshots once, includes KV settings, force re-emits', async () => {
		await createSourceTables()
		await env.DB.prepare(`INSERT INTO account (data) VALUES (?1)`)
			.bind(JSON.stringify({
				accountId: 43, username: 'BackfillUser', displayName: 'BF',
				createdAt: '2026-12-20T00:00:00Z',
			})).run()
		await env.DB.prepare(
			`INSERT INTO announcement (announcement_id, title, body, created_by, created_at)
			 VALUES (515001, 'Old', 'News', 43, '2026-12-20 00:00:00')`
		).run()
		// Simulate pre-replication rows: wipe what the triggers just wrote.
		await env.DB.prepare(`DELETE FROM outbox`).run()
		await env.DB.prepare(`DELETE FROM entity_versions`).run()
		await env.DB.prepare(`DELETE FROM replication_state`).run()

		const fakeKv = {
			list: async () => ({
				keys: [{ name: 'player:43' }, { name: 'player:1' }],
				list_complete: true,
			}),
			get: async () => ({ theme: 'dark', volume: '5' }),
		} as never
		const first = await backfillReplicationSnapshot(env.DB, 'cf', { settingsKv: fakeKv })
		expect(first.alreadyDone).toBe(false)
		expect(first.enqueued.account).toBe(1)
		expect(first.enqueued.announcement).toBe(1)
		expect(first.enqueued.settings).toBe(2)
		const events = await outboxEvents()
		expect(events.map((e) => e.entity)).toEqual([
			'account', 'announcement', 'settings', 'settings',
		])
		expect(events[0]?.payload.username).toBe('BackfillUser')

		const second = await backfillReplicationSnapshot(env.DB, 'cf', { settingsKv: fakeKv })
		expect(second).toMatchObject({ alreadyDone: true, total: 0 })
		const forced = await backfillReplicationSnapshot(env.DB, 'cf', { force: true })
		expect(forced.alreadyDone).toBe(false)
		expect(forced.enqueued.account).toBe(1)

		// Endpoint is token-gated and reports alreadyDone without force.
		const res = await post('/replication/backfill', {})
		expect(res.status).toBe(200)
		expect(((await res.json()) as { alreadyDone: boolean }).alreadyDone).toBe(true)
		const status = (await (await call('/replication/status', { headers: auth })).json()) as {
			backfillDone: boolean
			enqueueTriggers: number
		}
		expect(status.backfillDone).toBe(true)
		expect(status.enqueueTriggers).toBeGreaterThanOrEqual(20)
	})
})
