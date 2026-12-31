# Flux Rec Admin API — reference for RipoBot

Base URL: `https://api.ripo-ripoteam.workers.dev`

All endpoints live under `/api/admin/v1/*` on the **api** worker. They are gated
by a shared admin key — **not** by the user JWT:

- Header: `X-Admin-Key: <key>`
- Key location: `~/workspace/goals/private-rec-room-revival-build/fluxrec/server/.env`
  → `RECFLARE_ADMIN_API_KEY` (gitignored; the deployed worker has it as the
  `ADMIN_API_KEY` env var)
- Missing/wrong key → `401 {"success":false,"error":"unauthorized"}` (identical
  either way; the key is never logged)

All request bodies are JSON. Usernames are the players' in-game usernames
(case-insensitive lookup). Error shape on 4xx: `{"success":false,"error":"..."}`.

## Endpoints

### Set / remove rank
`POST /api/admin/v1/ranks/set`
```json
{ "username": "Ripo6000", "rank": "community_mod" }
```
`rank` is one of `community_mod` | `developer` | `none`.
Sets the account's moderator/developer flags; `none` clears both.
Takes effect on the player's **next login**.
Response: `{ "success": true, "username", "accountId", "rank", "isModerator", "isDeveloper" }`

### Grant / remove Flux Rec+ membership
`POST /api/admin/v1/membership/set`
```json
{ "username": "Ripo6000", "duration_months": 3 }
{ "username": "Ripo6000", "expiry_date": "2027-01-31" }
```
Exactly one of: `expiry_date` (`YYYY-MM-DD`, Plus runs through the end of that
day UTC) / `expires_at` (ISO-8601 instant) for an exact expiry, `duration_days`,
or `duration_months` (30 days each; `0` = never expires; `-1` or
`"remove": true` = **remove** membership). Durations extend an active
membership from its current expiry and never shorten it. Applies
**instantly** — online players are pushed the update in-game, no relog.
Response: `{ "success": true, "username", "accountId", "hasPlus", "plusSince", "plusUntil" }`
(`plusUntil` is `null` when removed.)

### Ban a player
`POST /api/admin/v1/bans/create`
```json
{ "username": "SomeTroll", "reason": "Cheating in paintball", "duration_minutes": 1440, "voice_ban": false }
```
`duration_minutes`: `0` = **permanent**; positive = timed ban (auto-lifts).
`reason` (required, ≤ 500 chars) is shown to the player **in-game** on the ban
screen, verbatim. `voice_ban` (optional, default false) additionally mutes the
player's voice chat until the same expiry.
Response: `{ "success": true, "username", "accountId", "reportId", "permanent",
"banExpires", "voiceBanned", "voiceBanUntil" }`
(`banExpires`/`voiceBanUntil` are `null` for permanent.)

### Lift a ban (and any voice ban)
`POST /api/admin/v1/bans/lift`
```json
{ "username": "SomeTroll" }
```
Response: `{ "success": true, "username", "accountId", "lifted": true }`
(`lifted: false` if the player wasn't banned.)

### Set a player's level (Levels)
`POST /api/admin/v1/progression/set`
```json
{ "username": "Ripo6000", "level": 50 }
```
`level` is an integer 1–50 (the progression cap). Sets the stored level and
resets XP within that level to 0 — level is stored with XP-in-level, not
lifetime XP, so this is exactly the threshold for that level. Pushes a
`PlayerProgressionLevelUpdate` frame so an online player's level bar moves
immediately; profile/bulk progression reads reflect it on next read. Every
set is recorded in the `admin_level_sets` audit table (same D1 batch as the
write). No `xp_history` row is written, so XP-earned-today and
progression-event records are untouched, and no level reward box is minted.
In-game owner tools may instead send `{ "username", "add_levels": 5 }` for a
relative change (clamped to 1–50).
Response: `{ "success": true, "username", "accountId", "previousLevel", "previousXp", "level", "xp": 0 }`

`GET /api/admin/v1/progression?username=Ripo6000` — current `{ level, xp, maxLevel }`.
`GET /api/admin/v1/progression/history` — last 20 audited level sets.

### Grant tokens
`POST /api/admin/v1/tokens/grant`
```json
{ "username": "Ripo6000", "amount": 1000 }
```
or, for everyone:
```json
{ "grant_to": "everyone", "amount": 1000 }
```
`amount`: positive integer ≤ 1,000,000,000. New accounts keep their 500-token
signup grant — the everyone-grant never swallows it.
Response (single): `{ "success": true, "grantedTo": "<username>", "accountId", "amount", "newBalance" }`
Response (everyone): `{ "success": true, "grantedTo": "everyone", "accounts": <n>, "amount" }`

### Gift everyone (tokens or Flux Rec+)
`POST /api/admin/v1/gift/everyone`
```json
{ "kind": "tokens", "amount": 1000, "dry_run": true }
{ "kind": "plus", "duration_months": 1, "confirm": "GIFT EVERYONE", "idempotency_key": "launch-gift-2026-12-30" }
```
Bulk gift to **every** account, behind the Flux social admin panel.
`kind:"tokens"` takes `amount` per account; `kind:"plus"` takes exactly one of
`duration_months` (30 days each, `0` = never expires), `duration_days`, or an
exact `expiry_date`/`expires_at` (never shortens a longer active membership).
Online players get tokens/Plus pushed in-game instantly.
Active Plus members are **extended** from their current expiry, never shortened.
`dry_run:true` only counts (accounts, total tokens, already-Plus) and writes
nothing. A real run requires `confirm:"GIFT EVERYONE"` and a unique
`idempotency_key` — replaying the same key returns the stored result with
`duplicate:true` and grants nothing twice. Each real batch is audited in
`admin_gift_batches`; `GET /api/admin/v1/gift/everyone/history` lists the last 20.

### Online players
`GET /api/admin/v1/players/online`
Response: `{ "success": true, "count": 3, "players": [
  { "accountId": 12, "username": "Ripo6000", "room": "Dorm Room", "roomId": 5 }
] }`
(`room` may be `null` if the player is between rooms.)

## Notes for bot commands
- Rank changes take effect on **next login**. Membership and token grants
  apply **instantly** (pushed to online players in-game).
- Bans apply immediately to matchmaking (banned players can't join rooms except
  their dorm); the ban screen shows the exact `reason` text.
- Voice bans strip the player's voice-server connection info, so they can't
  hear/speak in voice chat until it expires or is lifted.
- The RipoBot commands should be Owner/Co-Owner-gated — this key can ban
  anyone and grant unlimited tokens, so keep it out of the bot's repo.
