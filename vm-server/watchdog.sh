#!/bin/sh
curl -sf localhost:8787/health >/dev/null || (cd "$(dirname "$0")" && PORT=8787 nohup node server.mjs >>/tmp/flux-vm.log 2>&1 &)
