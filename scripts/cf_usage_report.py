#!/usr/bin/env python3
"""Read-only Cloudflare Workers usage report (used by .github/workflows/cf-usage-report.yml).

Only GET calls and GraphQL analytics queries. Prints aggregated counts and script names.
The API token is read from CF_TOKEN and never printed; the account id is masked.
"""
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

API = "https://api.cloudflare.com/client/v4"
TOKEN = os.environ.get("CF_TOKEN", "").strip()
if not TOKEN:
    sys.exit("CF_TOKEN is empty (repo secret CLOUDFLARE_API_TOKEN missing?)")


def call(method, path, body=None):
    url = path if path.startswith("http") else API + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {TOKEN}",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "{}")
        except Exception:
            return e.code, {}


def errors(j):
    return "; ".join(f"{e.get('code')}: {e.get('message')}" for e in (j.get("errors") or []))[:300]


def mask(s):
    return (s[:4] + "…" + s[-2:]) if s and len(s) > 8 else "…"


def graphql(query, variables):
    return call("POST", "/graphql", {"query": query, "variables": variables})


print("== token")
st, j = call("GET", "/user/tokens/verify")
print("verify:", st, (j.get("result") or {}).get("status"), errors(j))

st, j = call("GET", "/accounts?per_page=50")
accounts = j.get("result") or []
print("accounts visible:", len(accounts), errors(j))
if not accounts:
    sys.exit("no account visible to this token")

for acct in accounts:
    aid = acct["id"]
    print(f"\n######## account {mask(aid)} ({acct.get('name', '')[:3]}…)")

    # ---- deployed scripts, crons, subdomain
    st, j = call("GET", f"/accounts/{aid}/workers/scripts")
    scripts = j.get("result") or []
    print(f"\n== workers scripts: {len(scripts)} ({st} {errors(j)})")
    for s in sorted(scripts, key=lambda s: s.get("id", "")):
        st2, sch = call("GET", f"/accounts/{aid}/workers/scripts/{s['id']}/schedules")
        crons = [x.get("cron") for x in ((sch.get("result") or {}).get("schedules") or [])]
        print(f"  {s['id']:<28} modified={str(s.get('modified_on', ''))[:19]} crons={crons or '-'}")

    st, j = call("GET", f"/accounts/{aid}/workers/subdomain")
    sub = (j.get("result") or {}).get("subdomain")
    print("workers.dev subdomain:", sub or "-")

    st, j = call("GET", f"/zones?account.id={aid}&per_page=50")
    zones = j.get("result") or []
    print(f"zones: {len(zones)}")
    for z in zones:
        st2, r = call("GET", f"/zones/{z['id']}/workers/routes")
        for route in r.get("result") or []:
            print(f"  route {route.get('pattern')} -> {route.get('script')}")

    # ---- Workers invocations per script per hour, last 7 days (1 query per day)
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
    q = """
    query($acct: string!, $from: Time!, $to: Time!) {
      viewer { accounts(filter: {accountTag: $acct}) {
        workersInvocationsAdaptive(limit: 10000, filter: {datetime_geq: $from, datetime_lt: $to}) {
          sum { requests errors subrequests }
          dimensions { scriptName datetimeHour status }
        }
      } }
    }"""
    per_day_script = {}
    per_hour_total = {}
    per_script_status = {}
    graphql_errors = set()
    for d in range(7, -1, -1):
        start = (now - dt.timedelta(days=d)).replace(hour=0)
        end = start + dt.timedelta(days=1)
        if start > now:
            continue
        st, j = graphql(q, {"acct": aid, "from": start.isoformat().replace("+00:00", "Z"),
                            "to": min(end, now + dt.timedelta(hours=1)).isoformat().replace("+00:00", "Z")})
        if j.get("errors"):
            graphql_errors.add(json.dumps(j["errors"])[:300])
        accts = (((j.get("data") or {}).get("viewer") or {}).get("accounts") or [])
        rows = accts[0]["workersInvocationsAdaptive"] if accts else []
        for row in rows:
            dim, s = row["dimensions"], row["sum"]
            day = dim["datetimeHour"][:10]
            key = (day, dim["scriptName"])
            agg = per_day_script.setdefault(key, [0, 0, 0])
            agg[0] += s["requests"]; agg[1] += s["errors"]; agg[2] += s["subrequests"]
            per_hour_total[dim["datetimeHour"][:13]] = per_hour_total.get(dim["datetimeHour"][:13], 0) + s["requests"]
            ss = per_script_status.setdefault(dim["scriptName"], {})
            ss[dim["status"]] = ss.get(dim["status"], 0) + s["requests"]
    for e in graphql_errors:
        print("graphql error:", e)

    days = sorted({k[0] for k in per_day_script})
    print("\n== Workers requests per UTC day per script (requests / errors / subrequests)")
    for day in days:
        rows = sorted(((k[1], v) for k, v in per_day_script.items() if k[0] == day), key=lambda x: -x[1][0])
        total = sum(v[0] for _, v in rows)
        print(f"\n{day}  TOTAL {total}")
        for name, v in rows:
            print(f"  {name:<28} {v[0]:>8} {v[1]:>7} {v[2]:>8}")

    print("\n== status by script (7d)")
    for name, ss in sorted(per_script_status.items(), key=lambda x: -sum(x[1].values())):
        print(f"  {name:<28} {dict(sorted(ss.items(), key=lambda x: -x[1]))}")

    print("\n== requests per UTC hour (all scripts)")
    for hour in sorted(per_hour_total):
        n = per_hour_total[hour]
        print(f"  {hour}:00  {n:>7}  {'#' * min(80, n // 250)}")

    # ---- Durable Objects (separate quota) — best effort
    qdo = """
    query($acct: string!, $from: Time!, $to: Time!) {
      viewer { accounts(filter: {accountTag: $acct}) {
        durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: {datetime_geq: $from, datetime_lt: $to}) {
          sum { requests }
          dimensions { date scriptName }
        }
      } }
    }"""
    st, j = graphql(qdo, {"acct": aid, "from": (now - dt.timedelta(days=7)).isoformat().replace("+00:00", "Z"),
                          "to": now.isoformat().replace("+00:00", "Z")})
    accts = (((j.get("data") or {}).get("viewer") or {}).get("accounts") or [])
    rows = accts[0]["durableObjectsInvocationsAdaptiveGroups"] if accts else []
    print(f"\n== Durable Object requests per day/script ({errors(j) or 'ok'})")
    for row in sorted(rows, key=lambda r: (r["dimensions"]["date"], -r["sum"]["requests"])):
        print(f"  {row['dimensions']['date']} {row['dimensions']['scriptName']:<24} {row['sum']['requests']}")
