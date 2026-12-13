/**
 * Official announcements (watch notifications Official tab + home banners).
 * Stored in the `announcement` table served by GET /api/announcement/v1/get;
 * admin create also broadcasts AnnouncementUpdate so online players refresh.
 * Lazy DDL — never rely on migration 0026 having run in prod.
 */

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

export async function ensureAnnouncementTable(db: D1Database): Promise<void> {
	await db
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
	await db.prepare('ALTER TABLE announcement ADD COLUMN target_account_ids TEXT').run().catch(() => {})
}

export async function listAnnouncements(db: D1Database): Promise<OfficialAnnouncement[]> {
	await ensureAnnouncementTable(db)
	const rows = await db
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
	return (rows.results ?? []).map((r) => ({
		announcementId: r.announcement_id,
		title: r.title,
		body: r.body,
		imageName: r.image_name,
		createdBy: r.created_by,
		createdAt: r.created_at,
		targetAccountIds: parseTargetAccountIds(r.target_account_ids),
	}))
}

export async function deleteAnnouncement(
	db: D1Database,
	announcementId: number
): Promise<OfficialAnnouncement | null> {
	await ensureAnnouncementTable(db)
	const row = await db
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
	if (!row) return null
	await db.prepare('DELETE FROM announcement WHERE announcement_id = ?1').bind(announcementId).run()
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
