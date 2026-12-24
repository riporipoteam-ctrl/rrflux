import { Hono } from 'hono'
import { useWorkersLogger } from 'workers-tagged-logger'

import { officialMessages } from '@repo/domain/src/official-messages'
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
		if (c.req.param('channel') !== 'Announcements') return c.json([])
		const id = await (async () =>
			validateAndGetAccountId(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))().catch(() => null)
		return c.json(await officialMessages(c.env.DB, id))
	})

	.get('/', async (c) => {
		return c.text('hello, world!')
	})

export default app
