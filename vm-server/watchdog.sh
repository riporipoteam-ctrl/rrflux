#!/bin/sh
# Restart server if /health fails (cron 1min, this VM only; hosted
# platforms restart apps themselves). Env: PORT, DB_PATH.
PORT="${PORT:-8787}"; export PORT
curl -sf "localhost:${PORT}/health" >/dev/null || (cd "$(dirname "$0")" && nohup node server.mjs >>/tmp/flux-vm.log 2>&1 &)
