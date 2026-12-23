/**
 * Owner -> client command channel (troll page fly / Maker Pen / freeze /
 * screenshot / takeover-nudge). Two delivery paths, same queue:
 *  - Piggyback (preferred): a client that sends `x-flux-commands: 1` on its
 *    presence heartbeat (match worker, POST /player/heartbeat) gets queued
 *    commands drained into the response's `clientCommands` field — zero
 *    extra counted Worker requests, replacing the poll entirely.
 *  - Poll (fallback): GET /api/client-commands/poll every 120s idle (5s
 *    while owner-active, server-tunable via the pollAfterSeconds response
 *    field) for clients that don't opt in.
 * The target's own client applies commands addressed to it
 * (game/plugin-src/Patches/TrollClientPatch.cs); there is no server lever
 * for these effects, so the queue is the whole mechanism. Whichever path
 * drains first wins — delivery is at-most-once either way.
 *
 * Command JSON is stored flat — `{ action, dx?, dy?, dz?, yaw? }` — because
 * the plugin regex-scans the poll body for `"action":"<name>"` and, for
 * `move`, flat numeric dx/dy/dz/yaw fields. Keep that shape.
 *
 * Lazy DDL — never rely on a migration having run in prod.
 */

export const CLIENT_COMMAND_ACTIONS = [
	'fly_on',
	'fly_off',
	'makerpen_on',
	'makerpen_off',
	'freeze',
	'unfreeze',
	'screenshot',
	'move',
] as const

export type ClientCommandAction = (typeof CLIENT_COMMAND_ACTIONS)[number]

export interface ClientCommand {
	action: ClientCommandAction
	/** move only: rig delta in metres / yaw in degrees. */
	dx?: number
	dy?: number
	dz?: number
	yaw?: number
}

/** Base64 chars cap for a spectate still (~1.5MB JPEG at quality 70). */
export const MAX_SCREENSHOT_BASE64_CHARS = 2_000_000

// Memoized per isolate: the poll path used to run both CREATE TABLE/INDEX
// statements on EVERY poll (2 extra D1 statements per request, thousands of
// times an hour). DDL is idempotent, so once per isolate is enough; a cold
// isolate re-runs it. Reset on failure so a transient D1 error retries.
let ensureTablesPromise: Promise<void> | null = null

export function ensureClientCommandTables(db: D1Database): Promise<void> {
	if (!ensureTablesPromise) {
		ensureTablesPromise = createClientCommandTables(db).catch((e) => {
			ensureTablesPromise = null
			throw e
		})
	}
	return ensureTablesPromise
}

async function createClientCommandTables(db: D1Database): Promise<void> {
	await db
		.prepare(
			`CREATE TABLE IF NOT EXISTS client_commands (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				account_id INTEGER NOT NULL,
				command TEXT NOT NULL,
				created_at TEXT NOT NULL,
				delivered_at TEXT
			)`
		)
		.run()
	await db
		.prepare(
			`CREATE INDEX IF NOT EXISTS idx_client_commands_pending
				ON client_commands (account_id, delivered_at, id)`
		)
		.run()
	// Latest spectate still per player only — replaced on every upload.
	await db
		.prepare(
			`CREATE TABLE IF NOT EXISTS client_screenshots (
				account_id INTEGER PRIMARY KEY,
				image TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`
		)
		.run()
}

/** Queue one command for a player's client. Returns the command id. */
export async function enqueueClientCommand(
	db: D1Database,
	accountId: number,
	command: ClientCommand
): Promise<number> {
	await ensureClientCommandTables(db)
	// Opportunistic prune so delivered rows don't accumulate forever.
	await db
		.prepare(
			`DELETE FROM client_commands
				WHERE delivered_at IS NOT NULL AND delivered_at < datetime('now', '-1 day')`
		)
		.run()
		.catch(() => {})
	const row = await db
		.prepare(
			`INSERT INTO client_commands (account_id, command, created_at)
				VALUES (?1, ?2, ?3) RETURNING id`
		)
		.bind(accountId, JSON.stringify(command), new Date().toISOString())
		.first<{ id: number }>()
	return row?.id ?? 0
}

/**
 * Undelivered commands for a player, oldest first, marked delivered as they
 * are handed out (at-most-once: the plugin applies on receipt and never acks).
 */
export async function pollClientCommands(
	db: D1Database,
	accountId: number
): Promise<Array<ClientCommand & { id: number }>> {
	await ensureClientCommandTables(db)
	const { results } = await db
		.prepare(
			`SELECT id, command FROM client_commands
				WHERE account_id = ?1 AND delivered_at IS NULL
				ORDER BY id ASC LIMIT 50`
		)
		.bind(accountId)
		.all<{ id: number; command: string }>()
	const rows = results ?? []
	if (rows.length === 0) return []
	const now = new Date().toISOString()
	await db.batch(
		rows.map((r) =>
			db
				.prepare(
					`UPDATE client_commands SET delivered_at = ?1
						WHERE id = ?2 AND delivered_at IS NULL`
				)
				.bind(now, r.id)
		)
	)
	return rows.flatMap((r) => {
		try {
			const parsed = JSON.parse(r.command) as ClientCommand
			return parsed && typeof parsed.action === 'string' ? [{ ...parsed, id: r.id }] : []
		} catch {
			return []
		}
	})
}

/** Store (replace) a player's latest spectate still. Caller caps the size. */
export async function storeClientScreenshot(
	db: D1Database,
	accountId: number,
	imageBase64: string
): Promise<string> {
	await ensureClientCommandTables(db)
	const updatedAt = new Date().toISOString()
	await db
		.prepare(
			`INSERT INTO client_screenshots (account_id, image, updated_at)
				VALUES (?1, ?2, ?3)
				ON CONFLICT(account_id) DO UPDATE SET image = excluded.image, updated_at = excluded.updated_at`
		)
		.bind(accountId, imageBase64, updatedAt)
		.run()
	return updatedAt
}

export async function getClientScreenshot(
	db: D1Database,
	accountId: number
): Promise<{ image: string; updatedAt: string } | null> {
	await ensureClientCommandTables(db)
	const row = await db
		.prepare(`SELECT image, updated_at FROM client_screenshots WHERE account_id = ?1`)
		.bind(accountId)
		.first<{ image: string; updated_at: string }>()
		.catch(() => null)
	return row ? { image: row.image, updatedAt: row.updated_at } : null
}
