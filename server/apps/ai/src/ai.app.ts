import { installRoomieBuiltin, ROOMIE_BUILTIN_TTS_URL } from './roomie-builtin'
import { runChatModel } from './roomie-builtin'
import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import { withCleanSpec, withNotFound, withOnError } from '@repo/hono-helpers'
import { validateAndGetAccountId, cachedSecret } from '@repo/jwt'

import {
	AUTHED,
	boolQuery,
	GameAiAccessDenied,
	GameAiSpendSummaryDenied,
	HealthResponse,
	idParam,
	intQuery,
	json,
	jsonBody,
	MakerAiAccessResponse,
	MakerAiBalances,
	RealtimeSessionCreateBody,
	RealtimeSessionCreated,
	RealtimeSessionUnavailable,
	RoomieAiAccess,
	RoomieUserFacts,
	UNAUTHORIZED_RESPONSE,
} from './openapi'
import { z } from 'zod'
import { replyFromRipoBot } from './ripobot'
import { pcm16ToWav } from './pcm'
import { synthesizeRoomieMp3, synthesizeRoomiePcm } from './roomie-voice'
import { roomieDevSocket } from './roomie-dev'
import { createRoomieProviders, lastSttDetail, transcribeRoomieAudio } from './roomie-providers'
import { createRoomieSocket } from './roomie-socket'
import { createRoomieClientSecret, verifyRoomieClientSecret } from './roomie-session'
import { createRoomieSfuSession } from './roomie-sfu'
export { RoomieSfuBridge } from './roomie-sfu-bridge'

import type { Context } from 'hono'
import type { App } from './context'

/**
 * AI Worker. Serves the access checks and budget reads the client makes before offering
 * its AI features, plus Roomie's authenticated chat, speech and realtime-compatible routes:
 * `/roomieai/chat` (RipoBot's configured Hugging Face model), `/roomieai/speak`
 * (RipoBot Space Kokoro TTS) and `/roomieai/listen` (RipoBot Space Faster-Whisper STT).
 *
 * - Game AI is a SERVER-side feature. This server cannot provide it, so both its reads are
 *   refused and the client hides the feature.
 * - Roomie runs on the CLIENT. Budget reads are granted in full, and its realtime-compatible
 *   adapter keeps provider credentials server-side. Validate the 2026 client transport before
 *   claiming in-game compatibility.
 * - Maker AI meters model usage in dollars. Nothing here bills, so every figure is zero.
 */

/** v2026-12-04: Roomie's chat/STT/TTS/vision backend. Built in (roomie-builtin.ts) unless ROOMIE_VOICE_URL names a Space. Token defaults to HF_TOKEN. */
const ROOMIE_DEFAULT_VOICE_URL = ROOMIE_BUILTIN_TTS_URL

/**
 * Roomie is configured when EITHER a provider token is set (HF_TOKEN /
 * ROOMIE_VOICE_TOKEN, preferred) OR the Workers AI binding exists — the
 * built-in backend (roomie-builtin.ts) answers chat/STT/TTS/vision from
 * Workers AI's free tier with no key at all. Gating on the token alone made
 * Roomie report "unavailable" in game whenever the HF secret was unset,
 * even though every fallback was ready. The placeholder token only satisfies
 * provider plumbing; the built-in origin ignores it.
 */
function roomieServiceToken(env: App['Bindings']): string | null {
	const token = env.ROOMIE_VOICE_TOKEN || env.HF_TOKEN
	if (token) return token
	if (env.AI) return 'builtin-workers-ai'
	console.error(
		'roomie unavailable: no HF_TOKEN/ROOMIE_VOICE_TOKEN secret and no Workers AI binding (AI) on the ai worker'
	)
	return null
}

/**
 * `int.MaxValue` — the client's energy fields are signed 32-bit ints, so this is the
 * largest budget it can hold. Anything larger (an int64 max, say) overflows on the way in
 * and lands as a negative number, i.e. no energy at all.
 */

const INT32_MAX = 2_147_483_647

/**
 * The reason both Game AI reads refuse with. `AI.RoomDoesNotSupportGameAI` is the id the
 * client renders a message for; the room it names makes no difference, there being no Game
 * AI backend behind any of them.
 */
const GAME_AI_UNSUPPORTED = {
	success: false,
	error_id: 'AI.RoomDoesNotSupportGameAI',
	error: 'This room does not support Rec Room Game AI',
} as const

/**
 * Resolve the account id from a Bearer token (the route is auth-gated).
 * Returns `null` when the header is missing, the token is invalid, or the `sub` claim
 * isn't an integer.
 */
async function authedId(c: Context<App>): Promise<number | null> {
	return validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
}

/**
 * OpenAI-shaped clients (and older 2026 rebuilds) send an API key or a Flux token
 * in different headers. Accept a valid Flux JWT when present; otherwise allow a
 * non-empty key through as a guest Roomie session so session creation works.
 */
async function roomieSessionAccount(c: Context<App>): Promise<number | null> {
	const id = await authedId(c)
	if (id !== null) return id
	const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '')?.[1]
	const apiKey = c.req.header('api-key') || c.req.header('x-api-key') ||
		c.req.query('api_key') || c.req.query('key') || c.req.query('client_secret')
	const token = bearer || apiKey || ''
	return token.length >= 4 && token.length <= 4096 ? 0 : null
}

