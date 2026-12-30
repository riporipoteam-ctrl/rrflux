/**
 * Built-in Roomie backend (2026-12-04). Hugging Face no longer allows new Docker Spaces on
 * the free tier, so Roomie's brain, ears, voice and eyes run from this worker instead of a
 * separate Space:
 *   chat   -> Hugging Face router (HF_TOKEN, HF_MODEL), falls back to Workers AI Llama 3.1
 *   stt    -> Hugging Face Whisper, falls back to Workers AI Whisper
 *   tts    -> Workers AI Deepgram Aura (male "angus" voice), raw PCM16 24 kHz mono
 *   vision -> Hugging Face router VLM, falls back to Workers AI Llama 3.2 11B Vision
 *
 * Every path now has a Workers AI fallback, so Roomie keeps talking, hearing and seeing when
 * the Hugging Face token is missing, rate limited or out of inference credits. The HF token
 * stays the preferred provider when it works.
 *
 * The existing provider code talks HTTP to `ROOMIE_VOICE_URL` (+ /chat, /stt, /vision). When
 * that URL is the built-in origin below, a fetch wrapper answers those calls in-process, so
 * every Roomie path (HTTP /roomieai/*, realtime WebSocket, SFU voice bridge) is wired with no
 * extra hosting. Point ROOMIE_VOICE_URL at a real Space later and this stays out of the way.
 */
import { replyFromRipoBot } from './ripobot'

/**
 * Workers AI chat with model fallback.
 *
 * Live 2026-12-31: Roomie answered every turn with `reply_failed` while STT
 * still transcribed fine. Root cause: Cloudflare removed
 * `@cf/meta/llama-3.1-8b-instruct-fp8`, `@cf/meta/llama-3.2-3b-instruct`
 * (and earlier the plain 8b id) from Workers AI on 2026-11-20 — requests to
 * removed ids fail with HTTP 410 / error 5028, so all three old fallbacks
 * died instantly and the Hugging Face path alone could not carry chat.
 * The ids below are the current catalog's cheap general-chat models
 * (verified against the live Workers AI catalog 2026-12-31); keep several
 * vendors in the list so the next single-model retirement cannot silence
 * Roomie again. Cheapest first to protect the free daily neuron budget.
 */
export const CF_CHAT_MODELS = [
	'@cf/google/gemma-4-26b-a4b-it',
	'@cf/meta/llama-4-scout-17b-16e-instruct',
	'@cf/openai/gpt-oss-20b',
	'@cf/meta/llama-3.3-70b-instruct-fp8-fast',
]

/** Chat text from either Workers AI shape: `{response}` or OpenAI-style choices. */
export function chatResponseText(d: unknown): string {
	if (!d || typeof d !== 'object') return ''
	const flat = (d as { response?: unknown }).response
	if (typeof flat === 'string' && flat.trim()) return flat.trim()
	const choices = (d as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> }).choices
	const content = choices?.[0]?.message?.content ?? choices?.[0]?.text
	return typeof content === 'string' ? content.trim() : ''
}

export async function runChatModel(ai: { run: (model: never, input: never) => Promise<unknown> }, input: unknown): Promise<unknown> {
	// Cap output: Roomie replies are 1-3 sentences, and uncapped generation
	// burns the free daily neuron budget several times faster.
	const capped = input && typeof input === 'object' && !Array.isArray(input)
		? { max_tokens: 256, ...(input as Record<string, unknown>) }
		: input
	let last: unknown = null
	for (const model of CF_CHAT_MODELS) {
		try {
			const d = await ai.run(model as never, capped as never)
			const text = chatResponseText(d)
			if (text) return { response: text }
			last = d
			console.warn('roomie workers-ai model empty', model, JSON.stringify(d)?.slice(0, 200))
		} catch (err) {
			last = err
			console.warn('roomie workers-ai model failed', model, String(err))
		}
	}
	if (last instanceof Error) throw last
	return last ?? {}
}

export const ROOMIE_BUILTIN_ORIGIN = 'https://roomie.builtin'
export const ROOMIE_BUILTIN_TTS_URL = `${ROOMIE_BUILTIN_ORIGIN}/roomie/tts`

