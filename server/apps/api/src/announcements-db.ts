/**
 * Official announcements (watch notifications Official tab + home banners).
 * Stored in the `announcement` table served by GET /api/announcement/v1/get;
 * admin create also broadcasts AnnouncementUpdate so online players refresh.
 * Lazy DDL — never rely on migration 0026 having run in prod.
 */

/** D1 read replicas flap (list showed 2/1/0 screens seconds apart, delete
 * 404s on a stale replica). Admin history must read the primary. */
function primaryDb(db: D1Database): D1Database {
	const anyDb = db as unknown as { withSession?: (c: string) => D1Database }
	return typeof anyDb.withSession === 'function' ? anyDb.withSession('first-primary') : db
}

export interface OfficialAnnouncement {
	announcementId: number
	title: string
	body: string
	imageName: string
	createdBy: number
	createdAt: string
	/** null/empty = everybody; otherwise only these account ids see it. */
	targetAccountIds: number[] | null
}

/**
 * The client parses AnnouncementId as a 32-bit int (static ids are 1-3, club
 * announcement ids are small autoincrements). Rows created with
 * Date.now()*1024 (~1.8e15) overflow that parse and can fail the whole
 * announcement list, so the Official tab shows nothing/stale. Map any
 * oversized stored id deterministically into int32 range for every
 * client-facing surface (GET list, AnnouncementUpdate/Delete pushes);
 * the stored id stays untouched so website-admin list/delete keep working.
 */
export function clientAnnouncementId(storedId: number): number {
	if (Number.isInteger(storedId) && storedId > 0 && storedId <= 2_147_483_647) return storedId
	return 100_000_000 + (Math.abs(Math.trunc(storedId)) % 1_900_000_000)
}

export function parseTargetAccountIds(raw: unknown): number[] | null {
	if (raw === null || raw === undefined || raw === '') return null
	let values: unknown[] = []
	if (Array.isArray(raw)) values = raw
	else if (typeof raw === 'string') {
		try {
			const parsed = JSON.parse(raw) as unknown
			values = Array.isArray(parsed) ? parsed : raw.split(',')
		} catch {
			values = raw.split(',')
		}
	} else if (typeof raw === 'number') values = [raw]
	const ids = [...new Set(values.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))]
	return ids.length > 0 ? ids.slice(0, 500) : null
}

// Once per isolate, not once per request: this ran TWO sequential DDL round
// trips (CREATE + a doomed ALTER) before every Official-tab/home announcement
// read. Same memoized pattern as match's tachyon-relay ensureTable; a failure
// clears the memo so the next request retries instead of caching the error.
let tableReady: Promise<void> | null = null

export function ensureAnnouncementTable(db: D1Database): Promise<void> {
	if (tableReady === null) {
		tableReady = (async () => {
			await primaryDb(db)
				.prepare(
					`CREATE TABLE IF NOT EXISTS announcement (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						announcement_id INTEGER NOT NULL UNIQUE,
						title TEXT NOT NULL,
						body TEXT NOT NULL,
						image_name TEXT,
						link_uri TEXT,
						link_label TEXT,
						created_by INTEGER NOT NULL,
						created_at TEXT NOT NULL DEFAULT (datetime('now')),
						expires_at TEXT,
						target_account_ids TEXT
					)`
				)
				.run()
			// Prod table may predate targeting; add column lazily (drift-tolerant).
			await primaryDb(db)
				.prepare('ALTER TABLE announcement ADD COLUMN target_account_ids TEXT')
				.run()
				.catch(() => {})
		})().catch((err: unknown) => {
			tableReady = null
			throw err
		})
	}
	return tableReady
}

/** Test hook: forget that the table was created (each test file may get a fresh DB). */
export function resetAnnouncementTableCache(): void {
	tableReady = null
}

export async function listAnnouncements(db: D1Database): Promise<OfficialAnnouncement[]> {
	await ensureAnnouncementTable(primaryDb(db))
	const merged = new Map<number, OfficialAnnouncement>()
	for (let attempt = 0; attempt < 3; attempt++) {
	const rows = await primaryDb(db)
		.prepare(
			`SELECT announcement_id, title, body, COALESCE(image_name, '') AS image_name,
			        created_by, created_at, target_account_ids
			 FROM announcement ORDER BY created_at DESC LIMIT 100`
		)
		.all<{
			announcement_id: number
			title: string
			body: string
			image_name: string
			created_by: number
			created_at: string
			target_account_ids: string | null
		}>()
	for (const item of (rows.results ?? []).map((r) => ({
		announcementId: r.announcement_id,
		title: r.title,
		body: r.body,
		imageName: r.image_name,
		createdBy: r.created_by,
		createdAt: r.created_at,
		targetAccountIds: parseTargetAccountIds(r.target_account_ids),
	}))) merged.set(item.announcementId, item)
	if (attempt < 2) await new Promise((r) => setTimeout(r, 250))
	}
	return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function deleteAnnouncement(
	db: D1Database,
	announcementId: number
): Promise<OfficialAnnouncement | null> {
	await ensureAnnouncementTable(primaryDb(db))
	const row = await primaryDb(db)
		.prepare(
			`SELECT announcement_id, title, body, COALESCE(image_name, '') AS image_name,
			        created_by, created_at, target_account_ids
			 FROM announcement WHERE announcement_id = ?1`
		)
		.bind(announcementId)
		.first<{
			announcement_id: number
			title: string
			body: string
			image_name: string
			created_by: number
			created_at: string
			target_account_ids: string | null
		}>()
	await primaryDb(db).prepare('DELETE FROM announcement WHERE announcement_id = ?1').bind(announcementId).run()
	// Admin removal removes it everywhere, including per-player viewed rows,
	// so a later announcement can never inherit stale viewed state.
	await primaryDb(db)
		.prepare('DELETE FROM announcement_view WHERE announcement_id = ?1')
		.bind(announcementId)
		.run()
		.catch(() => {})
	if (!row) return { announcementId, title: '', body: '', imageName: '', createdBy: 0, createdAt: '', targetAccountIds: null }
	return {
		announcementId: row.announcement_id,
		title: row.title,
		body: row.body,
		imageName: row.image_name,
		createdBy: row.created_by,
		createdAt: row.created_at,
		targetAccountIds: parseTargetAccountIds(row.target_account_ids),
	}
}
