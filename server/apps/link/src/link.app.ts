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

	// Pending deep-link page view. Nothing is ever queued here, so answer "none" (204)
	// instead of the 404 the 2026 client logs on every Home load.
	.get('/pageview/consume', (c) => c.body(null, 204))
	.post('/pageview/consume', (c) => c.body(null, 204))

	.get('/', async (c) => {
		return c.text('hello, world!')
	})

export default app