type AiBinding = { run(model: string, input: unknown, options?: unknown): Promise<unknown> }
export type RoomieBuiltinEnv = {
	HF_TOKEN?: string
	/** Optional Groq free-tier key (console.groq.com) — chat fallback before Workers AI. */
	GROQ_API_KEY?: string
	GROQ_MODEL?: string
	HF_MODEL?: string
	ROOMIE_VLM?: string
	ROOMIE_CF_VLM?: string
	ROOMIE_TTS_SPEAKER?: string
	AI?: AiBinding
}

const VLMS = ['Qwen/Qwen2.5-VL-7B-Instruct', 'google/gemma-3-27b-it']
/** Workers AI vision models, tried in order when Hugging Face cannot answer. */
// llava-1.5-7b-hf was removed from the catalog with the 2026-11-20 retirements.
const CF_VLMS = ['@cf/meta/llama-3.2-11b-vision-instruct']
const STT_URL = 'https://router.huggingface.co/hf-inference/models/openai/whisper-large-v3-turbo'
/** Largest remote snapshot the vision fallback will download (bytes). */
const MAX_REMOTE_IMAGE = 6 * 1024 * 1024

let originalFetch: typeof fetch | null = null
let currentEnv: RoomieBuiltinEnv = {}

/** Install (once per isolate) the fetch wrapper that serves the built-in origin. */
export function installRoomieBuiltin(env: RoomieBuiltinEnv): void {
	currentEnv = env
	if (originalFetch) return
	originalFetch = globalThis.fetch.bind(globalThis)
	const wrapped = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
		if (url.startsWith(ROOMIE_BUILTIN_ORIGIN + '/')) {
			const req = input instanceof Request ? input : new Request(url, init)
			return handleBuiltin(currentEnv, new URL(url).pathname, req).catch(
				(e) => new Response(JSON.stringify({ error: String(e).slice(0, 200) }), { status: 500 })
			)
		}
		return originalFetch!(input, init)
	}
	globalThis.fetch = wrapped as typeof fetch
}

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function b64(bytes: Uint8Array): string {
	let s = ''
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	return btoa(s)
}

/**
 * A data: URL or raw base64 image as the byte array Workers AI vision models want.
 * Returns null when the payload is a remote URL (see remoteImageBytes) or not valid base64.
 */
function imageBytes(image: string): number[] | null {
	const comma = image.startsWith('data:') ? image.indexOf(',') : -1
	const raw = comma >= 0 ? image.slice(comma + 1) : image
	if (/^https?:/i.test(raw)) return null
	try {
		const bin = atob(raw)
		const out = new Array<number>(bin.length)
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
		return out
	} catch {
		return null
	}
}

/**
 * Workers AI cannot fetch an image URL itself, so a remote snapshot (the client sends room
 * photos as https URLs) is downloaded here first. The body is read in chunks and the download
 * is cancelled as soon as it passes MAX_REMOTE_IMAGE, so an oversized response can never be
 * buffered whole into the isolate. Returns null on any failure or when the image is too large.
 */
