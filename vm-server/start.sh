#!/bin/sh
# Altare / generic container start (no systemd, no Dockerfile flow there).
# Altare Always Free: 4GB RAM, 1.25 CPU, 1 server, 1 port, no sleep,
# no card; phone-number link + Discord link gate before first start.
# Runtime: Node 24. Install: none (zero dependencies).
# Env to set in console: PORT=<allocated port> (DB_PATH defaults to
# /home/data/flux-vm.db, persistent on Azure; ./data fallback if unwritable)
# ADMIN_TOKEN=<set in console only, never in repo>
set -e
cd "$(dirname "$0")"
if [ -z "$DB_PATH" ]; then
  if mkdir -p /home/data 2>/dev/null && [ -w /home/data ]; then DB_PATH=/home/data/flux-vm.db;
  else DB_PATH=./data/flux-vm.db; fi
fi
export DB_PATH
# Behind the platform proxy: key auth throttle on X-Forwarded-For, not the
# shared proxy IP. Override TRUST_PROXY=0 only if directly exposed.
TRUST_PROXY="${TRUST_PROXY:-1}"; export TRUST_PROXY
mkdir -p "$(dirname "$DB_PATH")"
exec node server.mjs
