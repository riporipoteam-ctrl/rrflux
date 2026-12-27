# audit8 rooms detail handler
--- recent main commits touching server/apps/rooms or api
e2c421e1 2026-12-25 rooms: include requester in Roles on room detail reads (Android onboarding)
5d6c3a2f 2026-12-25 Admin replication: account profile pictures to CMO, CMO image URLs
4fc7cc58 2026-12-25 Delete RecHolidayMarket room 47 fully with replication tombstone
eb6e8fff 2026-12-25 rooms: grant FluxTester42 (21) CoOwner on RecHolidayMarket (47) for holiday build Phase 0
6632c119 2026-12-25 fix(api): use gameconfigs-v1-all-2026 in circuit-chip-lists
aae40a59 2026-12-25 Delete 2023/2025 fallback: server/apps/api/static/gameconfigs-v1-all-2025.json
b3230cc7 2026-12-25 Delete 2023/2025 fallback: server/apps/api/static/gameconfigs-v1-all.json
a6c92c7c 2026-12-25 v1.1.90: api/econ integration tests (2026 only, sf3-2026 imports)
24bd1d6f 2026-12-25 v1.1.90: mid-session failover + delete 2023/2025 fallback (2026 only)
a88b1a00 2026-12-25 Lane A takeover fix: subscription replication, outbound probe, CMO deploy notes
1d3555c3 2026-12-25 Lane D zero-loss takeover: fix replication table names, room47 scene, settings, auth-proxy, econ queue, mid-session failover
c6463008 2026-12-24 v1.1.88: v88 integration — UI instant cache, HolidayMarket thumbnail+snow market (migrations 0031/0032), realtime sync
2bbe5156 2026-12-24 v1.1.85: winter logo, speed/realtime, WinterWonderland room
e412c636 2026-12-24 v1.1.84: rooms serve-stale SWR, chat postMessage batch, settings read-your-write
f9e60e27 2026-12-24 fix(v83): snow flag never reached pre-login gameconfigs fetch
631693ff 2026-12-24 replication: CF write enqueue triggers, backfill endpoint, relay
31280704 2026-12-24 fix(v83): RecHolidayMarket RoomId 52 collides with prod dorm, move to 47 and clean dorm
bad812b6 2026-12-24 feat(v83): WinterWonderland snow UI flag + RecHolidayMarket seed
8e2e640e 2026-12-23 Lane CF: heartbeat command piggyback, static-asset snapshots, IN-list chunking
3e2b0563 2026-12-23 merge sync/replication/parity/failover + CF replication endpoint

