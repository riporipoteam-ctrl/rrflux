# Rooms/store server performance batch

Server workers only: rooms, econ, img. No launcher binary or workflow changes.

## Website integration (separate riporipoteam-ctrl/flux deployment)

Rooms: change `src/data/flux-rec-rooms.ts` fetch to `/rooms/hot?view=web`.
The existing `toRoom` mapper needs no changes. Also supported on `/rooms/base` and
`/rooms/search` with existing query/skip/take parameters. Without `view=web` the
full game contract is unchanged. `/rooms/autocomplete_search` remains string[].

Room page: `{ Results: RoomCard[], TotalResults: number }` (base remains bare
`RoomCard[]`). RoomCard contains exactly the existing values of `RoomId`, `Name`,
`Description`, `ImageName`, `MaxPlayers`, `IsRRO`, `Tags`, `Stats`. Optional source
fields remain absent. Tags and Stats retain their original shapes. No SubRooms,
Roles, saves, permissions or localization payloads. Fetch `/rooms?id=ID` for full
detail/join information; do not use a card as a game room DTO.

Store: `/api/storefronts/v3/3?view=web&skip=0&take=48`. Append pages until
`skip + StoreItems.length >= TotalResults`. Default take=48; max=100; nonpositive
or invalid take uses 48, negative/invalid skip uses zero. Beyond end returns [].
Existing legacy pagination (including offset/limit aliases) is unchanged for game
responses; website view uses only skip/take.

Store page fields: `StorefrontType`, `StorefrontName`, `NextUpdate`, `NewUntil`,
`SubscriberDiscountPercent`, `TotalResults`, `Skip`, `Take`, `StoreItems`.
Each StoreItems entry contains these original fields when present:

- `PurchasableItemId`, `Type`, `Prices`, `SubscriberPrices`, `IsFeatured`, `NewUntil`,
  `AvailableAt`, `AvailableUntil`, `CanBeGifted`, `OnlyAvailableThroughCv2`, `GiftDrop`.
- GiftDrop: `GiftDropId`, `FriendlyName`, `Tooltip`, `ThumbnailImageName`, `Rarity`,
  `SubscribersOnly`, `ItemCount`, `AvatarItemDesc`, `CustomAvatarItemId`,
  `AvatarItemInfo`, `ConsumableItemDesc`, `EquipmentPrefabName`, `EquipmentModificationGuid`.

Prices/SubscriberPrices and AvatarItemInfo retain their full original shapes.
No new prices or identifiers are synthesized. Keep sending the existing purchase
endpoint its original PurchasableItemId, storefront/currency/requested-price fields.
Equip flows retain their existing descriptors and IDs. Inventory, ownership,
purchases and equip endpoints are untouched. Full game/Unity preview payloads are
available without `view=web`; this view intentionally omits model and embedded
configuration arrays. The current flux main checkout inspected (52e2261) contains
the rooms mapper but no storefront UI; these are the explicit integration fields,
not a claim of verification against an unavailable store mapper.

## Cache behavior and risk

Only the four exact public GET routes above use caches.default. Keys include
route, normalized skip/take, exact query or tag, and projection version; ignored
analytics parameters and query ordering do not fragment entries. Identity headers
(Authorization or Cookie) bypass all shared reads/writes and receive private,
no-cache responses. Responses with Set-Cookie and non-200 statuses are never stored.
No personal feeds, room lookup/details, or mutation endpoints are cached.

TTL is 30 seconds at the edge (`max-age=0, s-maxage=30`), no SWR. Writes do not
purge all colos: new rooms, edits, privacy changes, visits/favorites and live
occupancy may appear stale for up to 30 seconds. Detail/join authorization reads
remain live. This bounded feed staleness is intentional. Browser revalidation
uses SHA-256 body ETags and supports weak/list If-None-Match and 304. Cache errors
fall through to origin. `X-Feed-Cache: HIT|MISS|BYPASS` diagnoses server behavior;
Cloudflare need not add CF-Cache-Status for Cache API hits. Store catalogs remain
private/build-dependent under the existing loader policy (no shared web cache).

