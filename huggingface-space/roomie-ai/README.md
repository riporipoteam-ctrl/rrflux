---
title: Roomie AI
emoji: 🤖
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# Roomie AI (Flux Rec) — OPTIONAL

> Not deployed: Hugging Face now requires PRO for Docker Spaces (402 on create, 2026-12-04).
> Roomie runs from the `ai` worker's built-in backend (`server/apps/ai/src/roomie-builtin.ts`) instead.
> If you get PRO: create Space `riponoob/roomie-ai` from this folder, add Space secret `HF_TOKEN`,
> and set the ai worker var `ROOMIE_VOICE_URL=https://riponoob-roomie-ai.hf.space/roomie/tts` to use
> local Whisper + Kokoro instead.

Brain, ears, voice and eyes for Roomie, called by the `ai` Cloudflare worker
(`server/apps/ai`, `ROOMIE_VOICE_URL=https://riponoob-roomie-ai.hf.space/roomie/tts`).

| Endpoint | In | Out | Model |
|---|---|---|---|
| `POST /roomie/chat` | `{messages:[{role,content}]}` | `{reply}` | HF router, `ROOMIE_LLM` (default Llama 3.1 8B Instruct, falls back to Qwen 2.5 7B) |
| `POST /roomie/stt` | `audio/wav` body | `{text}` | faster-whisper `base.en` (CPU, int8) |
| `POST /roomie/tts` | `{text}` | PCM16 LE, 24 kHz mono (`x-audio-*` headers) | Kokoro 82M ONNX, voice `ROOMIE_VOICE` (default `am_puck`) |
| `POST /roomie/vision` | `{image: data-URL or https URL, prompt}` | `{description}` | HF router, `ROOMIE_VLM` (default Qwen2.5-VL 7B) |

Every call needs header `x-roomie-token` equal to the Space secret `ROOMIE_TOKEN`
(or `HF_TOKEN` when `ROOMIE_TOKEN` is unset). Space secret `HF_TOKEN` is required.
