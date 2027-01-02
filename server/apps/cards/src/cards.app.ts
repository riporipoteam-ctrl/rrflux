import { Hono } from 'hono'
import { useWorkersLogger } from 'workers-tagged-logger'

import { markAnnouncementsViewed, officialMessages } from '@repo/domain/src/official-messages'
import { withNotFound, withOnError } from '@repo/hono-helpers'
import { validateAndGetAccountId, cachedSecret } from '@repo/jwt'

import type { App } from './context'

const app = new Hono<App>()
	.use(
		'*',
		// middleware
		(c, next) =>
			useWorkersLogger(c.env.NAME, {
				environment: c.env.ENVIRONMENT,
				release: c.env.SENTRY_RELEASE,
			})(c, next)
	)

	.onError(withOnError())
	.notFound(withNotFound())

	// IAM supplies the watch Official tab, independently of home-screen banners.
	.get('/iam/me/channels/:channel', async (c) => {
		c.header('Cache-Control', 'private, no-store')
		if (c.req.param('channel').toLowerCase() !== 'announcements') return c.json([])
		const id = await (async () =>
			validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))().catch(() => null)
		return c.json(await officialMessages(c.env.DB, id))
	})

	.on(['POST', 'PUT'], '/iam/me/messages/:messageId/read', async (c) => {
		const id = await (async () =>
			validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))().catch(() => null)
		if (id === null) return c.json({ success: false, error: 'unauthorized' }, 401)
		const messageId = Number(c.req.param('messageId'))
		if (!Number.isInteger(messageId) || messageId <= 0)
			return c.json({ success: false, error: 'bad_message_id' }, 400)
		await markAnnouncementsViewed(c.env.DB, id, [messageId]).catch(() => {})
		return c.json({ success: true })
	})

	.get('/', async (c) => {
		return c.text('hello, world!')
	})

export default app
