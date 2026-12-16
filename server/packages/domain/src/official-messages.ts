/**
 * Read-only IAM adapter for the watch Official tab. Contract recovered from the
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
		// No lazy DDL on a channel read. Before the first admin publish (or while
		// storage is unavailable), an empty channel is a valid response.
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
		return (rows.results ?? [])
			.filter((row) => visibleTo(row.target_account_ids, callerId))
			.map((row) => ({
				MessageId: String(row.announcement_id),
				SenderMessageId: String(row.announcement_id),
				IsBroadcast: row.target_account_ids === null || row.target_account_ids.trim() === '',
				// PlatformMask.All = -1 in the recovered enum.
				PlatformTypeMask: -1,
				Priority: 0,
				SentAt: new Date(row.created_at).toISOString(),
				IsRead: false,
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
