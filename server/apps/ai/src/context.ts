import type { HonoApp } from '@repo/hono-helpers'
import type { SharedHonoEnv, SharedHonoVariables } from '@repo/hono-helpers/src/types'

export type Env = SharedHonoEnv & {
	/**
	 * Shared Secrets Store binding for the HS256 JWT signing key. Resolve the value with
	 * `await env.JWT_SECRET.get()`; every worker binds the same store, so tokens signed by
	 * `auth` verify here.
	 */
	JWT_SECRET: SecretsStoreSecret
	HF_TOKEN?: string
	GROQ_API_KEY?: string
	GROQ_MODEL?: string
	HF_MODEL?: string
	ROOMIE_VOICE_TOKEN?: string
	ROOMIE_CHAT_URL?: string
	ROOMIE_VOICE_URL?: string
	ROOMIE_STT_URL?: string
	ROOMIE_SFU_APP_ID?: string
	ROOMIE_SFU_APP_SECRET?: string
	ROOMIE_SFU_SOCKET_ORIGIN?: string
	/** HF Space aiortc peer base URL; when set, realtime SDP proxies there instead of CF SFU. */
	ROOMIE_WEBRTC_URL?: string
	ROOMIE_SFU_BRIDGE?: DurableObjectNamespace
	/** Workers AI (Roomie TTS + STT fallback in roomie-builtin.ts). */
	AI?: { run(model: string, input: unknown, options?: unknown): Promise<unknown> }
	ROOMIE_VLM?: string
	ROOMIE_TTS_SPEAKER?: string
	/** Base domain supplied by the shared Worker deploy script (workers.dev or custom domain). */
	DOMAIN?: string
}

/** Variables can be extended */
export type Variables = SharedHonoVariables

export interface App extends HonoApp {
	Bindings: Env
	Variables: Variables
}