--- v85 middleware present?
server/packages/hono-helpers/src/index.ts:10:export * from './middleware/withPublicEdgeCache'
server/packages/hono-helpers/src/middleware/withPublicEdgeCache.ts:140:export function withPublicEdgeCache(options: PublicEdgeCacheOptions) {
server/packages/hono-helpers/src/middleware/withBulkCache.ts:15: * This helper is the POST-shaped equivalent of withPublicEdgeCache:

--- rooms.app.ts 1205-1268
		describeRoute({
			tags: ['Service'],
			summary: 'Service liveness',
			description: 'A fixed `{ service, status }` body. No auth — a plain liveness probe.',
			responses: { 200: json(ServiceStatus, 'Always `{ service: "rooms", status: "ok" }`') },
		}),
		(c) => c.json({ service: 'rooms', status: 'ok' })
	)

	// Room lookup by `id` (first match wins) or `name`. A staff-managed global
	// loading screen overrides the room's saved screen only in this response;
	// clearing it reveals the untouched room value again.
	.get(
		'/rooms',
		describeRoute({
			tags: ['Rooms'],
			summary: 'Look up a room by id or name',
			description: [
				'A single room by `id` or `name`. `id` may be a comma-separated list — the first',
				'valid integer wins. An unknown room is `{}`, not a 404: the client reads an empty',
				'object as “no such room”. With a bearer token, `Roles` always contains the',
				'caller’s own entry — synthesized at Role 0 (None, grants nothing) when the room',
				'does not name them — and the answer is `private, no-store`; anonymous reads are',
				'the stored room, publicly cacheable.',
			].join(' '),
			parameters: [
				stringQuery('id', 'Room id (comma-separated; the first valid one is used)'),
				stringQuery('name', 'Room name (matched case-insensitively). Ignored when `id` is given'),
			],
			responses: {
				200: json(RoomLookup, 'The room, or `{}` when there’s no match'),
				400: json(MissingLookupParam, 'Neither `id` nor `name` was supplied'),
			},
		}),
		async (c) => {
			c.header('Cache-Control', roomDetailCacheControl(c))
			const idParam = c.req.query('id')
			const nameParam = c.req.query('name')
			if (!idParam && !nameParam) {
				return c.json("Either 'id' or 'name' query parameter is required", 400)
			}
			// Room + loading screens + requester in one wave (join resolves rooms here).
			const screensPromise = globalLoadingScreens(c.env.DB)
			const accountPromise = requesterAccountId(c)
			const id = idParam ? firstId(idParam) : undefined
			const room = idParam
				? id === undefined
					? null
					: await getRoomById(c.env.DB, id)
				: await lookupRoomByName(c.env.DB, nameParam ?? '')
			if (!room) return c.json({})
			const [screens, accountId] = await Promise.all([screensPromise, accountPromise])
			return c.json(withRequesterRole(applyGlobalLoadingScreens([room], screens)[0], accountId))
		}
	)

	// Room search: `query` is space/`+`-separated terms — `#tag` matches room tags,
	// plain terms match the name. Public, non-dorm rooms only. Paginated via
	// skip/take. Returns `{ Results, TotalResults }`.
	//
	// `#community` is the one tag term that isn't a tag lookup: it is the browse chip's
	// pseudo-tag reaching search, and means rooms a PLAYER made rather than the seeded
	// first-party ones — the same filter `/rooms/hot?tag=community` applies.
	.get(

--- rooms.app.ts 2540-2620
			// updated room). The reference sends the post-update room, so merge the change.
			await pushRoomUpdate(c, accountId, { ...room, ImageName: imageName })
			return roomResult(c, { Success: true })
		}
	)

	// Delete a room. Auth-gated (401) and owner-only (the room's CreatorAccountId).
	// Removes the room record (and per-player interactions with it) and the room's
	// image object from the shared CDN bucket. Images players *took* in the room are
	// left alone — they live in the api/img world and outlast the room.
	.delete(
		'/rooms/:roomId{[0-9]+}',
		describeRoute({
			tags: ['Room settings'],
			summary: 'Delete a room',
			description: [
				'Owner-only. Removes the room record, the per-player interactions with it, and the',
				'room’s image object from the shared CDN bucket. Photos players TOOK in the room are',
				'left alone — those live in the api/img world and outlive the room.',
			].join(' '),
			security: AUTHED,
			parameters: [roomIdParam],
			responses: {
				200: json(RoomResultEnvelope, 'Success, or a rejection carrying an `ErrorId`'),
				401: UNAUTHORIZED_RESPONSE,
			},
		}),
		async (c) => {
			const accountId = await authedAccountId(c)
			if (accountId === null) return unauthorized(c)

			const roomId = Number.parseInt(c.req.param('roomId'), 10)
			const room = await getRoomById(c.env.DB, roomId)
			if (!room) {
				return roomResult(c, {
					Success: false,
					ErrorId: 'Rooms.DoesntExist',
					Error: 'This room does not exist!',
				})
			}
			if (room.CreatorAccountId !== accountId) {
				return roomResult(c, {
					Success: false,
					ErrorId: 'Rooms.NotOwner',
					Error: 'You are not the owner of this room!',
				})
			}

			await deleteRoom(c.env.DB, roomId)

			// Remove the room image from the `CDN_ASSETS` blob store. The stored ImageName
			// is the un-prefixed key the `cdn` worker serves back under `room/` (see storage
			// upload + the `GET /room/:dataBlob` route), so the blob key is `room/<name>`.
			// Blob deletes are idempotent, so a canonical/static or already-gone image is fine.
			const imageName = typeof room.ImageName === 'string' ? room.ImageName : ''
			if (imageName !== '') {
				try {
					await deleteBlobs(c.env, 'CDN_ASSETS', `room/${imageName}`)
				} catch (e) {
					// The blob store has no credentials configured — a deployment problem,
					// not a client one. The room row is already gone; surface the failure
					// rather than claiming full success.
					if (e instanceof BlobStoreNotConfiguredError) {
						return c.json({ error: 'blob storage is not configured' }, 503)
					}
					throw e
				}
			}

			return roomResult(c, { Success: true })
		}
	)

	// A room's role list — the same `Roles` the room DTO already carries, served on its own
	// so the client can refresh the member list without re-reading the whole room. Public,
	// like the room itself, and a BARE array rather than the room-write envelope. An unknown
	// room is an empty list.
	.get(
		'/rooms/:roomId{[0-9]+}/roles',
		describeRoute({
			tags: ['Room settings'],
