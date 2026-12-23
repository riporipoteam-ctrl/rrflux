#!/bin/sh
cp flux-vm.db "flux-vm-$(date +%Y%m%d-%H%M).db" 2>/dev/null; ls -t flux-vm-*.db 2>/dev/null | tail -n +15 | xargs -r rm
