# Settings sync and Official announcements — launch handoff

## Settings

Inspected main at a22b496. `playersettings` exists and already emits
`PlayerSettings.Refresh` and reads/writes the notify `NotificationsHub` settings
RPCs. Notify already creates `player_settings` in its SQLite DO constructor.
Previously RPCs had no deadline, writes reached KV only after the DO succeeded,
and a GET could backfill stale KV data over a newer DO write.

This change bounds each hub RPC to one second, writes KV before the hub, removes
read-side KV-to-hub backfills, and marks responses private/no-store. Successful
mutations confirm both stores before sending the best-effort refresh. If the hub
write fails/times out, KV is saved but the route returns **503 + Retry-After: 2**
and sends no refresh. This intentionally does not promise successful instant sync
while the strong store is unavailable. Reads fall back to KV (including its normal
eventual-consistency limitations); first-read defaults remain available. A timed
out RPC may still complete; this is not cancellation. Existing whole-map
read/merge/write mutations are not transactional across concurrent requests.

Deploy notify first if its live version lacks `getPlayerSettings` /
`setPlayerSettings`, then playersettings. No new DO migration or dedicated
playersettings deploy config is needed:

- worker name: `playersettings`
- entrypoint: `server/apps/playersettings/src/playersettings.app.ts`
- config: `server/apps/playersettings/wrangler.jsonc`
- bindings: `RECFLARE_PLAYER_SETTINGS` KV, shared `JWT_SECRET` Secrets Store,
  `RECFLARE_NOTIFICATIONS_HUB` -> `NotificationsHub` in script `notify`
- existing `pnpm --filter playersettings deploy` resolves local resource IDs via
  `RECFLARE_KV` and `RECFLARE_SECRETS_STORE` using the shared deploy script.

Router: merge/cherry-pick this branch and dispatch deploy-workers with
`workers=playersettings` (same target as current client endpoints). If notify
needs deployment, explicitly deploy it first: its directory/config already exist,
but inspect the workflow's accepted worker list before dispatching it.
At inspected main, playersettings **is already in the dispatch default and the
changed-worker selector**, but is **missing from push.paths**. Add that path in
Router's workflow change; no workflow is edited on this branch.

Verify on the NS-advertised playersettings host: unauthenticated `GET /` returns
health; authenticated `PUT /playersettings` followed immediately by
`GET /playersettings` returns the new setting, with private/no-store. Verify a
connected game receives `PlayerSettings.Refresh` and applies the toggle without
page refresh. During a hub outage GET must still return KV/defaults, and writes
must return retryable 503 without a refresh echo. Do not interpret 503 as rollback:
the KV backup was saved and the RPC may finish later.

WWW/accounts do not read this game settings bag. Website social/privacy settings
use the accounts routes; those are separate persistence paths. API photo-tagging
(`routes/images.ts`) does directly read/write the shared KV bag; it is a separate
existing writer and does not use these strong-store RPCs.

## Official tab: follow-up implementation

The initial investigation found empty IAM stubs on both API and Cards and no
client DTO in the checkout. The follow-up recovered the real 2026 metadata and
native Utf8Json formatter from historical GitHub artifact 15892617213. Both IAM
routes now read D1 announcements and return verified InAppMessageDTO records,
with JSON text in Content. Cards adds a shared D1 binding. No Firebase document
or channel creation is needed; production already contains two custom messages.

See [Official announcements](../../../docs/official-announcements.md) for client
contract provenance, production settings SignalR evidence (refresh at 606 ms),
publication flow, and Router deployment/visual acceptance steps. Deploy the
announcements follow-up with `workers=cards,api`; settings itself is already
live (notify + playersettings, Deploy #275, per Router).
