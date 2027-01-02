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
				// The worker's ECON binding points at the `econ` worker. That worker
				// isn't part of this isolated test, so bind a minimal stub below.
				serviceBindings: {
					ECON: 'econ',
				},
				// The worker's RECFLARE_NOTIFICATIONS_HUB binding points at the `notify`
				// worker's DO (script_name: "notify"). That worker isn't part of this
				// isolated test, so provide a minimal stub service exposing the same
				// NotificationsHub RPC surface — enough for the runtime to start and for
				// notification sends to no-op.
				workers: [
					{
						name: 'notify',
						modules: true,
						compatibilityDate: '2026-06-16',
						compatibilityFlags: ['nodejs_compat'],
						durableObjects: { RECFLARE_NOTIFICATIONS_HUB: 'NotificationsHub' },
						// notifyPlayer records every call so a test can assert the AccountUpdate the
						// worker pushed (who it went to, and the payload it carried). GET the DO for
						// the most recent one, GET /all for the whole list, DELETE to reset.
						script: `
							import { DurableObject } from 'cloudflare:workers'
							export class NotificationsHub extends DurableObject {
								sent = []
								async notifyPlayer(playerId, notificationType, data) {
									this.sent.push({ playerId, notificationType, data })
									return { delivered: 0, queued: true }
								}
								// Batched fan-out (fluxsocial-messages ChatMessageReceived): recorded
								// with the whole member list so a test can assert every member —
								// sender included — was pushed.
								async notifyPlayers(playerIds, notificationType, data) {
									this.sent.push({ playerIds, notificationType, data })
									return { delivered: 0, queued: true }
								}
								async broadcast() { return { delivered: 0 } }
								async fetch(request) {
									if (request.method === 'DELETE') {
										this.sent = []
										return new Response(null, { status: 204 })
									}
									if (new URL(request.url).pathname === '/all') return Response.json(this.sent)
									return Response.json(this.sent.at(-1) ?? null)
								}
							}
							export default { fetch() { return new Response('ok') } }
						`,
					},
					{
						name: 'econ',
						modules: true,
						compatibilityDate: '2026-06-16',
						compatibilityFlags: ['nodejs_compat'],
						// Minimal fake of the econ endpoints the Flux-site shop calls
						// (balance, Plus prices, PurchaseWithTokens, buyItem). It records
						// every call so tests can assert what accounts forwarded (storefront,
						// item id, price), and varies its answers by the service token's
						// `sub`: account 999 is broke — every purchase answers
						// insufficient_funds, and its balance reads 100.
						script: `
							const calls = []
							function subOf(request) {
								const header = request.headers.get('Authorization') || ''
								const token = header.replace(/^Bearer /i, '')
								const parts = token.split('.')
								if (parts.length !== 3) return null
								try {
									const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
									const json = atob(payload + '='.repeat((4 - (payload.length % 4)) % 4))
									return JSON.parse(json).sub ?? null
								} catch { return null }
							}
							export default {
								async fetch(request) {
									const url = new URL(request.url)
									if (url.pathname === '/__calls') {
										if (request.method === 'DELETE') {
											calls.length = 0
											return new Response(null, { status: 204 })
										}
										return Response.json(calls)
									}
									const sub = subOf(request)
									let body = null
									if (request.method === 'POST') {
										try { body = await request.json() } catch { body = null }
									}
									calls.push({ method: request.method, path: url.pathname, sub, body })
									if (url.pathname === '/api/storefronts/v4/balance/2') {
										return Response.json([{ CurrencyType: 2, Platform: 0, Balance: sub === '999' ? 100 : 20000 }])
									}
									if (url.pathname === '/api/subscriptions/v1/prices') {
										return Response.json({ Prices: [{ DurationMonths: 1, TokenPrice: 10000, Name: 'Flux Rec Plus 1 Month' }] })
									}
									if (url.pathname === '/api/CampusCard/v1/PurchaseWithTokens') {
										if (sub === '999') return Response.json({ error: 'insufficient_funds', error_description: 'Flux Rec+ costs 10000 tokens' }, { status: 400 })
										return Response.json({ Subscription: { SubscriptionId: 1, IsActive: true }, PlatformAccountSubscribedPlayerId: null })
									}
									if (url.pathname === '/api/storefronts/v2/buyItem') {
										if (sub === '999') return Response.json({ error: 'insufficient_funds', error_description: 'not enough tokens' }, { status: 400 })
										return Response.json({ Success: true, Balance: -1500 })
									}
									if (url.pathname === '/api/fluxsocial/credit-tokens') {
										return Response.json({ tokens: 20000 + (body?.amount ?? 0), applied: true })
									}
									return new Response('not found', { status: 404 })
								}
							}
						`,
					},
				],
			},
		}),
	],
})
