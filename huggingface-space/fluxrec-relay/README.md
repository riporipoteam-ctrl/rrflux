---
title: Ripo Team Server (Flux Rec relay)
emoji: 🎮
colorFrom: red
colorTo: green
sdk: gradio
sdk_version: "6.32.0"
app_file: app.py
python_version: "3.12"
app_port: 7860
pinned: true
short_description: Tachyon room server for Flux Rec via a Pinggy UDP tunnel
---

# Ripo Team Server — Flux Rec cloud relay

Runs the **Tachyon** room/voice server (UDP 7777) and exposes it through a free
**Pinggy UDP tunnel** (UDP carried over outbound TLS 443 — HF Spaces block raw UDP and any
outbound port other than 80/443/8080, which is why playit can't run here).

A supervisor loop in `app.py` keeps Tachyon running, proves it answers a LiteNetLib
ConnectRequest, opens the tunnel, resolves its public address to an IPv4 literal, and
registers it with the match worker (`POST /relay/tachyon`, Ed25519-signed), heartbeating
every minute. Free Pinggy tunnels close after 60 minutes and reopen on a new port; the
supervisor re-registers each time (players in a session at that moment are disconnected).

The match worker's `*/5` cron GETs this Space to keep it awake.

**Space secrets:** `TACHYON_SERVER_KEY_B64` (server RSA keypair — never regenerate),
`TACHYON_RELAY_SIGNING_KEY` (Ed25519 private key; its public half is
`TACHYON_RELAY_PUBKEY` in `server/apps/match/wrangler.jsonc`), optional
`TACHYON_PRESENCE_BASE`, `TACHYON_DATASET`.

Status: `GET https://match.ripo-ripoteam.workers.dev/relay/tachyon`.
