#!/bin/sh
# WAL-safe SQLite backup. Plain `cp flux-vm.db` loses everything still in
# the -wal file (reproduced: 4KB copy, missing tables). VACUUM INTO writes
# a consistent single-file snapshot including WAL contents.
# Env: DB_PATH (default /home/data/flux-vm.db),
#      BACKUP_DIR (default: DB's directory), KEEP (default 14).
set -eu
cd "$(dirname "$0")"
DB_PATH="${DB_PATH:-/home/data/flux-vm.db}"
KEEP="${KEEP:-14}"
[ -f "$DB_PATH" ] || { echo "backup: no database at $DB_PATH" >&2; exit 1; }
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$DB_PATH")}"
mkdir -p "$BACKUP_DIR"
OUT="$BACKUP_DIR/flux-vm-$(date +%Y%m%d-%H%M%S).db"
DB_PATH="$DB_PATH" OUT="$OUT" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.DB_PATH, { readOnly: true });
db.prepare("VACUUM INTO ?").run(process.env.OUT);
db.close();
const check = new DatabaseSync(process.env.OUT, { readOnly: true });
const ok = check.prepare("PRAGMA integrity_check").get().integrity_check;
check.close();
if (ok !== "ok") { console.error("backup integrity_check:", ok); process.exit(1); }
'
echo "backup: $OUT"
# prune to newest $KEEP
ls -t "$BACKUP_DIR"/flux-vm-*.db 2>/dev/null | tail -n "+$((KEEP + 1))" | while IFS= read -r f; do rm -f "$f"; done