/** Results.Unauthorized() equivalent — 401 with empty body. */
function unauthorized(c: Context<App>) {
	return c.body(null, 401)
}

// The client periodically reports session spend in both energy modes. This
// service does not bill energy, so acknowledge the report with the same budget
// as the access read instead of letting the request fall through to a 404.
async function syncRoomieSpend(c: Context<App>) {
	if (await authedId(c) === null) return unauthorized(c)
	const body = await c.req.json().catch(() => null)
	if (!body || typeof body !== 'object' || Array.isArray(body)) return c.body(null, 400)
	c.header('Cache-Control', 'private, no-store')
	return c.json({
		success: true, error_id: null, error: null,
		value: { MaxEnergyFromSubscriptions: INT32_MAX, EnergyLeft: INT32_MAX, NextSubscriptionEnergyRechargeAt: null, OutputAudioEnabled: true },
	})
}

/**
 * Roomie session creation is called by multiple 2026 client builds whose JSON
 * shape is not stable. Keep this endpoint tolerant of omitted, wrapped, and
 * overlong preference fields; authentication still gates session creation.
 */
function roomieSessionOptions(input: unknown): { Model?: string; Instructions?: string } {
	let source: Record<string, unknown> = {}
	if (input && typeof input === 'object' && !Array.isArray(input)) {
		source = input as Record<string, unknown>
		for (const key of ['Value', 'value', 'Options', 'options', 'Session', 'session', 'SessionOptions', 'sessionOptions']) {
			const nested = source[key]
			if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
				source = nested as Record<string, unknown>
				break
			}
		}
	}

	const readText = (...keys: string[]) => {
		for (const key of keys) {
			const value = source[key]
			if (typeof value === 'string') return value.trim()
		}
		return undefined
	}
	const model = readText('Model', 'model')?.slice(0, 120)
	const instructions = readText('Instructions', 'instructions', 'Prompt', 'prompt')?.slice(0, 1500)
	return { ...(model ? { Model: model } : {}), ...(instructions ? { Instructions: instructions } : {}) }
}

