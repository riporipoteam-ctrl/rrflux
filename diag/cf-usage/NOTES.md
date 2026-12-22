# CF usage investigation - state (2026-12-22 20:09 UTC)

## Facts
- Single CF account bb47472865954858c5044e5521884bf1, Workers Free plan.
- Limit: 100,000 worker requests/day per account (all scripts), resets 00:00 UTC. Over limit => HTTP 429 / "error code: 1027".
- 24h script mix (probe run 8): api 271,255 req (97%), match 2,337, ripoai-nvidia 1,445, img 935, econ 590, rooms 543.
- Hourly api spikes (UTC): Dec 20 09-11 = 100k/329k/211k; Dec 21 11-13 = 238k/242k/88k; Dec 21 18-19 = 59k/73k; Dec 22 16-18 = 79k/94k/60k. Baseline ~1.3-1.5k/h all day.
- Static config GET routes already snapshotted as worker static assets on main (server/apps/api/static-assets) => free, not counted.
- CF Workers Paid = $5/mo min, 10M req/mo included (~333k/day), then $0.30/M.

## Done 20:09 UTC
- Instrumented api worker added (api.app.ts middleware; in-memory route counts, flush 1 JSON row/min to D1 `recflare` table `usage_flushes`). Commit 38ca5aba on agent/cf-usage.
- Deployed api to workers.dev via workflow_dispatch deploy-workers.yml ref=agent/cf-usage workers=api (run 51157362609, success).
- D1 table usage_flushes created (db id d08b35b7-ec2d-4730-90ea-9d217f84c4b5, name recflare).
- Readout workflow .github/workflows/agent-cf-routes.yml (push-triggered when that yml changes; writes diag/cf-usage/routes.json with top_routes/top_hour_routes, 12h window, aggregate rows). Run 51157513705 success, 0 rows yet (account throttled until 00:00 UTC).
- Probe workflow .github/workflows/agent-cf-usage.yml writes diag/cf-usage/report.json (per-script 24h + hourly 72h + KV/D1).

## Next steps
1. After 00:00 UTC (01:00 Sarajevo): let traffic run ~10 min, then trigger agent-cf-routes.yml readout (push any trivial change to .github/workflows/agent-cf-routes.yml, or dispatch if registered) and read diag/cf-usage/routes.json top_routes.
2. Cut hot dynamic routes / client polling; then merge instrumented api + workflows to main (or drop instrumentation and keep only real fixes).
3. ripo was told: free tier cannot fit 500 players; Workers Paid $5/mo minimum; code side will be prepped.
