import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import { markAnnouncementsViewed, officialMessages } from '@repo/domain/src/official-messages'

import { authedId } from '../http'
import { json, JsonArray, stringParam } from '../openapi'

import type { App } from '../context'

/** IAM channel cards; the same reader is used on the NS-advertised Cards host. */
export const accountRoutes = new Hono<App>({ strict: false }).get(
	'/iam/me/channels/:type',
	describeRoute({
		tags: ['Account'],
		summary: 'The caller’s channels of a type',
		description:
			'Active official announcements as 2026 IAM ContentBlock messages. Other channels are empty.',
		parameters: [stringParam('type', 'The channel type, e.g. Announcements')],
		responses: { 200: json(JsonArray, 'Visible channel messages') },
	}),
	async (c) => {
		c.header('Cache-Control', 'private, no-store')
		if (c.req.param('type').toLowerCase() !== 'announcements') return c.json([])
		const id = await authedId(c).catch(() => null)
		return c.json(await officialMessages(c.env.DB, id))
	}
)
	// Explicit mark-read (dismissal) aliases; serving Official also records viewed.
	.on(['POST', 'PUT'], '/iam/me/messages/:messageId/read', async (c) => {
		const id = await authedId(c).catch(() => null)
		if (id === null) return c.json({ success: false, error: 'unauthorized' }, 401)
		const messageId = Number(c.req.param('messageId'))
		if (!Number.isInteger(messageId) || messageId <= 0)
			return c.json({ success: false, error: 'bad_message_id' }, 400)
		await markAnnouncementsViewed(c.env.DB, id, [messageId]).catch(() => {})
		return c.json({ success: true })
	})
