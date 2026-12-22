# CF usage investigation - state (2026-12-22 20:05 UTC)

## Facts
- Single CF account bb47472865954858c5044e5521884bf1, Workers Free plan.
- Limit: 100,000 worker requests/day per account (all scripts), resets 00:00 UTC. Over limit => HTTP 429 / "error code: 1027" (seen live on ns + api at 20:01 UTC; /api/config/v2 still 200 from CF edge cache, cf-cache-status HIT).
- 24h script mix (GraphQL workersInvocationsAdaptive, probe run 8): api 271,255 req (97%), match 2,337, ripoai-nvidia 1,445, img 935, econ 590, rooms 543, rest tiny.
- Hourly api spikes (UTC): Dec 20 09-11 = 100k/329k/211k; Dec 21 11-13 = 238k/242k/88k; Dec 21 18-19 = 59k/73k; Dec 22 16-18 = 79k/94k/60k. Between spikes steady ~1.3-1.5k/h all day (incl. open hours before any test).
- EWR spikes = GitHub Actions CI emulator runs; ZAG spikes = ripo's phone.
- Static-assets snapshot optimization for config GET routes exists on agent/cf-usage branch (server/apps/api/static-assets/, wrangler assets block, sync test) - NOT on main / NOT deployed.
- CF edge cache already answers public Cache-Control GETs (cf-cache-status HIT) while worker is throttled, so those skip invocations.
- KV ops 24h tiny (reads 246). No obvious D1 dataset rows returned by probe.
- CF Workers Paid = $5/mo min, 10M req/mo included (~333k/day), then $0.30/M.

## Next steps
1. Instrument api worker: in-memory Map of route counts (normalize numeric ids), flush one JSON row per ~60s into D1 table usage_flushes via DB binding; read back via CF D1 REST query in the probe workflow.
2. Deploy instrumented api: workflow_dispatch deploy-workers.yml with ref=<branch>, inputs workers=api, target=workers-dev (or push server/apps/api change to main).
3. Cut hot dynamic routes after counting; check client-side polling.
4. Merge static-assets + counter changes to main so deploy-workers.yml picks them up.
5. Probe: .github/workflows/agent-cf-usage.yml on agent/cf-usage writes diag/cf-usage/report.json (push yml or workflow_dispatch to rerun).
