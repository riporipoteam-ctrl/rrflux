# Cloudflare Workers burn — 2026-12-23 overnight

Free plan: 100,000 counted requests/day, reset 00:00 UTC. Counted = inbound
requests that invoke a Worker. Service-binding hops, DO RPC, static-asset
hits (unless `run_worker_first`), and subrequests do not add counted
requests. Cache API / isolate caches / ETags do NOT cut counted requests —
the Worker already ran; they only cut D1/CPU.

## Measured overnight rate (from Cloudflare alert emails)

- 76% at 03:31 CET, 92% at 04:04 CET (reset was 01:00 CET).
- 01:00→03:31: ~76,000 in 151 min ≈ **503/min**.
- 03:31→04:04: ~16,000 in 33 min ≈ **485/min**.
- Sustained ~500/min with ~2 players online. Players cannot explain it:
  known steady-state is ~225–330 req/player-hour (see below), so 2 players
  ≈ 8–11/min, ~2% of the observed rate. The burner is automated polling
  and/or external hits on the `*.workers.dev` hosts, not gameplay.

## Identified automated poller (proven in code)

RipoBot's Flux Rec status updater (`commands/fluxstatus.js` +
`index.js` in the bot repo):

- Every 30s, per guild, it samples `GET /api/admin/v1/players/online`
  **12 times**, 1.5s apart — a Dec 20 workaround for D1 read-replica flap.
- The handler already reads `first-primary`, so the 12 samples are now
  redundant.
- Rate: 12 / 30s = **24 req/min per guild = 34,560/day** for the one guild
  in the bot log — 35% of the entire daily quota, before any player traffic.
- It also keeps polling at full rate while Cloudflare returns 429
  (105 consecutive failures in `bots.log`).

Fix (bot repo, not this commit): 1 sample per cycle, 60s interval, back
off on 429. 24/min → 1/min, saving ~33,120 counted requests/day.
This commit adds a 15s isolate cache on `/players/online` so even the
unpatched bot only causes ~2 D1 scans per cycle per isolate.

## Not yet identified: the remaining ~475/min

No code in this repo generates ~475/min with no players:

- Worker cron: only `match`/`mono` `*/5` presence sweep (0.2/min).
- Client-command poll: 30s/player ≈ 103–120 req/player-hour (5s while
  owner-active = 720/hr for that one player).
- Presence heartbeat: client-driven, TTL 900s, D1 rewrite throttled to
  once per ~600s for a still player.
- Chat: push over the notify hub WebSocket, no polling; fan-out was one
  DO RPC per member (now one batched RPC per message).
- Stats/status/config/ns bootstrap: already `Cache-Control` public;
  now also isolate-cached (30s/60s/300s).

Remaining suspects, in order: (1) a stuck client/tab reconnect or poll
loop (notify SignalR negotiate+upgrade, website polling, idle game
clients), (2) external scanners/crawlers across the 27 `workers.dev`
subdomains (no zone in front, so nothing blocks them before the Worker
runs), (3) `img` worker (`run_worker_first: true` — every thumbnail hit
counts, even edge-cache hits) from embeds/crawlers, (4) an aggressive
uptime/keep-alive monitor.

To identify definitively: Cloudflare dashboard → Workers → per-worker
requests for 01:00–04:00 CET, then Logs/Tail on the top worker for
path + user-agent. That needs dashboard access; not done here.

## req/player-hour (steady state, from code)

| Source | Rate |
| --- | --- |
| Client-command poll (30s + 0–5s jitter) | ~103–120/hr |
| Presence heartbeat (client interval; many beats per 900s TTL) | client-defined |
| Notify hub | 1 negotiate + 1 upgrade per session |
| Chat | push only; 1 POST per message sent |
| Bootstrap (ns, config) | ~2–4 per launch, cacheable 300s |
| Known measured total | ~225–330/hr |

Free tier ≈ 300–440 player-hours/day at that rate, minus the bot's
34.5k/day (≈100–150 player-hours) until the bot poll is cut.

## Server cuts in this commit (D1/DO, not counted requests)

- `notifyPlayers` batched hub RPC; chat, room-boost and targeted
  announcement fan-outs go from N DO requests to 1 per message.
- DDL memoized per isolate: report columns (was 3 ALTERs/call),
  ban proposals CREATE, challenge-token-claim CREATE.
  (Client-commands, announcements, loading-screens, anticheat and
  wishlist DDL were already memoized.)
- Isolate caches: `/players/online` 15s, `/server-status` 30s,
  `/api/stats/online` 60s/range, `/api/config` 300s/host.
  All skipped under vitest.

## Cuts that would reduce counted requests (not in this commit)

1. Bot poll 12×/30s → 1×/60s with 429 backoff (−33k/day). Biggest proven win.
2. Move the VM hot-path API in front of poll endpoints (separate branch).
3. Custom domain + zone cache/WAF in front of public GETs, or
   `workers_dev = false` on workers nothing external calls directly —
   `*.workers.dev` has no zone, so scanners always invoke the Worker.
4. `img`: serve thumbnails as static assets / R2 custom domain so hits
   stop invoking the Worker.
