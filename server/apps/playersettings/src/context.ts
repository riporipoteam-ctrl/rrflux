import type { HonoApp } from '@repo/hono-helpers'
import type { SharedHonoEnv, SharedHonoVariables } from '@repo/hono-helpers/src/types'
import type { NotificationsHub } from '../../notify/src/notifications-hub'

export type Env = SharedHonoEnv & {
	// Shared Secrets Store binding for the HS256 JWT signing key. Resolve the value
	// with `await env.JWT_SECRET.get()`; all workers bind the same store so tokens
	// signed by `auth` verify here.
	JWT_SECRET: SecretsStoreSecret
	/** Per-player settings store. Key `player:<id>` → JSON map of `{ key: value }`. */
	RECFLARE_PLAYER_SETTINGS: KVNamespace
	/** SignalR hub (notify worker) — push PlayerSettings.Refresh on writes. */
	RECFLARE_NOTIFICATIONS_HUB: DurableObjectNamespace<NotificationsHub>
	/** Shared recflare D1: replication outbox enqueue of settings writes
	 *  (Lane D: live KV settings must reach CMO), plus read-only account-row
	 *  lookup so GET /playersettings can derive HasChosenUsername/
	 *  HasCreatedPassword for website-created accounts.
	 *  Optional so tests/fresh envs without the binding still serve. */
	DB?: D1Database
}

/** Variables can be extended */
export type Variables = SharedHonoVariables

export interface App extends HonoApp {
	Bindings: Env
	Variables: Variables
}
