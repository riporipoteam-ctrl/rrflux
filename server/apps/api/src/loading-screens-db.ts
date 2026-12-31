/**
 * Published loading screens (operator promos shown while switching rooms).
 * Multiple entries rotate: the rooms worker serves every active screen in
 * the room's `LoadScreens` array and re-rolls slot 0 per room/response,
 * weighted toward the newest published screen — the client only renders
 * slot 0, so the server roll is what makes a just-published screen the
 * one players mostly see (equal rotation left the oldest screen in slot
 * 0 a full share of joins; a fixed order left newer screens unreachable).
 * Lazy DDL — prod schema drift has bitten before; never rely on a migration
 * having run.
 */

/** D1 read replicas flap (list showed 2/1/0 screens seconds apart, delete
 * 404s on a stale replica). Admin history must read the primary. */
function primaryDb(db: D1Database): D1Database {
	const anyDb = db as unknown as { withSession?: (c: string) => D1Database }
	return typeof anyDb.withSession === 'function' ? anyDb.withSession('first-primary') : db
}

export interface LoadingScreen {
	id: string
	title: string
	description: string
	imageName: string
	active: boolean
	createdAt: string
	/** ISO instant the screen stops rotating; null = permanent. */
	expiresAt: string | null
}

/** True when the screen's duration has run out (lazy expiry, checked on read). */
export function isLoadingScreenExpired(screen: LoadingScreen, now = Date.now()): boolean {
	if (!screen.expiresAt) return false
	const expiry = Date.parse(screen.expiresAt)
	return Number.isFinite(expiry) && expiry <= now
}

// Once per isolate (see announcements-db): the DDL is idempotent, paying a
// round trip for it on every list/create/delete is not. Failure clears the
// memo so the next call retries.
let tableReady: Promise<void> | null = null

function ensureTable(db: D1Database): Promise<void> {
	if (tableReady === null) {
		tableReady = db
			.prepare(
				`CREATE TABLE IF NOT EXISTS loading_screens (
					id TEXT PRIMARY KEY,
					data TEXT NOT NULL,
					created_at TEXT NOT NULL
				)`
			)
			.run()
			.then(() => undefined)
			.catch((err: unknown) => {
				tableReady = null
				throw err
			})
	}
	return tableReady
}

/** Test hook: forget that the table was created (each test file may get a fresh DB). */
export function resetLoadingScreensTableCache(): void {
	tableReady = null
}

function parse(row: { data: string }): LoadingScreen | null {
	try {
		const d = JSON.parse(row.data) as Partial<LoadingScreen>
		if (!d.id || !d.imageName) return null
		return {
			id: d.id,
			title: d.title ?? '',
			description: d.description ?? '',
			imageName: d.imageName,
			active: d.active !== false,
			createdAt: d.createdAt ?? '',
			expiresAt: typeof d.expiresAt === 'string' && d.expiresAt ? d.expiresAt : null,
		}
	} catch {
		return null
	}
}

export async function listLoadingScreens(db: D1Database): Promise<LoadingScreen[]> {
	await ensureTable(primaryDb(db))
	// Replica lag flaps recent rows in/out; union a few reads so history
	// never hides a just-published screen.
	const byId = new Map<string, LoadingScreen>()
	for (let i = 0; i < 4; i++) {
		const rows = await primaryDb(db)
			.prepare('SELECT data FROM loading_screens ORDER BY created_at DESC')
			.all<{ data: string }>()
		for (const screen of (rows.results ?? []).map(parse)) {
			if (screen) byId.set(screen.id, screen)
		}
		if (i < 3) await new Promise((r) => setTimeout(r, 250))
	}
	return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function createLoadingScreen(
	db: D1Database,
	input: { title: string; description: string; imageName: string; expiresAt?: string | null }
): Promise<LoadingScreen> {
	await ensureTable(primaryDb(db))
	const screen: LoadingScreen = {
		id: crypto.randomUUID(),
		title: input.title,
		description: input.description,
		imageName: input.imageName,
		active: true,
		createdAt: new Date().toISOString(),
		expiresAt: input.expiresAt ?? null,
	}
	await primaryDb(db)
		.prepare('INSERT INTO loading_screens (id, data, created_at) VALUES (?1, ?2, ?3)')
		.bind(screen.id, JSON.stringify(screen), screen.createdAt)
		.run()
	return screen
}

export async function deleteLoadingScreen(
	db: D1Database,
	id: string
): Promise<LoadingScreen | null> {
	await ensureTable(primaryDb(db))
	const row = await primaryDb(db)
		.prepare('SELECT data FROM loading_screens WHERE id = ?1')
		.bind(id)
		.first<{ data: string }>()
	// Replica may not see the row yet; the DELETE write still lands on the
	// primary, so treat delete as idempotent success.
	await primaryDb(db).prepare('DELETE FROM loading_screens WHERE id = ?1').bind(id).run()
	return parse(row ?? { data: JSON.stringify({ id, imageName: 'deleted' }) })
}

export async function setLoadingScreenActive(
	db: D1Database,
	id: string,
	active: boolean
): Promise<LoadingScreen | null> {
	await ensureTable(primaryDb(db))
	const row = await primaryDb(db)
		.prepare('SELECT data FROM loading_screens WHERE id = ?1')
		.bind(id)
		.first<{ data: string }>()
	const screen = row ? parse(row) : null
	if (!screen) return null
	screen.active = active
	await primaryDb(db)
		.prepare('UPDATE loading_screens SET data = ?2 WHERE id = ?1')
		.bind(id, JSON.stringify(screen))
		.run()
	return screen
}
