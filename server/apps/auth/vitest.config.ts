import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: `${__dirname}/wrangler.jsonc` },
			miniflare: {
				bindings: {
					ENVIRONMENT: 'VITEST',
				},
				// auth binds ECON/ROOMS/DISCOVERY service workers for the
				// ns-host proxies; they are not part of this isolated test,
				// so stub them or the Workers runtime refuses to start.
				workers: ['econ', 'rooms', 'discovery'].map((name) => ({
					name,
					modules: true,
					compatibilityDate: '2026-06-16',
					compatibilityFlags: ['nodejs_compat'],
					script: `export default { fetch() { return new Response('ok') } }`,
				})),
			},
		}),
	],
})
