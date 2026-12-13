---
title: Roomie WebRTC
emoji: 🤖
colorFrom: blue
colorTo: indigo
sdk: gradio
sdk_version: "6.32.0"
app_file: app.py
python_version: "3.12"
app_port: 7860
pinned: false
short_description: Roomie realtime WebRTC peer (aiortc, no SFU)
---
# Roomie WebRTC
aiortc peer for Flux Rec Roomie. POST /offer {sdp, client_secret} -> SDP answer.
Data channel relays to ai worker /v1/realtime WS; mic STT + TTS via worker.
Deploy: create Space riponoob/roomie-webrtc (gradio sdk, free), upload this folder,
set ai worker var ROOMIE_WEBRTC_URL=https://riponoob-roomie-webrtc.hf.space
