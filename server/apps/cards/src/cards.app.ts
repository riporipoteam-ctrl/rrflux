import { Hono } from 'hono'
import { useWorkersLogger } from 'workers-tagged-logger'

import { withNotFound, withOnError } from '@repo/hono-helpers'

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

	// In-app message channels (Announcements, ...). No messages are authored on this server;
	// an empty list is the client's "nothing new" and stops InAppMessages retrying a 404.
	.get('/iam/me/channels/:channel', (c) => c.json([]))

	.get('/', async (c) => {
		return c.text('hello, world!')
	})

export default app