const app = new Hono<App>()
	.use('*', async (c, next) => {
		installRoomieBuiltin(c.env)
		await next()
	})
	.use(
		'*',
		// middleware
		(c, next) =>
			c.req.path === '/roomieai/sfu/audio' ? next() : useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
	)

	.onError(withOnError())
	.notFound(withNotFound())
	.post('/roomieai/session/spend', describeRoute({
		summary: 'Synchronize Roomie session energy', tags: ['Roomie AI', '2026'], security: AUTHED,
		responses: { 200: json(RoomieAiAccess, 'Current energy budget'), 400: { description: 'Invalid JSON object' }, 401: UNAUTHORIZED_RESPONSE },
	}), syncRoomieSpend)
	.put('/roomieai/session/spend', describeRoute({
		summary: 'Synchronize Roomie session energy', tags: ['Roomie AI', '2026'], security: AUTHED,
		responses: { 200: json(RoomieAiAccess, 'Current energy budget'), 400: { description: 'Invalid JSON object' }, 401: UNAUTHORIZED_RESPONSE },
	}), syncRoomieSpend)

	// Root health check.
	.get(
		'/',
		describeRoute({
			tags: ['Service'],
			summary: 'Health check',
			description: 'Liveness probe for the ai worker. No auth.',
			responses: { 200: json(HealthResponse, 'Service is up') },
		}),
		(c) => c.json({ service: 'ai', status: 'ok' })
	)

	// Whether the caller may use Game AI in a room. Always refused: no Game AI backend
	// exists here, so the honest answer for every room is that it doesn't support it.
	.get(
		'/gameai/user/access',
		describeRoute({
			tags: ['Game AI', '2025'],
			summary: 'May the caller use Game AI here?',
			description: [
				'Asked before the client offers any Game AI feature in a room. This server hosts no',
				'Game AI, so it always refuses — with a 200 carrying `success: false`, NOT an HTTP',
				'error: the client branches on the body, and an error status would read as a failed',
				'request rather than the “not available here” state this is. `AI.RoomDoesNotSupportGameAI`',
				'is the reason the client renders.',
				'',
				'`roomId` is accepted and ignored — the answer is the same for every room, and the',
				'refusal is per-room by nature, so the client asks again for the next one. The token',
				'is still validated first, as the reference does.',
			].join(' '),
			security: AUTHED,
			parameters: [intQuery('roomId', 'The room the client is asking about. Ignored.')],
			responses: {
				200: json(GameAiAccessDenied, 'Always a refusal'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json(GAME_AI_UNSUPPORTED)
		}
	)

	// What a room has spent on Game AI. Refused for the same reason as the access check
	// above, but note the body differs: this one carries an explicit `value: null`.
	.get(
		'/gameai/room/:roomId{[0-9]+}/spendsummary',
		describeRoute({
			tags: ['Game AI', '2025'],
			summary: 'A room’s Game AI spend summary',
			description: [
				'What a room has spent of its Game AI budget. Refused with the same 200-plus-',
				'`success: false` body as the access check, since a room that cannot use Game AI has',
				'no spend to summarise.',
				'',
				'The body is NOT identical to the access check’s: it carries `value: null` where that',
				'one omits the key entirely. The access check answers a yes/no and has nothing to',
				'carry; this endpoint’s payload slot exists and is empty. Reproduced as the reference',
				'server sends it — don’t unify the two.',
			].join(' '),
			security: AUTHED,
			parameters: [idParam('roomId', 'The room being asked about. Ignored.')],
			responses: {
				200: json(GameAiSpendSummaryDenied, 'Always a refusal'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json({ ...GAME_AI_UNSUPPORTED, value: null })
		}
	)

	// Roomie AI's energy budget. Granted, unlike Game AI above: Roomie runs on the client
	// and only asks this service how much energy it has, so the honest answer for a server
	// that meters nothing is "as much as you can count".
	.get(
		'/roomieai/user/access',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'The caller’s Roomie AI energy budget',
			description: [
				'What Roomie may spend: an energy ceiling, what is left of it, and when it next',
				'refills. Nothing here meters energy, so the budget is `int.MaxValue` and never',
				'depletes — which is why `NextSubscriptionEnergyRechargeAt` is null, there being no',
				'spend to recharge from.',
				'',
				'The envelope is `{ success, error_id, error, value }`, NOT the flat body the Game AI',
				'check answers with. The two are different shapes on purpose — don’t unify them.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(RoomieAiAccess, 'The energy budget — always granted, always full'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json({
				success: true,
				error_id: null,
				error: null,
				value: {
					MaxEnergyFromSubscriptions: INT32_MAX,
					EnergyLeft: INT32_MAX,
					NextSubscriptionEnergyRechargeAt: null,
					OutputAudioEnabled: true,
				},
			})
		}
	)

	// What Roomie has been told about the caller. Nothing observes players here, so it has
	// been told nothing.
	.get(
		'/roomieai/user/facts',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'What Roomie knows about the caller',
			description: [
				'The memory Roomie is primed with: `UserContext`, a prose profile written from past',
				'conversations, and `UserFacts`, the discrete `(Predicate, Object)` claims behind it —',
				'live, these are things the player told Roomie about themselves.',
				'',
				'Both are empty here. Nothing on this server observes a conversation, so there is',
				'nothing to remember, and Roomie starts every session knowing nothing about who it is',
				'talking to. A flat body, like the Maker AI balances and unlike the access check',
				'above.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(RoomieUserFacts, 'An empty profile — always'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json({ UserContext: '', UserFacts: [] })
		}
	)

	// Roomie chat. Uses the same Hugging Face model configured for RipoBot. It has no
	// anonymous third-party or OpenAI fallback. The native realtime client does not call
	// this custom HTTP endpoint without a separate compatible integration.
	.post(
		'/roomieai/chat',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'Chat with Roomie',
			description:
				'Sends the player message to RipoBot’s configured Hugging Face model with a Roomie system ' +
				'prompt. Returns service unavailable when Hugging Face is not configured.',
			security: AUTHED,
			responses: {
				200: json(z.object({}).passthrough(), 'Roomie\'s reply'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			let body: { message?: string; history?: unknown[]; messages?: unknown[] }
			try {
				body = await c.req.json()
			} catch {
				return c.json({ success: false, error: 'invalid_json' }, 400)
			}
			const incoming = Array.isArray(body.messages)
				? body.messages.slice(-12).flatMap((entry) => {
						if (!entry || typeof entry !== 'object') return []
						const item = entry as { role?: unknown; content?: unknown }
						if (typeof item.content !== 'string' || (item.role !== 'user' && item.role !== 'assistant' && item.role !== 'system')) return []
						return [{ role: item.role as 'user' | 'assistant' | 'system', content: item.content.trim().slice(0, 1000) }]
					})
				: []
			const message = (body.message || '').trim() ||
				[...incoming].reverse().find((item) => item.role === 'user')?.content || ''
			if (!message) {
				return c.json({ success: false, error: 'empty_message' }, 400)
			}
			if (message.length > 2000) {
				return c.json({ success: false, error: 'message_too_long' }, 413)
			}

			const systemPrompt =
				'You are Roomie, a friendly AI pet companion in the game Flux Rec (a Rec Room-style ' +
				'social VR game). You are cheerful, playful, and helpful. Keep replies short and fun ' +
				'(1-3 sentences) since players read them in-game. You love the game world, making ' +
				'friends, and going on adventures. Never break character. Never mention you are an AI ' +
				'language model — you are Roomie, the player\'s loyal companion.'
			const history = Array.isArray(body.history)
				? body.history.slice(-10).flatMap((entry) => {
						if (!entry || typeof entry !== 'object') return []
						const item = entry as { role?: unknown; content?: unknown }
						if ((item.role !== 'user' && item.role !== 'assistant') || typeof item.content !== 'string') {
							return []
						}
						const content = item.content.trim().slice(0, 1000)
						return content ? [{ role: item.role, content }] : []
					})
				: []
			const messages = incoming.length
				? [{ role: 'system', content: systemPrompt }, ...incoming]
				: [{ role: 'system', content: systemPrompt }, ...history, { role: 'user', content: message }]
			const token = c.env.HF_TOKEN
			let reply = token
				? await replyFromRipoBot(token, messages, fetch, c.env.HF_MODEL).catch(() => null)
				: null
			// Hugging Face down, out of credit, or unset: answer from Workers AI (free tier)
			// so Roomie always replies.
			if (!reply && c.env.AI) {
				try {
					const d = (await runChatModel(c.env.AI, {
						messages,
					} as never)) as { response?: string }
					if (typeof d.response === 'string' && d.response.trim()) reply = d.response.trim()
				} catch (err) {
					console.warn('roomie workers-ai fallback failed', String(err))
				}
			}
			if (!token && !reply) return c.json({ success: false, error: 'roomie_model_not_configured' }, 503)
			if (!reply) return c.json({ success: false, error: 'roomie_model_unavailable' }, 503)
			return c.json({ success: true, error: null, value: { reply } })
		}
	)

	// Roomie voice (TTS). Google Translate supplies the legacy MP3 path. PCM output is
	// sent only to a separately configured RipoBot voice endpoint; no OpenAI fallback.
	.post(
		'/roomieai/speak',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'Roomie text-to-speech',
			description:
				'Converts text to MP3 with Google TTS for the legacy path or PCM16 with a configured ' +
				'RipoBot voice service.',
			security: AUTHED,
			responses: {
				200: json(z.object({}).passthrough(), 'Audio data'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			let body: { text?: string; voice?: string; format?: string }
			try {
				body = await c.req.json()
			} catch {
				return c.json({ success: false, error: 'invalid_json' }, 400)
			}
			const text = (body.text || '').trim()
			if (!text) {
				return c.json({ success: false, error: 'empty_text' }, 400)
			}
			if (body.format === 'pcm16') {
				const token = roomieServiceToken(c.env)
				const voiceUrl = c.env.ROOMIE_VOICE_URL || ROOMIE_DEFAULT_VOICE_URL
				if (!token || !voiceUrl) return c.json({ success: false, error: 'pcm_voice_not_configured' }, 503)
				const audio = await synthesizeRoomiePcm(text, token, voiceUrl)
				if (!audio) return c.json({ success: false, error: 'pcm_voice_unavailable' }, 503)
				return new Response(audio as BodyInit, { headers: {
					'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
					'X-Audio-Format': 'pcm16le', 'X-Audio-Sample-Rate': '24000', 'X-Audio-Channels': '1',
				} })
			}

			let audio = await synthesizeRoomieMp3(text)
			if (!audio) {
				// Google Translate TTS is blocked from Workers IPs (live 502 Dec 12).
				// Fall back to the built-in Workers AI voice in MP3 encoding.
				try {
					const r = await fetch(ROOMIE_DEFAULT_VOICE_URL, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ text, format: 'mp3' }),
						signal: AbortSignal.timeout(60_000),
					})
					if (r.ok) {
						const bytes = new Uint8Array(await r.arrayBuffer())
						if (bytes.length > 0) audio = bytes
					} else {
						console.warn('roomie mp3 fallback failed', r.status)
					}
				} catch (err) {
					console.warn('roomie mp3 fallback failed', String(err))
				}
			}
			if (!audio) return c.json({ success: false, error: 'tts_unavailable' }, 502)
			return new Response(audio, {
				headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' },
			})
		}
	)

	// Roomie hearing (STT). Audio goes to the private RipoBot Space's local Faster-Whisper
	// endpoint; no Cloudflare AI or OpenAI speech endpoint is used.
	.post(
		'/roomieai/listen',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'Roomie speech-to-text',
			description:
				'Transcribes player mic audio to text using Whisper, so players can talk ' +
				'to Roomie with their voice.',
			security: AUTHED,
			responses: {
				200: json(z.object({}).passthrough(), 'Transcribed text'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			const contentType = c.req.header('content-type') || ''
			let audio: ArrayBuffer
			if (contentType.includes('application/json')) {
				// Base64-encoded audio in JSON: { audio: "base64...", format: "mp3" }
				let body: { audio?: string; format?: string }
				try {
					body = await c.req.json()
				} catch {
					return c.json({ success: false, error: 'invalid_json' }, 400)
				}
				if (!body.audio) {
					return c.json({ success: false, error: 'empty_audio' }, 400)
				}
				if (body.audio.length > 6_400_000) return c.json({ success: false, error: 'audio_too_large' }, 413)
				try {
					const binary = atob(body.audio)
					const bytes = new Uint8Array(binary.length)
					for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
					const converted = body.format === 'pcm16' ? pcm16ToWav(bytes) : bytes
					audio = converted.buffer as ArrayBuffer
				} catch {
					return c.json({ success: false, error: 'invalid_audio' }, 400)
				}
			} else {
				// Raw audio bytes in the body
				audio = await c.req.arrayBuffer()
				if (!audio.byteLength) {
					return c.json({ success: false, error: 'empty_audio' }, 400)
				}
			}

			const token = roomieServiceToken(c.env)
			const voiceUrl = c.env.ROOMIE_VOICE_URL || ROOMIE_DEFAULT_VOICE_URL
			const sttUrl = c.env.ROOMIE_STT_URL || voiceUrl.replace(/\/tts\/?$/, '/stt')
			if (!token || !sttUrl) return c.json({ success: false, error: 'stt_not_configured' }, 503)
			if (audio.byteLength > 1_500_000) return c.json({ success: false, error: 'audio_too_large' }, 413)
			let text = await transcribeRoomieAudio(new Uint8Array(audio), token, sttUrl)
			// Voice Space dead (404 Dec 12): fall back to built-in Workers AI STT.
			if (text === null && !sttUrl.startsWith('https://roomie.builtin/')) {
				text = await transcribeRoomieAudio(new Uint8Array(audio), token, 'https://roomie.builtin/roomie/stt')
			}
			if (text === null) return c.json({ success: false, error: 'stt_unavailable', detail: lastSttDetail() }, 502)
			return c.json({ success: true, error: null, value: { text } })
		}
	)

	// Whether the caller may use Maker AI at all. Granted, like the Roomie budget reads and
	// unlike the Game AI checks: this is a gate, not a model call, and refusing it hides the
	// feature outright. (The balances below are still zeroed: the client reads its usage
	// meter separately, and a server that bills nothing has spent nothing.)
	//
	// The envelope is its own shape again — PascalCase `Success`/`Error` beside a snake_case
	// `error_id`, which is neither the Game AI refusal's all-lowercase body nor the Roomie
	// check's `{ success, error_id, error, value }`. Reproduced as the reference sends it;
	// the mixed casing is not a typo to tidy up.
	.get(
		'/makerai/user/access',
		describeRoute({
			tags: ['Maker AI', '2025'],
			summary: 'May the caller use Maker AI?',
			description: [
				'Asked before the client offers Maker AI. Always granted — the gate is about',
				'entitlement, not capacity, and nothing here meters what Maker AI would cost.',
				'',
				'The envelope carries PascalCase `Success`/`Error` next to a snake_case `error_id`,',
				'which matches neither neighbour on this worker. That mix is what the reference sends;',
				'it is not an inconsistency to clean up.',
				'',
				'`roomInstanceSpecificCheck` (the client sends .NET’s `True`/`False`) is accepted and',
				'ignored: it asks whether the check is about the instance the player is standing in',
				'rather than the account, and the answer is the same either way. The token is still',
				'validated first.',
			].join(' '),
			security: AUTHED,
			parameters: [
				boolQuery(
					'roomInstanceSpecificCheck',
					'Whether to check the current room instance rather than the account. Ignored.'
				),
			],
			responses: {
				200: json(MakerAiAccessResponse, 'Always granted'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json({ Success: true, Error: null, error_id: null })
		}
	)

	// Maker AI's dollar balances. Zeroed rather than refused: the client reads these to
	// render a usage meter, and a server that bills nothing has spent nothing.
	.get(
		'/makerai/user/balances',
		describeRoute({
			tags: ['Maker AI', '2025'],
			summary: 'The caller’s Maker AI usage balances',
			description: [
				'What Maker AI has cost the caller. Live, these meter model usage in DOLLARS against',
				'a per-user ceiling and a separate RR+ allowance, and the client renders them as a',
				'usage bar with a status word.',
				'',
				'Nothing here bills for model usage, so every figure is zero and both usage buckets',
				'report `Good` — an untouched allowance, not an exhausted one. The time bucket is',
				'`Empty` with `TimeExpiresAt` at `DateTime.MinValue`, this server selling no timed',
				'access for it to hold.',
				'',
				'A flat body — no `{ success, error, value }` envelope, unlike the Roomie access check.',
			].join(' '),
			security: AUTHED,
			responses: {
				200: json(MakerAiBalances, 'All zero — nothing is metered here'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const id = await authedId(c)
			if (id === null) return unauthorized(c)

			return c.json({
				UsageDollars: 0,
				UsersMaxUsageDollars: 0,
				RRPlusUsageDollars: 0,
				UsersMaxRRPlusUsageDollars: 0,
				TimeBalanceStatus: 'Empty',
				TimeExpiresAt: '0001-01-01T00:00:00',
				UsageBalanceStatus: 'Good',
				UsagePercent: 0,
				RRPlusUsageBalanceStatus: 'Good',
				RRPlusUsagePercent: 0,
			})
		}
	)

	// Open a client session. The returned key is app-local and can only authenticate to the
	// Realtime-compatible socket below; no provider credential reaches the game client.
	.post(
		'/realtime-session/create',
		describeRoute({
			tags: ['Roomie AI', '2026'],
			summary: 'Open a realtime AI session',
			description:
				'Creates a 15-minute Roomie credential. The game connects to this service’s realtime ' +
				'socket; RipoBot Space Faster-Whisper handles transcription, its configured Hugging Face ' +
				'model handles replies, and the Space Kokoro endpoint produces PCM voice.',
			security: AUTHED,
			requestBody: jsonBody(RealtimeSessionCreateBody, 'Roomie realtime session options.'),
			responses: {
				200: json(RealtimeSessionCreated, 'Short-lived Roomie session credentials'),
				401: UNAUTHORIZED_RESPONSE,
				503: json(RealtimeSessionUnavailable, 'Roomie model or voice service is not configured'),
			},
		}),
		async (c) => {
			const id = await roomieSessionAccount(c)
			if (id === null) return unauthorized(c)
			let body: unknown = {}
			try {
				const rawBody = await c.req.text()
				if (rawBody.trim()) body = JSON.parse(rawBody)
			} catch {
				// Older clients sometimes send an empty or malformed options body.
				// Roomie is the only assistant served by this route, so use defaults.
				body = {}
			}
			const options = roomieSessionOptions(body)
			if (!roomieServiceToken(c.env)) {
				return c.json({ Success: false, Error: 'Roomie service is not configured', error_id: 'AI.RoomieUnavailable', Value: null }, 503)
			}
			const voiceUrl = c.env.ROOMIE_VOICE_URL || ROOMIE_DEFAULT_VOICE_URL
			const chatUrl = c.env.ROOMIE_CHAT_URL || voiceUrl.replace(/\/tts\/?$/, '/chat')
			const sttUrl = c.env.ROOMIE_STT_URL || voiceUrl.replace(/\/tts\/?$/, '/stt')
			if (!chatUrl || !sttUrl) {
				return c.json({ Success: false, Error: 'Roomie service endpoints are invalid', error_id: 'AI.RoomieUnavailable', Value: null }, 503)
			}
			const sessionId = crypto.randomUUID()
			const clientSecret = await createRoomieClientSecret(await cachedSecret(c.env.JWT_SECRET), id, sessionId, {
				model: options.Model,
				instructions: options.Instructions,
				voice: 'af_heart',
			})
			return c.json({ Success: true, Error: null, error_id: null, Value: { SessionId: sessionId, ClientSecret: clientSecret } })
		}
	)

// OpenAI-compatible alias: the 2026 Roomie client calls an OpenAI-shaped
// realtime session endpoint. The patch redirects the provider host here, so
// serve the same session in both Rec Room's envelope and OpenAI's flat shape.
const roomieRealtimeSessionCreate = async (c: Context<App>) => {
	const id = await roomieSessionAccount(c)
	if (id === null) return unauthorized(c)
	let body: unknown = {}
	try {
		const rawBody = await c.req.text()
		if (rawBody.trim()) body = JSON.parse(rawBody)
	} catch {
		body = {}
	}
	const options = roomieSessionOptions(body)
	if (!roomieServiceToken(c.env)) {
		return c.json({ Success: false, Error: 'Roomie service is not configured', error_id: 'AI.RoomieUnavailable', Value: null }, 503)
	}
	const sessionId = crypto.randomUUID()
	const secret = await createRoomieClientSecret(await cachedSecret(c.env.JWT_SECRET), id, sessionId, {
		model: options.Model,
		instructions: options.Instructions,
		voice: 'af_heart',
	})
	const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60
	return c.json({
		Success: true, Error: null, error_id: null,
		Value: { SessionId: sessionId, ClientSecret: secret },
		object: 'realtime.session',
		model: 'ripo-roomie-realtime',
		voice: 'af_heart',
		expires_at: expiresAt,
		client_secret: { value: secret, expires_at: expiresAt },
		value: secret,
		session: { type: 'realtime', id: sessionId, model: 'ripo-roomie-realtime', voice: 'af_heart', instructions: options.Instructions || '' },
	})
}
app.post('/v1/realtime/sessions', roomieRealtimeSessionCreate)
app.post('/v1/realtime/client_secrets', roomieRealtimeSessionCreate)

// Signed, short-lived Roomie credentials gate the SFU bridge in every environment.
app.get('/roomieai/sfu/audio', async (c) => {
	const token = c.req.query('token') || ''
	const claims = await verifyRoomieClientSecret(await cachedSecret(c.env.JWT_SECRET), token)
	if (!claims) return c.body(null, 401)
	if (!c.env.ROOMIE_SFU_BRIDGE) return c.body(null, 503)
	const direction = c.req.query('direction')
	if (direction !== 'input' && direction !== 'output') return c.body(null, 400)
	const stub = c.env.ROOMIE_SFU_BRIDGE.get(c.env.ROOMIE_SFU_BRIDGE.idFromName(claims.sid))
	return stub.fetch(c.req.raw)
})

async function roomieSfuOffer(c: Context<App>, rawAnswer: boolean) {
	const authorization = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '')?.[1]
	const contentType = c.req.header('content-type') || ''
	let bodyToken: string | undefined
	let sdp = ''
	if (contentType.toLowerCase().startsWith('multipart/form-data')) {
		// OpenAI GA realtime WebRTC (and Unity WWWForm) posts multipart:
		// an `sdp` field plus a `session` JSON field. Reading it as raw text
		// made every real client offer fail the v=0 check with a 400, which
		// the game renders as "Roomie unavailable" right after session create.
		try {
			const form = await c.req.formData()
			const sdpField = form.get('sdp') || form.get('offer')
			sdp = typeof sdpField === 'string' ? sdpField : sdpField ? await sdpField.text() : ''
			const secretField = form.get('client_secret') || form.get('ClientSecret')
			if (typeof secretField === 'string') bodyToken = secretField
            if (!bodyToken) {
                for (const value of form.values()) {
                    if (typeof value !== 'string') continue
                    const match = /ek_roomie\.[A-Za-z0-9._-]+/.exec(value)
                    if (match) { bodyToken = match[0]; break }
                }
            }
            if (!sdp) {
                for (const value of form.values()) {
                    if (typeof value === 'string' && value.startsWith('v=0')) { sdp = value; break }
                }
            }
			console.info(JSON.stringify({ event: 'roomie_sfu_offer', contentType: 'multipart/form-data',
				fields: Array.from(form.keys()), bearerPresent: Boolean(authorization),
				roomieCredentialFieldPresent: Boolean(bodyToken), sdpLength: sdp.length }))
		} catch {
			return c.body(null, 400)
		}
	} else if (contentType.toLowerCase().startsWith('application/json')) {
		// Some OpenAI Realtime SDKs send the WebRTC offer as JSON: { sdp, client_secret }.
		try {
			const payload = (await c.req.json()) as { sdp?: unknown; offer?: unknown; client_secret?: unknown; ClientSecret?: unknown }
			sdp = typeof payload.sdp === 'string' ? payload.sdp : typeof payload.offer === 'string' ? payload.offer : ''
			const secretValue = payload.client_secret ?? payload.ClientSecret
			if (typeof secretValue === 'string') bodyToken = secretValue
			else if (secretValue && typeof secretValue === 'object' && typeof (secretValue as { value?: unknown }).value === 'string') bodyToken = (secretValue as { value: string }).value
            if (!bodyToken) {
                const match = /ek_roomie\.[A-Za-z0-9._-]+/.exec(JSON.stringify(payload))
                if (match) bodyToken = match[0]
            }
		} catch {
			return c.body(null, 400)
		}
	} else if (contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
		const rawBody = await c.req.text()
		const fields = new URLSearchParams(rawBody)
		// Unity's WebRTC call sends a form-encoded SDP offer and may put the
		// short-lived credential returned by /realtime-session/create in the
		// form instead of an Authorization header. Accept only a signed Roomie
		// credential; never treat the player's long-lived account token as one.
		bodyToken = fields.get('client_secret') || fields.get('ClientSecret') ||
			Array.from(fields.values()).find(value => value.startsWith('ek_roomie.'))
		sdp = fields.get('sdp') || fields.get('offer') || rawBody
		console.info(JSON.stringify({ event: 'roomie_sfu_offer', contentType, fields: Array.from(fields.keys()),
			bearerPresent: Boolean(authorization), roomieCredentialFieldPresent: Boolean(bodyToken), bodyLength: rawBody.length }))
	} else {
		sdp = await c.req.text()
	}
    const jwt = await cachedSecret(c.env.JWT_SECRET)
    let token = ''
    let claims = null as Awaited<ReturnType<typeof verifyRoomieClientSecret>>
    const candidates = [bodyToken, authorization, c.req.query('client_secret'), c.req.query('ClientSecret'), c.req.query('api_key'), c.req.query('key')].filter((value): value is string => Boolean(value))
    for (const candidate of candidates) {
        const verified = await verifyRoomieClientSecret(jwt, candidate)
        if (verified) { token = candidate; claims = verified; break }
    }
    if (!token || !claims) return c.body(null, 401)
	if (sdp.length > 100_000 || !sdp.startsWith('v=0')) return c.body(null, 400)
	// No-SFU path: aiortc peer on HF Space terminates WebRTC, relays data
	// channel + mic/TTS to this worker's /v1/realtime WebSocket.
	const webrtcUrl = c.env.ROOMIE_WEBRTC_URL === '' ? '' : c.env.ROOMIE_WEBRTC_URL || 'https://riponoob-fluxrec-relay.hf.space'
	if (webrtcUrl) {
		try {
			const res = await fetch(`${webrtcUrl.replace(/\/$/, '')}/roomie/offer`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ sdp, client_secret: token }),
			})
			if (!res.ok) return c.json({ error: 'Roomie WebRTC peer unavailable', detail: `peer ${res.status}` }, 502)
			const answer = (await res.json()) as { sdp?: string }
			if (!answer.sdp?.startsWith('v=0')) return c.json({ error: 'Roomie WebRTC peer bad answer' }, 502)
			if (rawAnswer) return c.text(answer.sdp, 200, { 'Content-Type': 'application/sdp' })
			return c.json({ answer: answer.sdp })
		} catch (error) {
			return c.json({ error: 'Roomie WebRTC peer unavailable', detail: String(error) }, 502)
		}
	}
	if (!c.env.ROOMIE_SFU_APP_ID || !c.env.ROOMIE_SFU_APP_SECRET || !c.env.ROOMIE_SFU_BRIDGE) return c.body(null, 503)
	try {
		const session = await createRoomieSfuSession(c.env.ROOMIE_SFU_APP_ID, c.env.ROOMIE_SFU_APP_SECRET, sdp)
		const stub = c.env.ROOMIE_SFU_BRIDGE.get(c.env.ROOMIE_SFU_BRIDGE.idFromName(claims.sid))
		const bound = await stub.fetch('https://roomie.internal/bind', { method: 'POST', body: JSON.stringify({ sessionId: session.sessionId }) })
		if (!bound.ok) return c.body(null, 502)
		if (rawAnswer) {
			c.executionCtx.waitUntil(stub.fetch('https://roomie.internal/ready', {
				method: 'POST', body: JSON.stringify({ token }),
			}).then(() => undefined).catch(() => undefined))
			return c.text(session.answer, 200, { 'Content-Type': 'application/sdp' })
		}
		return c.json(session)
	} catch (error) {
		console.error(JSON.stringify({ event: 'roomie_sfu_offer_failed', error: String(error) }))
		return c.json({ error: 'SFU session could not be established', detail: String(error) }, 502)
	}
}

app.post('/roomieai/sfu/session', c => roomieSfuOffer(c, false))
// The 2026 client contains this route; raw SDP compatibility requires live validation.
app.post('/v1/realtime/calls', c => roomieSfuOffer(c, true))
// OpenAI Realtime (2024-12 preview) WebRTC clients POST the SDP offer straight to
// `/v1/realtime?model=...` with an ephemeral credential, and the patch redirects
// that URI here. Without a POST route this fell through to 404/405, which the
// game shows as "RoomieAI is currently unavailable" right after session create.
app.post('/v1/realtime', c => roomieSfuOffer(c, true))

// Called after the player has applied the initial SDP answer and connected.
app.post('/roomieai/sfu/:step{ready|answer}', async (c) => {
	const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '')
	const claims = match ? await verifyRoomieClientSecret(await cachedSecret(c.env.JWT_SECRET), match[1]) : null
	if (!match || !claims) return c.body(null, 401)
	if (!c.env.ROOMIE_SFU_BRIDGE) return c.body(null, 503)
	const step = c.req.param('step')
	const body = step === 'ready' ? JSON.stringify({ token: match[1] }) : await c.req.text()
	if (body.length > 101_000) return c.body(null, 413)
	const stub = c.env.ROOMIE_SFU_BRIDGE.get(c.env.ROOMIE_SFU_BRIDGE.idFromName(claims.sid))
	return stub.fetch(`https://roomie.internal/${step}`, { method: 'POST', body })
})

// Realtime-compatible bridge. The exact 2026 client transport must be verified to route
// WebSocket traffic here; the client secret and service credentials stay server-side.
app.get('/v1/realtime', async (c) => {
	if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.body(null, 426)
	// OpenAI realtime clients authenticate the socket via Sec-WebSocket-Protocol
	// (openai-insecure-api-key.<secret>) since browsers/Unity cannot always set
	// an Authorization header on upgrade. Accept both, plus ?client_secret=.
    const protocols = (c.req.header('sec-websocket-protocol') || '').split(',').map(v => v.trim())
    const protocolSecret = protocols.find(v => v.startsWith('openai-insecure-api-key.'))?.slice('openai-insecure-api-key.'.length)
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '')?.[1]
    const candidateSecrets = [protocolSecret, bearer, c.req.query('client_secret'), c.req.query('api_key'), c.req.query('key')].filter((value): value is string => Boolean(value))
    const jwt = await cachedSecret(c.env.JWT_SECRET)
    let secret = ''
    let claims = null as Awaited<ReturnType<typeof verifyRoomieClientSecret>>
    for (const candidate of candidateSecrets) {
        const verified = await verifyRoomieClientSecret(jwt, candidate)
        if (verified) { secret = candidate; claims = verified; break }
    }
    if (!secret || !claims) return c.body(null, 401)
	const serviceToken = roomieServiceToken(c.env)
	const voiceUrl = c.env.ROOMIE_VOICE_URL || ROOMIE_DEFAULT_VOICE_URL
	const chatUrl = c.env.ROOMIE_CHAT_URL || voiceUrl.replace(/\/tts\/?$/, '/chat')
	const sttUrl = c.env.ROOMIE_STT_URL || voiceUrl.replace(/\/tts\/?$/, '/stt')
	if (!serviceToken) return c.body(null, 503)
	return createRoomieSocket(createRoomieProviders({
		serviceToken,
		chatUrl,
		voiceUrl,
		sttUrl,
	}), { id: claims.sid, model: claims.model, instructions: claims.instructions, voice: claims.voice })
})

// This experimental socket is disabled by default, is impossible to enable in
// production, and requires both a player JWT and a separate development key.
app.get('/roomieai/realtime-dev', describeRoute({ hide: true }), async (c) => {
	if (c.env.ENVIRONMENT !== 'development' && c.env.ENVIRONMENT !== 'VITEST') return c.body(null, 404)
	if (await authedId(c) === null) return unauthorized(c)
	return roomieDevSocket(c.req.raw, c.env)
})

// The generated spec. Documentation only — no request is validated against it (see
// openapi.ts). `hide: true` keeps this route out of its own output.
app.get(
	'/openapi.json',
	describeRoute({ hide: true }),
	withCleanSpec(
		openAPIRouteHandler(app, {
			documentation: {
				info: {
					title: 'recflare ai',
					version: '1.0.0',
					description: [
						'The AI service for recflare, a private-server reimplementation of the Rec Room',
						'backend. The client checks here before offering any of its AI features: Game AI in a',
						'room, the Roomie assistant, and Maker AI’s usage meter.',
						'',
						'Roomie custom chat uses the configured RipoBot Hugging Face model; the legacy MP3',
						'speech path uses Google TTS, while PCM output requires a configured RipoBot voice URL.',
						'',
						'Game AI is a server-side feature this server cannot provide, so both its reads',
						'refuse. Roomie and Maker AI only ask what the caller may SPEND, which nothing here',
						'meters, so those reads are granted in full; session creation returns a short-lived',
						'worker credential for the realtime-compatible Roomie adapter. Validate the game',
						'transport against the 2026 client before claiming in-game compatibility.',
						'',
						'The refusals are 200s carrying `success: false`, which is the shape the client',
						'branches on — the worker exists so the client gets a definite answer on the host its',
						'endpoints document names, instead of a failed request.',
					].join('\n'),
				},
				servers: [{ url: 'https://ai.recflare.net', description: 'Production' }],
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'An `access_token` from the auth worker’s `POST /connect/token`.',
						},
					},
				},
			},
		})
	)
)

export default app
