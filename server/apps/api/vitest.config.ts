import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: `${__dirname}/wrangler.jsonc` },
			miniflare: {
				bindings: {
					ENVIRONMENT: 'VITEST',
				},
				serviceBindings: {
					FIRESTORE_TEST_BACKEND: 'fake-firestore',
				},
				// The worker's RECFLARE_NOTIFICATIONS_HUB binding points at the `notify`
				// worker's DO (script_name: "notify"). That worker isn't part of this
				// isolated test, so provide a minimal stub service exposing the same
				// NotificationsHub RPC surface — enough for the runtime to start and for
				// notification sends to no-op.
				workers: [
					// In-memory fake of the Firestore REST surface `@repo/blob-store` uses
					// (see packages/blob-store/test/fake-firestore.worker.js). The blob store
					// routes every Firestore call through it and skips the OAuth2 flow when
					// the `FIRESTORE_TEST_BACKEND` service binding is present, so tests
					// exercise the real REST layer (batchWrite / document GET / deletes,
					// chunk layout, base64 payloads) with no network access.
					{
						name: 'fake-firestore',
						modules: true,
						script: readFileSync(
						resolve(__dirname, '../../packages/blob-store/test/fake-firestore.worker.js'),
						'utf8',
					),
						compatibilityDate: '2026-06-16',
					},
					{
						name: 'notify',
						modules: true,
						compatibilityDate: '2026-06-16',
						compatibilityFlags: ['nodejs_compat'],
						durableObjects: { RECFLARE_NOTIFICATIONS_HUB: 'NotificationsHub' },
						// notifyPlayer records every call so tests can assert the notifications the
						// worker pushed (type + payload). GET the DO for the most recent one,
						// GET /all for the whole list (friend-graph changes notify both players),
						// DELETE to reset it between assertions.
						//
						// The ephemeral sends land in the same list, tagged `ephemeral`:
						// notifyPlayerEphemeral carries `playerId` like the durable send,
						// notifyPlayersEphemeral carries `playerIds` for the whole batch. Durable
						// and ephemeral differ in whether an offline recipient gets the frame
						// later, which is a thing worth asserting (a cheer's effect is broadcast to
						// a room this way, a vote-to-kick is put to each player in it).
						script: `
							import { DurableObject } from 'cloudflare:workers'
							export class NotificationsHub extends DurableObject {
								sent = []
								async notifyPlayer(playerId, notificationType, data) {
									this.sent.push({ playerId, notificationType, data })
									return { delivered: 0, queued: true }
								}
								async notifyPlayerEphemeral(playerId, notificationType, data) {
									this.sent.push({ playerId, ephemeral: true, notificationType, data })
									return { delivered: 0 }
								}
								async notifyPlayersEphemeral(playerIds, notificationType, data) {
									this.sent.push({ playerIds, ephemeral: true, notificationType, data })
									return { delivered: 0 }
								}
								async notifyPlayers(playerIds, notificationType, data) {
									for (const playerId of playerIds) this.sent.push({ playerId, notificationType, data })
									return { delivered: 0, queued: playerIds.length }
								}
								async broadcast() { return { delivered: 0 } }
							async getPlayerSettings(id) { const r = await this.ctx.storage.get('settings:' + id); return r ?? null }
							async setPlayerSettings(id, settings) { await this.ctx.storage.put('settings:' + id, settings) }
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
							// The API worker binds to the deployed Econ service in production. Tests use a
							// local worker so the binding resolves without making network calls.
							name: 'econ',
							modules: true,
							compatibilityDate: '2026-06-16',
							script: `
									export default {
									async fetch(request) {
										const path = new URL(request.url).pathname
									if (path === '/api/consumables/v1/query/bulk' && request.method === 'POST') {
										const body = await request.json().catch(() => ({}))
										const descriptors = body?.descriptors ?? []
										if (descriptors.includes('test-legacy-apple-desc')) {
											return Response.json([{
												ConsumableItemDesc: 'test-legacy-apple-desc',
												ConsumableItemId: 317,
												ConfigurationData: '{"UnityAssetData":{"UnityAssetId":"test-fixture-asset"}}',
												ConfigurationVersion: 2,
												ConsumableToolName: 'AppleTool',
												IsRRO: true,
												RoomieCategory: 1,
												ThumbnailImageName: 'Apple.png',
											}])
										}
										return Response.json([])
									}
									await request.arrayBuffer()
										if (path.startsWith('/api/consumables/') || path.startsWith('/api/equipment/')) {
											const authorization = request.headers.get('authorization')
											if (!authorization || authorization === 'Bearer not-a-real-token') {
												return Response.json({ error: 'Unauthorized' }, { status: 401 })
											}
										}
										return Response.json([])
									}
								}
							`,
						},
						{
							name: 'rooms',
							modules: true,
							compatibilityDate: '2026-06-16',
							script: `export default { fetch() { return Response.json([]) } }`,
						},
						{
							name: 'discovery',
							modules: true,
							compatibilityDate: '2026-06-16',
							script: `export default { fetch() { return Response.json({}) } }`,
						},
					],
			},
		}),
	],
})
