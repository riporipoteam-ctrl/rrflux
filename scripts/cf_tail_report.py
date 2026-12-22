#!/usr/bin/env python3
"""Aggregate `wrangler tail --format json` output (read-only diagnostics).

Reads JSON events from stdin, prints request counts by script/method/host/path-pattern/status,
by hashed client IP and by user agent. IPs are hashed; queries and headers are never printed.
"""
import collections
import hashlib
import json
import re
import sys

raw = sys.stdin.read()
events = []
dec = json.JSONDecoder()
i = 0
while i < len(raw):
    while i < len(raw) and raw[i] in " \r\n\t":
        i += 1
    if i >= len(raw):
        break
    try:
        obj, j = dec.raw_decode(raw, i)
        events.append(obj)
        i = j
    except json.JSONDecodeError:
        nl = raw.find("\n", i)
        i = len(raw) if nl < 0 else nl + 1


def pattern(path):
    path = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27,}", ":guid", path, flags=re.I)
    path = re.sub(r"/\d+(?=/|$)", "/:n", path)
    path = re.sub(r"/[A-Za-z0-9_-]{24,}(\.[a-z0-9]+)?(?=/|$)", r"/:key\1", path)
    return path


by_route = collections.Counter()
by_ip = collections.Counter()
by_ua = collections.Counter()
by_ip_route = collections.Counter()
status_by_route = collections.defaultdict(collections.Counter)
first = last = None
for ev in events:
    e = ev.get("event") or {}
    req = e.get("request") or {}
    url = req.get("url") or ""
    if not url:
        continue
    m = re.match(r"https?://([^/]+)(/[^?#]*)?", url)
    host = m.group(1) if m else "?"
    path = pattern((m.group(2) if m else "/") or "/")
    method = req.get("method", "?")
    headers = {k.lower(): v for k, v in (req.get("headers") or {}).items()}
    ip = headers.get("cf-connecting-ip", "?")
    iph = hashlib.sha256(ip.encode()).hexdigest()[:8]
    ua = (headers.get("user-agent") or "?")[:70]
    status = (e.get("response") or {}).get("status", ev.get("outcome"))
    key = f"{ev.get('scriptName', '?'):<12} {method:<6} {host.split('.')[0]:<12} {path}"
    by_route[key] += 1
    status_by_route[key][str(status)] += 1
    by_ip[iph] += 1
    by_ua[ua] += 1
    by_ip_route[(iph, key)] += 1
    ts = ev.get("eventTimestamp")
    if ts:
        first = ts if first is None else min(first, ts)
        last = ts if last is None else max(last, ts)

secs = max(1, ((last or 0) - (first or 0)) / 1000)
print(f"events: {len(events)} over {secs:.0f}s ({len(events) / secs * 60:.1f} req/min)")
print("\n== top routes (count, req/min, statuses)")
for k, n in by_route.most_common(60):
    print(f"  {n:>6} {n / secs * 60:>8.1f}/min  {k}  {dict(status_by_route[k])}")
print("\n== clients (hashed IP)")
for k, n in by_ip.most_common(25):
    print(f"  {n:>6}  ip#{k}")
print("\n== user agents")
for k, n in by_ua.most_common(15):
    print(f"  {n:>6}  {k}")
print("\n== top (client, route)")
for (iph, k), n in by_ip_route.most_common(30):
    print(f"  {n:>6}  ip#{iph}  {k}")
