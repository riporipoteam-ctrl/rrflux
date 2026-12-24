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
# One-time D1 seed install: marker prevents overwriting live writes on
# later restarts/redeploys. Packages without a seed leave the live DB alone.
if [ -f ./data/flux-vm.db.seed ] && [ ! -f "$(dirname "$DB_PATH")/.seed-20261224" ]; then
  cp ./data/flux-vm.db.seed "$DB_PATH"
  rm -f "$DB_PATH-wal" "$DB_PATH-shm"
  touch "$(dirname "$DB_PATH")/.seed-20261224"
fi
# Replication relay: runs only when both secrets/config are present in the
# host environment (never in repo). Default 60s interval bounds Cloudflare
# burn (~1,440 req/day idle) vs the relay's 15s default; override with
# REPL_RELAY_INTERVAL_MS. REPL_BOOTSTRAP=1 runs the one-time CF backfill
# before the loop — set it only for the first enable, after quota reset,
# then remove it. Without REPL_TOKEN/REPL_CF_BASE this is a no-op and the
# server runs exactly as before.
if [ -n "$REPL_TOKEN" ] && [ -n "$REPL_CF_BASE" ] && [ -f ./replication-relay.mjs ]; then
  REPL_VM_BASE="${REPL_VM_BASE:-http://127.0.0.1:${PORT:-8787}}"; export REPL_VM_BASE
  REPL_RELAY_INTERVAL_MS="${REPL_RELAY_INTERVAL_MS:-60000}"; export REPL_RELAY_INTERVAL_MS
  REPL_RELAY_STATE="${REPL_RELAY_STATE:-$(dirname "$DB_PATH")/replication-relay-state.json}"; export REPL_RELAY_STATE
  if [ "$REPL_BOOTSTRAP" = "1" ]; then
    ( sleep 5; node replication-relay.mjs --bootstrap --once || true; exec node replication-relay.mjs ) &
  else
    ( sleep 5; exec node replication-relay.mjs ) &
  fi
  echo "replication relay starting (interval ${REPL_RELAY_INTERVAL_MS}ms, bootstrap=${REPL_BOOTSTRAP:-0})"
fi
exec node server.mjs
