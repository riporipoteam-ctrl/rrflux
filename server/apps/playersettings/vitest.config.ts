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
				// RECFLARE_NOTIFICATIONS_HUB points at notify's DO (script_name);
				// stub it so the runtime starts and refresh pushes no-op.
				workers: [
					{
						name: 'notify',
						modules: true,
						compatibilityDate: '2026-06-16',
						compatibilityFlags: ['nodejs_compat'],
						durableObjects: { RECFLARE_NOTIFICATIONS_HUB: 'NotificationsHub' },
						script: `
							import { DurableObject } from 'cloudflare:workers'
							export class NotificationsHub extends DurableObject {
								async notifyPlayerEphemeral() { return { delivered: 0 } }
								async notifyPlayer() { return { delivered: 0, queued: true } }
								async broadcast() { return { delivered: 0 } }
								async getPlayerSettings(id) { const r = await this.ctx.storage.get('settings:' + id); return r ?? null }
								async setPlayerSettings(id, settings) { await this.ctx.storage.put('settings:' + id, settings) }
							}
							export default { fetch() { return new Response('ok') } }
						`,
					},
				],
			},
		}),
	],
})
