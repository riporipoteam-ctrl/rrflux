import { adminSecretsStore, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { beforeAll, describe, expect, test } from 'vitest'

import '../../accounts.app'

import { RELATIONSHIP_SCHEMA_DDL, SCHEMA_DDL } from '@repo/domain'

import { SCHEMA_DDL as MESSAGE_SCHEMA_DDL } from '../../../../chat/src/message-db'
import { createThread, postMessage, THREAD_SCHEMA_DDL } from '../../../../chat/src/thread-db'
import { FLUXSOCIAL_SCHEMA_DDL, issueWebsiteSession } from '../../fluxsocial-db'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'

// Website player (has a Flux Social session) and a game-only player (account
// row only — never linked a website session). The whole point of the lane:
// the website inbox is the game inbox, so a game-only target is reachable.
const ME = 4201
const GAME_ONLY = 7701

let session = ''
let seededThreadId = 0
let gameMessageId = 0

const auth = () => ({ Authorization: `Bearer ${session}` })

const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
	method: 'POST',
	headers: { 'Content-Type': 'application/json', ...headers },
	body: JSON.stringify(body),
})

type Sent = {
	playerId?: number
	playerIds?: number[]
	notificationType: string
	data: {
		chatMessageId?: number
		chatThreadId?: number
		senderPlayerId?: number
		contents?: string
	}
}

const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')
const hubSent = async (): Promise<Sent[]> =>
	(await (await hub().fetch('http://do/all')).json()) as Sent[]
const hubClear = async () => {
	await hub().fetch('http://do/', { method: 'DELETE' })
}

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create('test-signing-key')
	for (const stmt of SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of FLUXSOCIAL_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of THREAD_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of MESSAGE_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of RELATIONSHIP_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	const insert = env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
	await env.DB.batch([
		insert.bind(
			JSON.stringify({ accountId: ME, username: 'WebsitePlayer', displayName: 'Website Player' })
		),
		insert.bind(
			JSON.stringify({ accountId: GAME_ONLY, username: 'GameOnlyPlayer', displayName: 'Game Only' })
		),
	])
	// Friends-only: GAME_ONLY is an actual friend (type 3); STRANGER is not.
	await env.DB.batch([
		env.DB.prepare(
			'INSERT OR IGNORE INTO account (data) VALUES (?1)'
		).bind(JSON.stringify({ accountId: 7703, username: 'StrangerPlayer' })),
		env.DB.prepare(
			'INSERT INTO relationship (requester_id, target_id, relationship_type) VALUES (?1, ?2, 3)'
		).bind(ME, GAME_ONLY),
	])
	session = await issueWebsiteSession(env.DB, ME)
	// An in-game thread: the game-only player started it and sent a message
	// the website player has not read.
	seededThreadId = await createThread(env.DB, [ME, GAME_ONLY], null, GAME_ONLY)
	const gameMessage = await postMessage(env.DB, {
		chatThreadId: seededThreadId,
		senderPlayerId: GAME_ONLY,
		contents: JSON.stringify({ Type: 0, Version: 1, Data: 'hi from the game' }),
	})
	gameMessageId = gameMessage.chatMessageId
})