async function remoteImageBytes(image: string, upstream: typeof fetch): Promise<number[] | null> {
	if (!/^https?:\/\//i.test(image)) return null
	try {
		const r = await upstream(image, { signal: AbortSignal.timeout(15_000) })
		if (!r.ok || !r.body) return null
		const declared = Number(r.headers.get('content-length') || 0)
		if (declared > MAX_REMOTE_IMAGE) {
			await r.body.cancel().catch(() => {})
			return null
		}
		const reader = r.body.getReader()
		const chunks: Uint8Array[] = []
		let total = 0
		for (;;) {
			const step = await reader.read()
			if (step.done) break
			const chunk = step.value as Uint8Array | undefined
			if (!chunk || !chunk.length) continue
			total += chunk.length
			if (total > MAX_REMOTE_IMAGE) {
				await reader.cancel().catch(() => {})
				return null
			}
			chunks.push(chunk)
		}
		if (!total) return null
		const merged = new Uint8Array(total)
		let offset = 0
		for (const chunk of chunks) {
			merged.set(chunk, offset)
			offset += chunk.length
		}
		return Array.from(merged)
	} catch {
		return null
	}
}

async function handleBuiltin(env: RoomieBuiltinEnv, path: string, req: Request): Promise<Response> {
	const upstream = originalFetch ?? fetch
	const token = env.HF_TOKEN || ''
	if (path.endsWith('/chat')) {
		const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> }
		if (!Array.isArray(body.messages)) return json({ error: 'bad request' }, 400)
		const reply = token
			? await replyFromRipoBot(token, body.messages, upstream, env.HF_MODEL).catch(() => null)
			: null
		if (reply) return json({ reply })
		// Optional Groq free tier (fast Llama) before the Workers AI fallback.
		if (env.GROQ_API_KEY) {
			try {
				const r = await upstream('https://api.groq.com/openai/v1/chat/completions', {
					method: 'POST',
					headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({
						model: env.GROQ_MODEL || 'llama-3.1-8b-instant',
						messages: body.messages.slice(-12),
						max_tokens: 256,
						temperature: 0.8,
					}),
					signal: AbortSignal.timeout(30_000),
				})
				if (r.ok) {
					const d = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> }
					const text = d.choices?.[0]?.message?.content?.trim()
					if (text) return json({ reply: text })
				} else {
					console.warn('roomie groq fallback failed', r.status)
				}
			} catch (err) {
				console.warn('roomie groq fallback failed', String(err))
			}
		}
		// Fallback: Workers AI, so Roomie still answers when Hugging Face is down or unset.
		if (env.AI) {
			try {
				const d = (await runChatModel(env.AI, {
					messages: [
						{
							role: 'system',
							content:
								'You are Roomie, the friendly Flux Rec companion robot. Answer in one or two short, upbeat sentences.',
						},
						...body.messages.slice(-12),
					],
				} as never)) as { response?: string }
				if (typeof d.response === 'string' && d.response.trim()) return json({ reply: d.response.trim() })
			} catch {
				// both models down
			}
		}
		return json({ error: 'model unavailable' }, 503)
	}
	if (path.endsWith('/stt')) {
		const audio = new Uint8Array(await req.arrayBuffer())
		const sttErrors: string[] = [`bytes=${audio.length} hf=${token ? 'set' : 'unset'}`]
		if (token) {
			try {
				const r = await upstream(STT_URL, {
					method: 'POST',
					headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/wav' },
					body: audio,
					signal: AbortSignal.timeout(60_000),
				})
				if (r.ok) {
					const d = (await r.json()) as { text?: string }
					if (typeof d.text === 'string' && d.text.trim()) return json({ text: d.text.trim() })
					sttErrors.push(`hf empty ${JSON.stringify(d).slice(0, 160)}`)
				} else { const t = (await r.text()).slice(0, 200); console.warn('roomie hf stt http', r.status, t); sttErrors.push(`hf ${r.status} ${t}`) }
			} catch {
				// fall through to Workers AI
			}
		}
		if (!env.AI) sttErrors.push('no AI binding')
		if (env.AI) {
			// Live Dec 12: whisper-large-v3-turbo threw and the throw escaped as a
			// 500 -> client "Roomie unavailable". Try both Whisper models, log why.
			for (const [model, input] of [
				['@cf/openai/whisper-large-v3-turbo', { audio: b64(audio) }],
				['@cf/openai/whisper', { audio: Array.from(audio) }],
				['@cf/deepgram/nova-3', { audio: { body: b64(audio), contentType: 'audio/wav' } }],
			] as const) {
				try {
					const d = (await env.AI.run(model, input)) as { text?: string }
					if (typeof d?.text === 'string') return json({ text: d.text.trim() })
					sttErrors.push(`${model} empty ${JSON.stringify(d).slice(0, 120)}`)
				} catch (err) {
					console.warn('roomie stt model failed', model, String(err))
					sttErrors.push(`${model}: ${String(err).slice(0, 160)}`)
				}
			}
		}
		return json({ error: 'stt unavailable', detail: sttErrors }, 503)
	}
	if (path.endsWith('/tts')) {
		const { text, format } = (await req.json()) as { text?: string; format?: string }
		if (!text || !env.AI) return json({ error: 'tts unavailable' }, 503)
		// Live Dec 12: aura-1 threw uncaught -> 500 -> "Roomie unavailable".
		// Log + fall back to aura-2-en. format:'mp3' serves the legacy MP3 path
		// (Google Translate TTS is blocked from Workers IPs).
		// Live Dec 12 evening: mp3+container:'none' is rejected by Aura and the
		// error came back as a 200 JSON body, so validate bytes per model.
		let pcm: Uint8Array | null = null
		for (const model of ['@cf/deepgram/aura-1', '@cf/deepgram/aura-2-en']) {
			try {
				const input: Record<string, unknown> = {
					text: text.slice(0, 500),
					speaker: env.ROOMIE_TTS_SPEAKER || 'angus',
					encoding: format === 'mp3' ? 'mp3' : 'linear16',
				}
				if (format !== 'mp3') {
					input.container = 'none'
					input.sample_rate = 24000
				}
				const out: unknown = await env.AI.run(model, input, { returnRawResponse: true })
				let bytes: Uint8Array | null = null
				if (out instanceof Response) {
					if (!out.ok) { console.warn('roomie tts http', model, out.status); continue }
					bytes = new Uint8Array(await out.arrayBuffer())
				} else if (out instanceof ReadableStream) bytes = new Uint8Array(await new Response(out).arrayBuffer())
				else if (out && typeof (out as { audio?: unknown }).audio === 'string') {
					const bin = atob((out as { audio: string }).audio)
					bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
				}
				// Error JSON bodies start with '{' — not audio.
				if (!bytes || bytes.length < 100 || bytes[0] === 0x7b) {
					console.warn('roomie tts bad bytes', model, bytes?.length)
					continue
				}
				pcm = bytes
				break
			} catch (err) {
				console.warn('roomie tts model failed', model, String(err))
			}
		}
		if (!pcm) return json({ error: 'tts unavailable' }, 503)
		// A WAV container slipped through: strip the 44-byte RIFF header.
		if (pcm.length > 44 && pcm[0] === 0x52 && pcm[1] === 0x49 && pcm[2] === 0x46 && pcm[3] === 0x46) pcm = pcm.subarray(44)
		if (format !== 'mp3' && pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1)
		return new Response(pcm, {
			headers:
				format === 'mp3'
					? { 'content-type': 'audio/mpeg', 'x-audio-format': 'mp3' }
					: { 'x-audio-format': 'pcm16le', 'x-audio-sample-rate': '24000', 'x-audio-channels': '1' },
		})
	}
	if (path.endsWith('/vision')) {
		const { image, prompt } = (await req.json()) as { image?: string; prompt?: string }
		if (typeof image !== 'string' || !image) return json({ error: 'bad request' }, 400)
		const ask = `You are Roomie's eyes in a colorful game world. In 1-2 short sentences describe what is in this view (people, objects, place). Player asked: ${(prompt || 'what do you see?').slice(0, 300)}`
		const messages = [{
			role: 'user',
			content: [
				{ type: 'text', text: ask },
				{ type: 'image_url', image_url: { url: image } },
			],
		}]
		if (token) {
			for (const model of [env.ROOMIE_VLM, ...VLMS].filter(Boolean) as string[]) {
				try {
					const r = await upstream('https://router.huggingface.co/v1/chat/completions', {
						method: 'POST',
						headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
						body: JSON.stringify({ model, messages, max_tokens: 160 }),
						signal: AbortSignal.timeout(45_000),
					})
					if (!r.ok) continue
					const d = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> }
					const text = d.choices?.[0]?.message?.content?.trim()
					if (text) return json({ description: text })
				} catch {
					continue
				}
			}
		}
		// Workers AI fallback: Roomie keeps his eyes when HF has no credits or no token.
		// Inline (data: / base64) images are decoded; remote URLs are downloaded first.
		const bytes = env.AI ? (imageBytes(image) ?? (await remoteImageBytes(image, upstream))) : null
		if (env.AI && bytes) {
			for (const model of [env.ROOMIE_CF_VLM, ...CF_VLMS].filter(Boolean) as string[]) {
				try {
					const d = (await env.AI.run(model, {
						image: bytes,
						prompt: ask,
						max_tokens: 160,
					} as never)) as { description?: string; response?: string }
					const text = (d?.description || d?.response || '').trim()
					if (text) return json({ description: text })
				} catch {
					continue
				}
			}
		}
		return json({ error: 'vision unavailable' }, 503)
	}
	return json({ error: 'unknown' }, 404)
}
