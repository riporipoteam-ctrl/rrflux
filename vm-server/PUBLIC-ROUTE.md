# Public route for flux-vm-api — verdict 2026-12-23

Server needs: always-on (WS chat + 25s long-poll die on sleep), 1 public
HTTPS port with WebSocket upgrade, persistent disk for SQLite, ~110MB RSS
at 500 simulated players, no card/PayPal at any step. No signup done here —
browser parent/Ripoyt does accounts. Configs in this folder are deploy-ready:
`Dockerfile`, `railway.toml`, `start.sh` (Altare/generic).

## Ranked

### 1. Altare Always Free — best fit, phone gate is the blocker
- 4GB RAM / 1.25 CPU / 15GB disk, 1 server, 1 port, **does not sleep**,
  no card, no trial expiry (altare.gg help, verified in search 2026-12-23;
  some pages list 20-40GB disk/2 slots — quotas churn, console is truth).
- Gates: **link a phone number** to unlock hosting + link Discord before
  first start. Container/sandbox, not a VM: no systemd. GitHub flow does
  NOT support Dockerfile — deploy via Node 24 runtime + `sh start.sh`,
  set `PORT` to the allocated port, `DB_PATH=./data/flux-vm.db`.
- Risks: region capacity (Singapore/Amsterdam/Tokyo/Stockholm reports vary),
  partial outages seen in trials, 1 port only (fine: HTTP+WS share it),
  public hostname format unconfirmed until account exists — verify the
  allocated address serves HTTPS + WS upgrade before pointing clients at it.
- Test-ready checklist: signup → phone link → Discord link → create server
  (all 4GB in one) → upload vm-server/ → start cmd `sh start.sh` →
  `curl https://<host>/health`, WS connect `/chat/ws?token=`, 500-player
  `load-test.mjs` against public URL.

### 2. CMO Studio Free — commercial OK, specs unpublished
- Free plan: 1 project, 1 Postgres DB (0.5GB), 1GB files, no card,
  **commercial use allowed**, Node.js supported, `name.madebycmo.com`
  HTTPS + own domain free on every plan, EU (Sweden/Norway) or US region
  on Azure (studio.cmopartners.co, checked 2026-12-23).
- Unpublished: RAM/CPU caps, sleep policy, WebSocket support, bandwidth.
  Our server is SQLite-on-disk; if the filesystem is ephemeral, DB resets
  per deploy (seed.json re-loads catalogue; accounts/chat would not persist)
  unless moved to their Postgres — a port, not a config change.
- Verdict: viable only after a deploy test proves WS + no-sleep + disk
  persistence. Do not point production clients at it on marketing claims.

### 3. Railway Free — works, sleeps (bad for WS/long-poll)
- $5/mo usage credit, no card, resets monthly (docs.railway.com/pricing/
  free-plan; raised $1→$5 on 2026-12-04). Free caps ~1 vCPU/0.5GB RAM —
  RSS fits. **Services sleep when idle**: WS drops, long-poll breaks,
  wake latency on first request. 30-day trial: $5 once, 1GB, no sleep —
  good for a public proof month, not the permanent route.
- `railway.toml` + `Dockerfile` ready; add Volume at `/data` or SQLite
  resets per deploy. $5 metered: always-awake 0.5GB may exhaust credit
  before month end — unverified until run.

### Dead ends (already established, do not retry)
- Tailscale Funnel: client-only on this VM, no connected tailnet.
- Cloudflare Tunnel: needs a zone on own domain; flux.sitey.my is a
  subdomain of someone else's zone, cannot add it.
- This VM direct: localhost:8787 only, no public ingress.

## Recommendation
Altare first (only no-sleep + 4GB + $0/no-card), CMO Studio as parallel
test (commercial terms are the cleanest), Railway trial only for a quick
public proof URL. Whichever lands: verify `/health`, WS chat, long-poll
and load test on the **public** URL, keep Cloudflare fallback in client
config, and only then point hot paths at it. No forced game re-download.
