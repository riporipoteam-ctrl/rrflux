# VM server parity — Lane C (2026-12-23)

Branch `feat/vm-parity-lane-c`, based on `vm-server-operation` (0f2ba38).
Shapes mirrored read-only from `server/apps/{api,videos,match,econ}`,
`server/packages/{jwt,domain}`. (`worker/` in rrflux is the old
Firebase-translator MVP — no photos/watch/match/store shapes there.)
Tests: `node --test test.mjs` — 12/12 (5 new: CF JWT, photos, watch,
matchmaking, store fail-closed+proxy).

## Env (all optional, no secrets in repo)

| Var | Effect |
|---|---|
| `JWT_SECRET` | Shared HS256 secret with CF workers. Set: CF JWTs authenticate here, `/connect/token` mints CF-shaped JWTs (24h). Unset: session tokens only. |
| `IMG_BASE_URL` | Photo byte base for DTO urls + `/img/*` 302. Default `https://img.ripo-ripoteam.workers.dev`. |
| `VIDEOS_MAP` | Same JSON map as CF videos worker; wins over seed/builtins. |
| `CF_ECON_BASE` | Econ authority origin. Set: balance/purchase forwarded verbatim with caller Authorization. Unset/unreachable: 503 fail-closed. |
| `PHOTON_REGION` | Stamped on instances/connection-info. Default `us`. |

## Added routes

Photos (metadata CRUD + visibility; bytes stay CF/R2):
`POST /api/images/v4/uploadsaved` (JSON metadata registration only;
multipart byte upload → 415 `photo_bytes_stay_cf`),
`DELETE /api/images/v1/deletesaved` (metadata; `bytesDeleted:false`),
`GET /api/images/v4/room/:id`, `GET /api/images/v4|v5/player/:id`,
`GET /api/images/v3/feed/player/:id`, `GET /api/images/v1/slideshow`,
`GET /api/images/v5/bulk`, `GET /api/images/v6[?name=|/:id]`,
`POST /api/images/v1/cheer`, `GET|POST /api/images/v5/cheered/bulk`,
`POST /api/images/v1/modifyaccessibility`, `GET /api/images/v2/named`,
`GET|PUT /api/players/v1/playerPhotoTaggingSetting`,
`GET /api/social/v1/photos/player/:id`, `PATCH /api/social/v1/photos/:id`,
`POST /api/social/v1/photos/publish`, `GET /api/social/v1/photos/feed`,
`GET /img/*` (302 to CF img, never serves bytes).
Visibility 0 private / 1 public / 2 friends enforced server-side.
No VM friend graph yet → friends-visible is owner-only (fail-closed).
Slideshow is public-only (CF also lists Accessibility 0, which social
treats as private — leak not reproduced). `v6` by-name also enforces
visibility (CF does not).

Watch: `GET /api/videos`, `GET /api/videos/lookup?url=`,
`GET /api/videos/:id`, `GET /api/videos/:id/stream` (302).
Catalog = CF builtins + `seed.json` videos + `VIDEOS_MAP`.

Matchmaking (join stub, CF envelopes incl. CorrelationId echo,
v1 lowercase / v2+invite PascalCase, error codes 0/2/3/20/22/25/26):
`POST /matchmake/room/:roomId[/:subRoomId]`, `POST /matchmake/v2/room/...`
(room by id or name; JoinMode 2 = private; public instance reuse),
`POST /matchmake/instance/:id`, `POST /matchmake/player/:id`,
`POST /matchmake/v2/player/:id`, `POST /matchmake/dorm`,
`POST /matchmake/none`, `GET /room/:roomId/instances` (owner summary),
`POST /roominstance/:id/reportjoinresult`,
`PUT /roominstance/:id/inprogress`, `POST /roominstance/:id/markprivate`,
`GET /player/connection-info` (CF envelope, Photon fields null —
VM issues no relay credentials), `GET|POST|DELETE /relay/tachyon`,
`/tachyon[/shard]` → 503 `relay_not_on_vm`.
Instance ids start >1,000,000 like CF. `photonRoomId=flux-vm-<id>`
names the instance for a relay layer that is NOT on the VM yet —
join allocation is real, the realtime session is not playable via VM.

Store: `GET /api/storefronts/v3/:id`,
`GET /api/storefronts/v3/giftdropstore/:id` (`{StoreItems}` from seed),
`POST /api/storefronts/v1/purchasableitems` (order-preserving),
`GET /api/storefronts/v4/balance/:currencyType`,
`POST /api/storefronts/v2/buyItem`, `POST /api/items/bulkpurchase`,
`GET|POST /api/storefronts/v2|v3/buyInvention`,
`POST /api/CampusCard/v1/PurchaseWithTokens` — balance/purchase are
CF-authority: proxied when `CF_ECON_BASE` set, else 503. VM holds no
balances and never spends → no dual-spend path exists.
(Existing: `/fluxsocial/shop`, `/api/catalog/v1/all`, wishlist.)

Auth hardening: `POST /player/heartbeat`, `GET /api/client-commands/poll`
require session/CF-JWT (401 unauth; body/query accountId mismatch 403).
`POST /api/client-commands`: ADMIN_TOKEN targets anyone, player token
only itself. `/api/bootstrap` account bundle only for token owner.
Heartbeat response adds CF playerPayload fields (`playerId`, `isOnline`,
`roomInstance`, …) alongside VM fields.

## Still missing / blockers

- Photo byte upload/serving/resize (img worker + R2) — by design on CF;
  metadata migration CF D1 `image` → VM `photos` not built.
- Friend graph → friends-visibility, social feed friend photos.
- Realtime relay/Photon/Tachyon session, voice, `/player/login|logout`,
  invites/club/event matchmake, ban/version gates on matchmake.
- Econ everything else: inventory, grants, room currencies, objectives,
  storefront rotation/catalog sync (seed only), balance read without CF.
- CF account/profile data sync (CF-JWT `me` returns identity stub until
  migration), password-hash compat, session migration.
- Deploy: needs `JWT_SECRET` (+ optionally `CF_ECON_BASE`, `IMG_BASE_URL`)
  set via secure env on the host; nothing pushed/deployed by this lane.
