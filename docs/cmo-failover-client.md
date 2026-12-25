# CMO-primary / Cloudflare-fallback failover client — Lane B, 2026-12-23

Goal: hot-path traffic can move to the vm-server hosted on CMO Studio
(`name.madebycmo.com`, see `vm-server/PUBLIC-ROUTE.md`) with silent fallback
to Cloudflare, a health check before trusting the primary, and **no reset**:
no account/data reset, no session reset, no forced game re-download.

Status (launcher v1.1.87): **full game failover, Cloudflare-primary**.
Player count as in v1.1.86 (below). Game discovery now also fails over:
at launch (`sync_plugin_from_mirror` → `failover::choose_game_ns_host`)
the launcher probes Cloudflare discovery (`GET https://<ns host>/`,
2.5s); a valid document keeps the Cloudflare route and 2026patch.ini
byte-identical. Only if that fails AND CMO `/health` is ok AND the CMO
discovery document (`GET /` on vm-server, all labels the exact CMO
origin, WWW `https://flux.sitey.my`) validates does `ApiHost`/
`ServerDomain` move to the CMO origin (Roomie stays on the Cloudflare
`ai.` host; the ns.rec.net hosts entry is skipped on the CMO route).
Any doubt fails closed to Cloudflare. `FLUXREC_CMO_API_BASE=off`
remains the no-update rollback to Cloudflare-only.

Status (launcher v1.1.90): **mid-session failover armed**. Launch-time
routing alone stranded the duo v2 session when Cloudflare was blocked
after launch, so a Cloudflare route now also writes
`FailoverHost=<resolved CMO host>` + `MidSessionFailover=true` into
2026patch.ini and the native patch-2026 latch rewrites future CF
service-host requests onto CMO after repeated CF failures (img/cdn/ai
excluded; failed requests are not replayed). The CMO route, a
disabled/invalid CMO config, and the dev overlay write an empty
`FailoverHost` + `MidSessionFailover=false`; `off`/`none`/`disabled`
therefore rolls back launch and mid-session failover together. A CMO
that answered discovery with an invalid document at launch is not
armed as the latch target. Requires the patch-2026 DLL with the latch
embedded — the ini lines are inert on older DLLs. Proof owed: duo v3
13-host block drill.

Status (launcher v1.1.86): **player-count failover active by default**.
The live CMO host `https://vm-server.madebycmo.com` (`/health` answering
`{"ok": true, ...}`) is baked into the launcher as the primary for that
one read-only hot path, with silent fallback to Cloudflare on any primary
failure. That is the whole of the activation: **full game discovery,
auth and matchmaking stay on Cloudflare** — replication between CMO and
Cloudflare is not yet connected and parity is not proven, so nothing that
reads or writes accounts/sessions moves yet (see the safety constraint
below). An operator override still wins over the baked host, and
`FLUXREC_CMO_API_BASE=off` is the no-update rollback to Cloudflare-only.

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
  count (CMO `/fluxsocial/stats` when the primary is healthy, else the
  existing Cloudflare `www/server-status`). Since v1.1.86 the primary
  defaults to the baked `https://vm-server.madebycmo.com`, so this is
  active with no configuration; the JS client is unchanged and still
  inert unless configured.
- Config: `FLUXREC_CMO_API_BASE` overrides the baked primary (runtime env
  first, then baked at build time like `FLUXREC_NS_HOST`; JS also accepts
  `FLUXREC_CF_API_BASE` to override the fallback). Validation: HTTPS
  origin only (http only for localhost), no credentials/path/query,
  primary ≠ fallback. Empty/unset ⇒ baked CMO primary. An explicitly set
  but invalid override fails closed to Cloudflare-only — it never silently
  falls through to the baked host it was meant to replace — and
  `off`/`none`/`disabled` disables the primary outright.

Health check: `GET /health`, 2.5s timeout, healthy only on HTTP 200 with
`{"ok": true}` (vm-server returns `ok:false`/503 when its DB is not
writable). JS caches health 30s and cools a failed primary down 60s, so
failover adds no request burn against either side; the launcher probes
once per player-count fetch.

## Rollout gates (in order, none skipped)

1. CMO deploy test proves `/health`, WebSocket chat, 25s long-poll,
   no-sleep and disk persistence on the public URL (PUBLIC-ROUTE.md), plus
   the 500-player load test against that URL.
2. ~~Set `FLUXREC_CMO_API_BASE` for a test launcher build~~ Done in
   v1.1.86 by baking the live host as the default primary for the player
   count only, silent Cloudflare fallback included. Still owed on a real
   launcher build: confirm the count comes from CMO and that killing CMO
   falls back silently (no UI change, no re-download).
3. Only then consider widening call sites (website stats via the JS
   client; plugin/native-patch hot paths in their own repos), one
   allowlisted path at a time. Auth/discovery/matchmaking/commerce stay on
   Cloudflare until replication is connected and parity is proven — that
   has not happened yet.
4. Rollback at any point = `FLUXREC_CMO_API_BASE=off` (runtime env, no
   client update) or a launcher update changing the baked default; never
   a game re-download.
