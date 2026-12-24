# v88 lane 5 — real-time button sync (subscribe / friend / profile / settings)

Status: server fix + frame-assertion tests on `fix/v88-lane5-realtime-sync`.
**Not client-proven.** No "instant" claim until the duo/Ripoyt sequence below
passes on the real client surface. Cloudflare quota is blown, so verification
is one deliberate pass, not polling.

## Trace (mutation → push frame → hub → client handler)

- Subscribe: clubs `POST|DELETE /subscription/:accountId` (+ aliases) and api
  `POST /api/players/v1/:id/subscribe|unsubscribe` write `player_subscription`,
  then push `CreatorClubSubscriptionUpdate` + `ClubMembershipUpdate`
  (clubs also `AccountUpdate`/`SelfAccountUpdate`/broadcast) via
  `RECFLARE_NOTIFICATIONS_HUB.getByName('global')` (script_name `notify` in
  every worker's wrangler config — no DO namespace split in config; discovery
  advertises `clubs.`/`notify.`/`playersettings.` hosts, matching split
  workers; deploy-workers selects all workers when `server/packages/**`
  changes, which the v85 squash did).
- Friend: api social mutations push `RelationshipChanged` (1) to both sides,
  then `RelationshipsInvalid` (50) — now ordered, previously concurrent RPCs.
  Flag toggles push both to the caller.
- Profile flags: accounts mutations push `SelfAccountUpdate` + `AccountUpdate`
  + broadcast; ack now also carries the fresh self DTO.
- Settings: playersettings PUT merges, writes KV, mirrors into the hub DO
  SQLite store, then pushes `PlayerSettings.Refresh`; the client refetches
  `GET /playersettings`. Photo-tagging (`/api/players/v1/playerPhotoTaggingSetting`)
  now does the same mirror + push.
- Hub: SignalR JSON, invocation `Notification`, argument is the JSON string
  `{"Id":String(type),"Msg":{...}}`, RS-terminated. Channel names/payload keys
  are the client-verified ones in `notification-types.ts` /
  `notification-payloads.ts` (checked against the client subscription table;
  a key with no subscriber is dropped in silence). Pre-handshake sockets are
  skipped and the frame queues, flushing on handshake (chat fix, verified
  still in place for these frames).

## Where it broke (evidence, ranked)

1. **Settings refetch read stale KV (proven in code).** `readSettings` read KV
   first and consulted the strong hub copy only when KV was empty. KV is
   eventually consistent across colos (~60s), so the refetch that
   `PlayerSettings.Refresh` triggers could return the pre-toggle map and flip
   the switch back until KV converged / page re-entry. Fixed: hub-first read
   (bounded 400ms, KV fallback). Regression test seeds KV stale + hub fresh.
   Photo-tagging was KV-only with no hub mirror and no refresh push at all —
   a later bag write could silently revert it. Fixed the same way.
2. **Mutation responses carried no caller state (proven in code).** Clubs
   subscribe answered camelCase `isSubscribed` only (no PascalCase
   `IsSubscribed`/`MembershipType`); api subscribe answered
   `{Success, Subscribed}`; flag toggles answered `{Success, Message}`;
   profile mutations answered `{success:true}`. A response-driven button had
   nothing to flip from. All now carry the full fresh state in the client's
   spellings (additive; unknown fields are dropped by the client decoder).
3. **Refetch DTOs omitted membership (proven in code).** `GET /club/:creatorId`
   (the DTO the profile button loads) returned a synthetic subscription club
   with no `MyMembershipType`/`MembershipType`/`IsSubscribed`, and the
   real-club branch dropped `MyMembershipType` too — any refetch overwrote a
   correct push with default None. Both branches now carry it, plus
   `SubscriberCount`. Subscribe frames/response also carry
   `IsSubscribed` + `SubscriberCount` (the count previously had no field to
   update from in `AccountUpdate`).
4. **Club join/leave/invite/request pushed nothing (proven in code).** They
   answered the details envelope only. They now push `ClubMembershipUpdate`
   to the affected player; bare join/leave responses carry `MyMembershipType`.
5. **Frame ordering race (proven in code).** `RelationshipChanged` and
   `RelationshipsInvalid` were fired as concurrent DO RPCs; arrival order was
   not guaranteed, so the refetch could redraw before the model update.
   Now sequential (changed → invalid), same for flag toggles.
6. **Hub send robustness (hardening, not proven root cause).**
   `deliverToPlayer`/`broadcastToConnected`/`flushPending` used bare
   `ws.send`: one throwing ghost socket would abort delivery to the live
   socket, propagate out of `notifyPlayer`, and bypass queueing;
   `flushPending` cleared the whole queue even if a send failed. Now
   `safeSend` (readyState check, try/catch, evict dead socket, count only
   successful sends) and per-row pending deletion. Note honestly: a
   server-closed socket in the test runtime is cleaned up before delivery,
   so the ghost test passes on old code too — this removes a failure mode,
   it is not demonstrated to be Ripoyt's break.

Not changed, deliberately: `Id` stays stringified and `Msg` stays an object
(client-verified; Tony's fallback suggested numeric Id / stringified Msg,
which contradicts the metadata evidence in `notification-types.ts`).
Relationship flag fields stay integers (the HTTP DTO the client parses on
re-entry uses 0/1; `notification-payloads.ts` types them boolean — unresolved
type mapping, flipping blind could break the frame; needs client metadata).

Consulted: Tony xhigh (gemini-helium 429 → fallback gemini-flash-latest) and
Tim xhigh (gemini-4-hydrogen 503, flash timeout → fallback
gemini-flash-lite-latest). Their DO-split / response-driven-UI / ghost-socket
hypotheses were checked against config and code above; Id-type suggestion
rejected on metadata evidence.

## Tests (local, no prod requests)

- notify: 46/46 (incl. new ghost-socket + exact
  `CreatorClubSubscriptionUpdate` wire-frame assertion).
- playersettings: 20/20 (incl. stale-KV vs fresh-hub regression).
- api targeted (relationships/subscribe/photo-tagging/friend/flags): 30/30
  (incl. new subscribe/unsubscribe frame + response assertions,
  photo-tagging `PlayerSettings.Refresh` frame assertion).
- clubs: 33/36 — same 3 failures on the base commit (pre-existing).
- accounts api.test: 53/54 — same 1 openapi route-count failure on base.
- Typecheck clean: notify, playersettings, clubs, api, accounts.

## Client-surface verification (do once, after deploy, quota-aware)

Duo (GitHub `game-duo-2026`, two test accounts, screenshots each step —
do not leave/re-enter the page between press and shot):

1. P1 opens P2's profile. Shot: Subscribe button + count.
2. P1 presses Subscribe, waits 3s, shot same page: must read
   Unsubscribe/Subscribed and count +1. Press again, shot: flips back.
3. P1 presses Add Friend on the same profile, shot: button flips to
   request-sent state. P2 (already on P1's profile or inbox) accepts,
   P1 shots the still-open profile: must read Friends.
4. P1 toggles Favorite/Ignore on P2's profile, shot in place each time.
5. P1 opens Settings, flips a toggle (incl. photo-tagging), leaves the
   toggle row visible 5s, shot: must stay flipped (no snap-back).
6. P1 edits display name / identity flag on own profile, shot in place.

Ripoyt manual equivalent: same six steps on his account vs any other
profile, one pass, screenshots of the still-open page after each press.
Pass = every button flips without leaving/re-entering. Any step that only
flips after re-entry is a fail for that surface — report which step, with
the screenshot, before claiming v88 realtime done.