describe('Flux Social messages (website session over the game inbox)', () => {
	test('unauthorized: no token and a bogus token both 401 on every route', async () => {
		for (const init of [{}, { headers: { Authorization: 'Bearer not-a-session' } }]) {
			const list = await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, init)
			expect(list.status).toBe(401)
			const send = await exports.default.fetch(
				`${ORIGIN}/fluxsocial/messages/threads/${seededThreadId}`,
				postJson({ text: 'nope' }, init.headers ?? {})
			)
			expect(send.status).toBe(401)
		}
	})

	test('list shows the in-game thread with unreadCount and latest message', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, {
			headers: auth(),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			me: number
			threads: Array<{
				chatThreadId: number
				playerIds: number[]
				unreadCount: number
				otherReadMessageId: number
				latestMessage: { chatMessageId: number; contents: string } | null
			}>
		}
		expect(body.me).toBe(ME)
		const thread = body.threads.find((t) => t.chatThreadId === seededThreadId)
		expect(thread).toBeDefined()
		expect(thread?.playerIds).toEqual(expect.arrayContaining([ME, GAME_ONLY]))
		// The game message is unread (the -5 started-chat notice does not count).
		expect(thread?.unreadCount).toBe(1)
		expect(thread?.latestMessage?.chatMessageId).toBe(gameMessageId)
		expect(JSON.parse(thread?.latestMessage?.contents ?? '{}').Data).toBe('hi from the game')
	})

	test('history returns the thread and its messages, newest first', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads/${seededThreadId}`,
			{ headers: auth() }
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			thread: { chatThreadId: number }
			messages: Array<{ chatMessageId: number; senderPlayerId: number }>
		}
		expect(body.thread.chatThreadId).toBe(seededThreadId)
		expect(body.messages[0]?.chatMessageId).toBe(gameMessageId)
		expect(body.messages[0]?.senderPlayerId).toBe(GAME_ONLY)
	})

	test('a thread the caller is not in 404s', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads/999999`, {
			headers: auth(),
		})
		expect(res.status).toBe(404)
	})

	test('send posts the game envelope, pushes ChatMessageReceived to every member, advances my read pointer', async () => {
		await hubClear()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads/${seededThreadId}`,
			postJson({ text: 'hello from the website' }, auth())
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			message: { chatMessageId: number; senderPlayerId: number; contents: string }
			thread: { unreadCount: number; lastReadMessageId: number }
		}
		expect(body.message.senderPlayerId).toBe(ME)
		expect(JSON.parse(body.message.contents)).toEqual({
			Type: 0,
			Version: 1,
			Data: 'hello from the website',
		})
		// Sender read-pointer advanced past everything, unread cleared.
		expect(body.thread.lastReadMessageId).toBe(body.message.chatMessageId)
		expect(body.thread.unreadCount).toBe(0)

		// The push the game client receives: whole member list, sender included.
		const sent = await hubSent()
		const push = sent.find((n) => n.notificationType === 'ChatMessageReceived')
		expect(push).toBeDefined()
		expect(push?.playerIds).toEqual(expect.arrayContaining([ME, GAME_ONLY]))
		expect(push?.data.chatMessageId).toBe(body.message.chatMessageId)
		expect(push?.data.chatThreadId).toBe(seededThreadId)
		expect(push?.data.senderPlayerId).toBe(ME)
	})

	test('read moves the shared pointer and the list badge clears', async () => {
		// A fresh game message makes the thread unread again…
		const fresh = await postMessage(env.DB, {
			chatThreadId: seededThreadId,
			senderPlayerId: GAME_ONLY,
			contents: JSON.stringify({ Type: 0, Version: 1, Data: 'another one' }),
		})
		const before = (await (
			await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, { headers: auth() })
		).json()) as { threads: Array<{ chatThreadId: number; unreadCount: number }> }
		expect(before.threads.find((t) => t.chatThreadId === seededThreadId)?.unreadCount).toBe(1)

		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads/${seededThreadId}/read`,
			postJson({ messageId: fresh.chatMessageId }, auth())
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, lastReadMessageId: fresh.chatMessageId })

		const after = (await (
			await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, { headers: auth() })
		).json()) as { threads: Array<{ chatThreadId: number; unreadCount: number }> }
		expect(after.threads.find((t) => t.chatThreadId === seededThreadId)?.unreadCount).toBe(0)
	})

	test('create fetch-or-creates the exact member set for a game-only target', async () => {
		// Same pair as the seeded thread → existing thread, not a duplicate.
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads`,
			postJson({ playerIds: [GAME_ONLY] }, auth())
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			created: boolean
			thread: { chatThreadId: number; playerIds: number[] }
			message: unknown
		}
		expect(body.created).toBe(false)
		expect(body.thread.chatThreadId).toBe(seededThreadId)
		expect(body.message).toBeNull()
	})

	test('create with text to a new game-only target opens a thread and pushes it', async () => {
		const NEW_TARGET = 7702
		await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
			.bind(JSON.stringify({ accountId: NEW_TARGET, username: 'NewGamePlayer' }))
			.run()
		await env.DB.prepare(
			'INSERT INTO relationship (requester_id, target_id, relationship_type) VALUES (?1, ?2, 3)'
		)
			.bind(NEW_TARGET, ME)
			.run()
		await hubClear()
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads`,
			postJson({ playerIds: [NEW_TARGET], text: 'first message' }, auth())
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			created: boolean
			thread: { chatThreadId: number; playerIds: number[] }
			message: { contents: string } | null
		}
		expect(body.created).toBe(true)
		expect(body.thread.playerIds).toEqual(expect.arrayContaining([ME, NEW_TARGET]))
		expect(JSON.parse(body.message?.contents ?? '{}').Data).toBe('first message')
		// Both the started-chat notice and the message were pushed in-game.
		const pushes = (await hubSent()).filter((n) => n.notificationType === 'ChatMessageReceived')
		expect(pushes.length).toBe(2)
		expect(pushes.every((n) => n.playerIds?.includes(NEW_TARGET))).toBe(true)
	})

	test('create rejects a target that is not a real game account', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads`,
			postJson({ playerIds: [999999], text: 'anyone there?' }, auth())
		)
		expect(res.status).toBe(404)
	})

	test('send rejects empty text', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads/${seededThreadId}`,
			postJson({ text: '   ' }, auth())
		)
		expect(res.status).toBe(400)
	})

	test('friends endpoint lists actual friends only', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/friends`, {
			headers: auth(),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			friendIds: number[]
			friends: Array<{ accountId: number; username: string }>
		}
		expect(body.friendIds).toContain(GAME_ONLY)
		expect(body.friendIds).not.toContain(7703)
		expect(body.friends.find((f) => f.accountId === GAME_ONLY)?.username).toBe('GameOnlyPlayer')
	})

	test('friends-only: creating a DM with a non-friend 403s, no thread made', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads`,
			postJson({ playerIds: [7703], text: 'hi stranger' }, auth())
		)
		expect(res.status).toBe(403)
		const list = (await (
			await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, { headers: auth() })
		).json()) as { threads: Array<{ playerIds: number[] }> }
		expect(list.threads.some((t) => t.playerIds.includes(7703))).toBe(false)
	})

	test('friends-only: existing non-friend DM is read-only (canMessage false, send 403)', async () => {
		// The game itself created this thread before the rule / via a party.
		const strangerThreadId = await createThread(env.DB, [ME, 7703], null, 7703)
		await postMessage(env.DB, {
			chatThreadId: strangerThreadId,
			senderPlayerId: 7703,
			contents: JSON.stringify({ Type: 0, Version: 1, Data: 'old message' }),
		})
		const list = (await (
			await exports.default.fetch(`${ORIGIN}/fluxsocial/messages/threads`, { headers: auth() })
		).json()) as { threads: Array<{ chatThreadId: number; canMessage: boolean }> }
		expect(list.threads.find((t) => t.chatThreadId === strangerThreadId)?.canMessage).toBe(false)
		expect(list.threads.find((t) => t.chatThreadId === seededThreadId)?.canMessage).toBe(true)

		const send = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads/${strangerThreadId}`,
			postJson({ text: 'reply' }, auth())
		)
		expect(send.status).toBe(403)

		// Re-opening it (no text) returns the read-only thread, not an error.
		const open = await exports.default.fetch(
			`${ORIGIN}/fluxsocial/messages/threads`,
			postJson({ playerIds: [7703] }, auth())
		)
		expect(open.status).toBe(200)
		const openBody = (await open.json()) as { thread: { chatThreadId: number; canMessage: boolean } }
		expect(openBody.thread.chatThreadId).toBe(strangerThreadId)
		expect(openBody.thread.canMessage).toBe(false)
	})
})
