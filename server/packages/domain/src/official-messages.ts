/**
 * IAM adapter for the watch Official tab. Contract recovered from the
 * 2026 client's RecNet.Interfaces InAppMessageDTO + RecNet.Runtime Utf8Json
 * formatter (duo2026-dump artifact 15892617213). Content is JSON TEXT, not an
 * embedded ContentBlock object. See docs/official-announcements.md for evidence.
 */
export interface OfficialMessage {
	MessageId: string
	SenderMessageId: string
	IsBroadcast: boolean
	PlatformTypeMask: number
	Priority: number
	SentAt: string
	IsRead: boolean
	Channel: number
	ContentType: number
	Content: string
}

/**
 * Per-player viewed state (2026-12-31): IsRead used to be hard-coded false,
 * so every announcement the player had already viewed kept re-appearing as
 * unread (popup/badge) on every login. Now serving the Official channel to a
 * signed-in player records those announcements as viewed for that player:
 * the first serve still reports IsRead=false (that is the showing), every
 * later serve reports IsRead=true, and the announcement STAYS listed in
 * Official until an admin deletes the row (delete also clears view rows).
 * Home banners (/api/announcement/v1/get) exclude viewed announcements.
 */
let viewTableReady: Promise<void> | null = null

export function ensureAnnouncementViewTable(db: D1Database): Promise<void> {
	if (viewTableReady === null) {
		viewTableReady = db
			.prepare(
				`CREATE TABLE IF NOT EXISTS announcement_view (
					account_id INTEGER NOT NULL,
					announcement_id INTEGER NOT NULL,
					viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
					PRIMARY KEY (account_id, announcement_id)
				)`
			)
			.run()
			.then(() => {})
			.catch((err: unknown) => {
				viewTableReady = null
				throw err
			})
	}
	return viewTableReady
}

/** Test hook: forget that the view table was created. */
export function resetAnnouncementViewTableCache(): void {
	viewTableReady = null
}

export async function viewedAnnouncementIds(
	db: D1Database,
	accountId: number
): Promise<Set<number>> {
	await ensureAnnouncementViewTable(db)
	const rows = await db
		.prepare('SELECT announcement_id FROM announcement_view WHERE account_id = ?1')
		.bind(accountId)
		.all<{ announcement_id: number }>()
	return new Set((rows.results ?? []).map((r) => Number(r.announcement_id)))
}

export async function markAnnouncementsViewed(
	db: D1Database,
	accountId: number,
	announcementIds: number[]
): Promise<void> {
	const ids = [...new Set(announcementIds.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100)
	if (ids.length === 0) return
	await ensureAnnouncementViewTable(db)
	await db.batch(
		ids.map((id) =>
			db
				.prepare(
					'INSERT OR IGNORE INTO announcement_view (account_id, announcement_id) VALUES (?1, ?2)'
				)
				.bind(accountId, id)
		)
	)
}

function visibleTo(raw: string | null, callerId: number | null): boolean {
	if (raw === null || raw.trim() === '') return true
	if (callerId === null) return false
	try {
		const ids: unknown = JSON.parse(raw)
		return Array.isArray(ids) && ids.some((id) => Number(id) === callerId)
	} catch {
		// Corrupt targeting must not turn a private message into a broadcast.
		return false
	}
}

export async function officialMessages(
	db: D1Database,
	callerId: number | null
): Promise<OfficialMessage[]> {
	try {
		// Before the first admin publish (or while storage is unavailable), an
		// empty channel is a valid response. Anonymous reads create nothing.
		const rows = await db
			.prepare(
				`
			SELECT announcement_id, title, body, COALESCE(image_name, '') AS image_name,
			       created_at, target_account_ids
			FROM announcement
			WHERE expires_at IS NULL OR datetime(expires_at) > datetime('now')
			ORDER BY created_at DESC, announcement_id DESC LIMIT 100
		`
			)
			.all<{
				announcement_id: number
				title: string
				body: string
				image_name: string
				created_at: string
				target_account_ids: string | null
			}>()
		const visible = (rows.results ?? []).filter((row) =>
			visibleTo(row.target_account_ids, callerId)
		)
		// Real read state for signed-in players; serving = viewing, so record
		// it after computing IsRead from the prior state.
		let viewed = new Set<number>()
		if (callerId !== null && visible.length > 0) {
			viewed = await viewedAnnouncementIds(db, callerId).catch(() => new Set<number>())
			await markAnnouncementsViewed(
				db,
				callerId,
				visible.map((row) => Number(row.announcement_id))
			).catch(() => {})
		}
		return visible.map((row) => ({
			MessageId: String(row.announcement_id),
			SenderMessageId: String(row.announcement_id),
			IsBroadcast: row.target_account_ids === null || row.target_account_ids.trim() === '',
			// PlatformMask.All = -1 in the recovered enum.
			PlatformTypeMask: -1,
			Priority: 0,
			SentAt: new Date(row.created_at).toISOString(),
			IsRead: viewed.has(Number(row.announcement_id)),
			Channel: 1, // InAppMessageChannel.Announcements
			ContentType: 1, // InAppMessageContentType.ContentBlock
			Content: JSON.stringify({
				TrackingCategory: 'Announcements',
				Layout: 0,
				TextSize: 1,
				TitleTextPlacement: 0,
				HeaderOverride: '',
				Title: row.title,
				Body: row.body,
				ImageNames: row.image_name ? [row.image_name] : [],
				Buttons: [],
			}),
		}))
	} catch {
		return []
	}
}
