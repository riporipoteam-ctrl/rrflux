# CMO-primary / Cloudflare-fallback failover client — Lane B, 2026-12-23

Goal: hot-path traffic can move to the vm-server hosted on CMO Studio
(`name.madebycmo.com`, see `vm-server/PUBLIC-ROUTE.md`) with silent fallback
to Cloudflare, a health check before trusting the primary, and **no reset**:
no account/data reset, no session reset, no forced game re-download.

Status: layer implemented and tested, **inert in production**. No CMO
hostname is baked in, because none is proven live yet and PUBLIC-ROUTE.md
requires a deploy test (WebSocket, no-sleep, disk persistence) before
production clients point at CMO. Setting the config below is the only
switch, and it needs that proof first.

## Where the API base is configured today (survey, origin/main 20e13d6)

| Surface | Config | Value today |
|---|---|---|
| Launcher (Rust, `game/installer`) | `FLUXREC_NS_HOST` compile-time `option_env!` + runtime arg/env (`main.rs` `NS_HOST_DEFAULT`, `resolve_value`); fallback constant `fluxrec-api.ripo-ripoteam.workers.dev`. Written into `2026patch.ini` as `ApiHost`/`ServerDomain`/`RoomieRealtimeHost` by `bepinex::render_2026patch_ini`; dev overlay uses `api-dev.…workers.dev` (`devchannel.rs`). Hardcoded one-offs: `www.…workers.dev/server-status` (player count, `library.rs`), `auth.…workers.dev/connect/token` (`devchannel.rs`). | Cloudflare Workers |
| Game plugin (C#, `game/plugin-src`, 2023 BepInEx) | BepInEx config `Server / RecNet NameServer Host` (`Plugin.cs`), default `https://ns.ripo-ripoteam.workers.dev`; `FluxHttp.Api` prefers the base captured from the game's own `/api/` traffic (`Patches/FluxUi.cs`); image host hardcoded `img.…workers.dev`. The shipped 2026 client does **not** use this plugin — the native patch-2026 DLL reads `2026patch.ini` (`ApiHost`) beside itself. | Cloudflare Workers |
| Website (`flux` repo, separate from rrflux) | Mostly hardcoded `*.ripo-ripoteam.workers.dev` per service (`accounts`/`api`/`rooms`/`img` in `src/services/*`, `src/data/flux-rec-rooms.ts`); one env knob: `NEXT_PUBLIC_FLUXREC_API` (pairing, defaults to the accounts worker). Surveyed from the local `flux-site` checkout, which is behind/dirty vs its origin — re-verify before editing that repo. | Cloudflare Workers |
| Server discovery | Game fetches the nameserver document from `ApiHost` and learns every service host (`<service>.ripo-ripoteam.workers.dev`). | Cloudflare Workers |

## The safety constraint that shapes the design

The vm-server mirrors hot paths only and its SQLite DB does **not** sync
with production D1 (`vm-server/README.md`: "Cloudflare remains
DB-of-record"). Therefore:

- **Never repoint discovery/`ApiHost` at CMO.** That would move auth,
  accounts and commerce onto an unsynced DB — the exact "reset" to avoid.
- Failover applies per allowlisted hot path only: `/health`,
  `/fluxsocial/stats`, `/api/bootstrap`, `/api/client-commands/poll`,
  `/player/heartbeat`, `/api/presence/online`, `/rooms`, `/fluxsocial/rooms`.
- Auth/signup/token/purchase paths are refused by the client even if an
  allowlist is widened by mistake.
- A write the primary may already have applied is never replayed on
  Cloudflare (no double-apply); only idempotent requests (or explicitly
  idempotent ones like heartbeat) fall back after a primary failure.
- 4xx from the primary is an application answer, returned as-is — fallback
  must not mask real errors or double-send.

## Implemented layer

- `client/failover/failover.mjs` — canonical zero-dependency JS client
  (website/tooling can adopt it as-is): `resolveConfig`, `normalizeBase`,
  `FailoverClient` with cached/deduped health probe, cooldown after
  failure, silent one-shot fallback, `lastSource` for diagnostics only.
- `client/failover/failover.test.mjs` — `node --test`, 11 tests.
- `game/installer/src/failover.rs` — Rust mirror for the launcher, wired
  into the one safe read-only call that exists today: the library player
  count (CMO `/fluxsocial/stats` when configured+healthy, else the existing
  Cloudflare `www/server-status`). Unconfigured = byte-for-byte the old
  behaviour, no probe sent.
- Config: `FLUXREC_CMO_API_BASE` (runtime env, or baked at build time like
  `FLUXREC_NS_HOST`; JS also accepts `FLUXREC_CF_API_BASE` to override the
  fallback). Validation: HTTPS origin only (http only for localhost), no
  credentials/path/query, primary ≠ fallback. Invalid/unset ⇒
  Cloudflare-only, never a guessed hostname.

Health check: `GET /health`, 2.5s timeout, healthy only on HTTP 200 with
`{"ok": true}` (vm-server returns `ok:false`/503 when its DB is not
writable). JS caches health 30s and cools a failed primary down 60s, so
failover adds no request burn against either side; the launcher probes
once per player-count fetch.

## Rollout gates (in order, none skipped)

1. CMO deploy test proves `/health`, WebSocket chat, 25s long-poll,
   no-sleep and disk persistence on the public URL (PUBLIC-ROUTE.md), plus
   the 500-player load test against that URL.
2. Set `FLUXREC_CMO_API_BASE` for a test launcher build; verify player
   count comes from CMO and killing CMO falls back silently (no UI change,
   no re-download).
3. Only then consider widening call sites (website stats via the JS
   client; plugin/native-patch hot paths in their own repos), one
   allowlisted path at a time. Auth/discovery/commerce stay on Cloudflare
   until a proven data-sync/migration exists.
4. Rollback at any point = unset the config. No client update required if
   it was set via runtime env; a baked value needs a launcher update only,
   never a game re-download.
