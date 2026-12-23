#!/bin/sh
# Altare / generic container start (no systemd, no Dockerfile flow there).
# Altare Always Free: 4GB RAM, 1.25 CPU, 1 server, 1 port, no sleep,
# no card; phone-number link + Discord link gate before first start.
# Runtime: Node 24. Install: none (zero dependencies).
# Env to set in console: PORT=<allocated port> DB_PATH=./data/flux-vm.db
# ADMIN_TOKEN=<secret> (optional; unset disables announcement admin)
set -e
cd "$(dirname "$0")"
mkdir -p data
exec node server.mjs
