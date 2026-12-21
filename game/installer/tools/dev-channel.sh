#!/usr/bin/env bash
# Flux Rec Dev: rebrand the launcher source IN A CI CHECKOUT ONLY (build-flux-rec-dev.yml).
# Never run this in a working tree you commit from: the public launcher keeps the
# committed names. Gives the dev build its own install dir, app-data dir, shortcuts,
# uninstall key, window titles and update tag prefix so it can sit next to the public
# Ripo Team Launcher without touching it.
set -euo pipefail
cd "$(dirname "$0")/.."
files=(src/*.rs)
sed -i \
  -e 's/\.join("FluxRec")/.join("FluxRecDev")/g' \
  -e 's/Games\\\\FluxRec"/Games\\\\FluxRecDev"/g' \
  -e 's/Ripo Team Launcher\.lnk/Flux Rec Dev Launcher.lnk/g' \
  -e 's/Flux Rec\.lnk/Flux Rec Dev.lnk/g' \
  -e 's/RipoTeam\.FluxRec"/RipoTeam.FluxRecDev"/g' \
  -e 's/("DisplayName", "REG_SZ", "Flux Rec"/("DisplayName", "REG_SZ", "Flux Rec Dev"/' \
  -e 's/"Ripo Team Launcher"/"Flux Rec Dev [DEV]"/g' \
  -e 's/"Ripo Team Launcher v{}/"Flux Rec Dev [DEV] v{}/g' \
  "${files[@]}"
sed -i \
  -e 's/const RELEASE_TAG_PREFIX: &str = "ripo-team-launcher-v";/const RELEASE_TAG_PREFIX: \&str = "fluxrec-dev-v";/' \
  -e 's/const LEGACY_RELEASE_TAG_PREFIX: &str = "recflare-installer-v";/const LEGACY_RELEASE_TAG_PREFIX: \&str = "fluxrec-dev-legacy-v";/' \
  src/updater.rs
# Unit tests assert the public names; the dev build only needs `cargo build`.
grep -q 'RELEASE_TAG_PREFIX: &str = "fluxrec-dev-v"' src/updater.rs
grep -q 'FluxRecDev' src/main.rs
grep -q 'RipoTeam.FluxRecDev' src/main.rs
echo "dev-channel rebrand applied:"
grep -n 'FluxRecDev\|Flux Rec Dev\|fluxrec-dev' src/*.rs | head -40
