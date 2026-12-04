"""Roomie AI Space: chat (LLM), speech-to-text, text-to-speech, and vision for Flux Rec's Roomie."""
import io
import os
import threading

import httpx
import numpy as np
import soundfile as sf
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, Response

HF_TOKEN = os.environ.get("HF_TOKEN", "")
ROOMIE_TOKEN = os.environ.get("ROOMIE_TOKEN") or HF_TOKEN
LLMS = [m for m in [os.environ.get("ROOMIE_LLM"), "meta-llama/Llama-3.1-8B-Instruct", "Qwen/Qwen2.5-7B-Instruct"] if m]
VLMS = [m for m in [os.environ.get("ROOMIE_VLM"), "Qwen/Qwen2.5-VL-7B-Instruct", "google/gemma-3-27b-it"] if m]
VOICE = os.environ.get("ROOMIE_VOICE", "am_puck")
ROUTER = "https://router.huggingface.co/v1/chat/completions"
SYSTEM = (
    "You are Roomie, the player's cheerful robot companion in Flux Rec, a Rec Room style social game. "
    "Keep replies short and spoken-friendly (1-3 sentences, no emoji, no markdown). Stay in character. "
    "When a message includes [What Roomie sees right now: ...], treat it as what your own eyes see."
)

app = FastAPI(title="Roomie AI")
_lock = threading.Lock()
_whisper = None
_kokoro = None


def _auth(token: str | None):
    if not ROOMIE_TOKEN or token != ROOMIE_TOKEN:
        raise HTTPException(status_code=401, detail="bad token")


def _whisper_model():
    global _whisper
    with _lock:
        if _whisper is None:
            from faster_whisper import WhisperModel
            _whisper = WhisperModel("base.en", device="cpu", compute_type="int8")
    return _whisper


def _kokoro_model():
    global _kokoro
    with _lock:
        if _kokoro is None:
            from kokoro_onnx import Kokoro
            _kokoro = Kokoro("/app/models/kokoro-v1.0.onnx", "/app/models/voices-v1.0.bin")
    return _kokoro


async def _router(models: list[str], messages: list, max_tokens: int) -> str | None:
    async with httpx.AsyncClient(timeout=60) as client:
        for model in models:
            try:
                r = await client.post(
                    ROUTER,
                    headers={"Authorization": f"Bearer {HF_TOKEN}"},
                    json={"model": model, "messages": messages, "max_tokens": max_tokens, "temperature": 0.7},
                )
                if r.status_code == 200:
                    text = (r.json().get("choices") or [{}])[0].get("message", {}).get("content")
                    if text and text.strip():
                        return text.strip()
            except Exception:
                continue
    return None


@app.get("/")
def health():
    return {"ok": True, "service": "roomie-ai", "llm": LLMS[0], "vlm": VLMS[0], "voice": VOICE}


@app.post("/roomie/chat")
async def chat(request: Request, x_roomie_token: str | None = Header(default=None)):
    _auth(x_roomie_token)
    body = await request.json()
    msgs = [m for m in (body.get("messages") or []) if isinstance(m, dict) and isinstance(m.get("content"), str)]
    if not msgs:
        raise HTTPException(400, "no messages")
    if msgs[0].get("role") != "system":
        msgs = [{"role": "system", "content": SYSTEM}] + msgs
    reply = await _router(LLMS, msgs[-14:], 200)
    if not reply:
        raise HTTPException(503, "model unavailable")
    return {"reply": reply[:500]}


@app.post("/roomie/vision")
async def vision(request: Request, x_roomie_token: str | None = Header(default=None)):
    _auth(x_roomie_token)
    body = await request.json()
    image = body.get("image")
    if not isinstance(image, str) or not (image.startswith("data:image/") or image.startswith("https://")):
        raise HTTPException(400, "image must be a data:image URL or https URL")
    prompt = (body.get("prompt") or "Describe what you see.")[:500]
    messages = [{"role": "user", "content": [
        {"type": "text", "text": "You are Roomie's eyes in a colorful game world. In 1-2 short sentences, describe "
                                 "what is in this view (people, objects, place). Player asked: " + prompt},
        {"type": "image_url", "image_url": {"url": image}},
    ]}]
    desc = await _router(VLMS, messages, 160)
    if not desc:
        raise HTTPException(503, "vision model unavailable")
    return {"description": desc[:1200]}


@app.post("/roomie/stt")
async def stt(request: Request, x_roomie_token: str | None = Header(default=None)):
    _auth(x_roomie_token)
    data = await request.body()
    if not data or len(data) > 2_000_000:
        raise HTTPException(400, "bad audio")
    try:
        audio, rate = sf.read(io.BytesIO(data), dtype="float32")
    except Exception:
        raise HTTPException(400, "unreadable audio")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if rate != 16000 and len(audio):
        idx = np.linspace(0, len(audio) - 1, int(len(audio) * 16000 / rate))
        audio = np.interp(idx, np.arange(len(audio)), audio).astype("float32")
    segments, _ = _whisper_model().transcribe(audio, language="en", beam_size=1, vad_filter=True)
    return {"text": " ".join(s.text.strip() for s in segments).strip()}


@app.post("/roomie/tts")
async def tts(request: Request, x_roomie_token: str | None = Header(default=None)):
    _auth(x_roomie_token)
    body = await request.json()
    text = (body.get("text") or "").strip()[:500]
    if not text:
        raise HTTPException(400, "empty text")
    samples, rate = _kokoro_model().create(text, voice=body.get("voice") or VOICE, speed=1.05, lang="en-us")
    samples = np.asarray(samples, dtype="float32")
    if rate != 24000 and len(samples):
        idx = np.linspace(0, len(samples) - 1, int(len(samples) * 24000 / rate))
        samples = np.interp(idx, np.arange(len(samples)), samples)
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    return Response(pcm, media_type="application/octet-stream", headers={
        "x-audio-format": "pcm16le", "x-audio-sample-rate": "24000", "x-audio-channels": "1"})


@app.exception_handler(Exception)
async def oops(_request, exc):
    return JSONResponse({"error": str(exc)[:300]}, status_code=500)