Missing-image responses now use public max-age=60 on both first response and
negative-cache hits; they are never immutable. Real uploads may remain hidden for
60 seconds after a miss (the pre-existing canonical-upstream miss cache can delay
new upstream objects for an hour; local blob uploads are retried after 60 seconds). Image response cache namespace was bumped and synthesized
ETags now hash actual response bytes so placeholder and restored images cannot
share an ETag merely because they use the same key.

## Thumbnail recovery

`server/apps/img/scripts/recover-store-thumbnails.mjs` joins captured storefronts
to the existing 2025 CAI map by exact DownloadableAvatarItemId. Ambiguous mappings
are rejected. It verifies that the old live image is the 67-byte 1x1 PNG and the
replacement is a real PNG larger than 1x1 before emitting the static img manifest.
69 legacy mappings are verified in current-thumbnail-recovery.json, including dimensions
and SHA-256 (the first 35 are also recorded in thumbnail-recovery.json). None of these
legacy keys occur in today's anonymous catalog; existing econ enrichment already
remaps exact-ID matches there. The sweep also tested all 829 unique flat PNG keys in
the current catalog against the same-filename avatar namespace and found no verified
replacement there. Remaining current missing keys get cacheable placeholders. No fabricated URLs or fuzzy-name matching. img applies the manifest both
before asset resolution and in cache normalization. To extend the verified batch:
`node server/apps/img/scripts/recover-store-thumbnails.mjs 2500` (network-bound, four concurrent reads;
review the generated manifest/evidence before shipping). An optional third argument
is a local live-catalog JSON file; it prioritizes verified same-filename avatar
namespace candidates before legacy exact-ID mappings. Remaining dead keys
without verified replacements continue to show a transparent placeholder.

## Measurement and landing

payload-sizes.json records local projections over freshly fetched live JSON on
2026-12-16, same baseline sizes supplied by Router. Rooms: 106,697 -> 15,980 bytes
(85.0% reduction); store default page: 4,427,104 -> 41,539 bytes (99.1% reduction,
4,102 total items). These are UTF-8 uncompressed sizes, not deployed latency or
whole-catalog aggregate transfer measurements. Website must opt in and progressively
load store pages to realize savings. No UI files in this repo were changed.

Router should land this Task branch's commit(s) onto main and deploy rooms, econ,
and img via its existing deployment workflow. No migrations or launcher release.
Then request each anonymous room feed twice at the same colo (MISS then HIT),
repeat with If-None-Match (304), vary query/tag/view/page, verify Authorization and
Cookie report BYPASS, and recheck after a write/30 seconds. Check store web page
count/TotalResults and next page; exercise purchase/equip in the website after its
switch. Recheck a manifest old image key is >1x1 and a random absent image has
public max-age=60. Production latency gains require that post-deploy measurement.

Full check outcomes and baseline comparisons: [validation.md](validation.md).

## Changed files

- `perf-evidence/README.md`
- `perf-evidence/validation.md`
- `perf-evidence/measure.mjs`
- `perf-evidence/payload-sizes.json`
- `perf-evidence/thumbnail-recovery.json`
- `perf-evidence/current-thumbnail-recovery.json`
- `server/apps/rooms/env.d.ts`
- `server/apps/rooms/src/rooms.app.ts`
- `server/apps/rooms/src/public-feed.ts`
- `server/apps/rooms/src/public-feed.test.ts`
- `server/apps/econ/src/econ.app.ts`
- `server/apps/econ/src/web-storefront.ts`
- `server/apps/econ/src/web-storefront.test.ts`
- `server/apps/econ/src/test/integration/api.test.ts`
- `server/apps/img/src/img.app.ts`
- `server/apps/img/src/test/integration/api.test.ts`
- `server/apps/img/scripts/recover-store-thumbnails.mjs`
- `server/apps/img/static/recovered-store-thumbnails.json`
