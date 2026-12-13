"""Roomie WebRTC peer (no Cloudflare SFU).

Free Gradio Space: aiortc terminates the game client's OpenAI-Realtime
WebRTC call. Data-channel events relay to the ai worker's /v1/realtime
WebSocket (chat/STT/TTS already work there); mic audio is buffered and
committed on silence, TTS PCM deltas play back on the audio track.
HF Spaces block raw UDP, so ICE uses public TURN relay candidates.
"""
import asyncio, base64, json, os, time
import numpy as np
from aiohttp import web, ClientSession
from aiortc import RTCPeerConnection, RTCSessionDescription, RTCConfiguration, RTCIceServer
from aiortc.mediastreams import MediaStreamTrack
from av import AudioFrame

AI_WS = os.environ.get("ROOMIE_AI_WS", "wss://ai.ripo-ripoteam.workers.dev/v1/realtime")
ICE = RTCConfiguration(iceServers=[
    RTCIceServer("stun:stun.l.google.com:19302"),
    RTCIceServer("turn:openrelay.metered.ca:80", username="openrelayproject", credential="openrelayproject"),
    RTCIceServer("turn:openrelay.metered.ca:443", username="openrelayproject", credential="openrelayproject"),
    RTCIceServer("turns:openrelay.metered.ca:443", username="openrelayproject", credential="openrelayproject"),
])
pcs = set()

class TtsTrack(MediaStreamTrack):
    kind = "audio"
    def __init__(self):
        super().__init__()
        self.queue = asyncio.Queue()  # int16 mono 48k chunks
        self.buf = np.zeros(0, dtype=np.int16)
        self.pts = 0
    def push_pcm24k(self, pcm: bytes):
        a = np.frombuffer(pcm, dtype=np.int16)
        up = np.repeat(a, 2)  # 24k -> 48k
        self.queue.put_nowait(up)
    async def recv(self):
        while len(self.buf) < 960:
            try:
                chunk = await asyncio.wait_for(self.queue.get(), timeout=0.02)
                self.buf = np.concatenate([self.buf, chunk])
            except asyncio.TimeoutError:
                break
        if len(self.buf) >= 960:
            frame_data, self.buf = self.buf[:960], self.buf[960:]
        else:
            frame_data = np.zeros(960, dtype=np.int16)
        frame = AudioFrame(format="s16", layout="mono", samples=960)
        frame.planes[0].update(frame_data.tobytes())
        frame.sample_rate = 48000
        frame.pts = self.pts
        self.pts += 960
        frame.time_base = __import__("fractions").Fraction(1, 48000)
        await asyncio.sleep(0.02)
        return frame

async def offer(request):
    params = await request.json()
    secret = params.get("client_secret", "")
    pc = RTCPeerConnection(configuration=ICE)
    pcs.add(pc)
    tts = TtsTrack()
    pc.addTrack(tts)
    state = {"ws": None, "mic": bytearray(), "last_voice": 0.0, "speaking": False}

    async def ws_connect():
        session = ClientSession()
        ws = await session.ws_connect(AI_WS, headers={"Authorization": f"Bearer {secret}"})
        state["ws"] = ws
        async for msg in ws:
            if msg.type.name != "TEXT":
                continue
            ev = json.loads(msg.data)
            if ev.get("type") == "response.output_audio.delta" and ev.get("delta"):
                tts.push_pcm24k(base64.b64decode(ev["delta"]))
            dc = state.get("dc")
            if dc and dc.readyState == "open":
                dc.send(msg.data)
    async def ws_safe():
        try: await ws_connect()
        except Exception as e: print('ws relay failed', e)
    asyncio.ensure_future(ws_safe())

    async def commit_mic():
        ws = state["ws"]
        if not ws or len(state["mic"]) < 4800:
            state["mic"] = bytearray(); return
        pcm48 = np.frombuffer(bytes(state["mic"]), dtype=np.int16)
        pcm24 = pcm48[::2].tobytes()
        state["mic"] = bytearray()
        await ws.send_json({"type": "input_audio_buffer.append", "audio": base64.b64encode(pcm24).decode()})
        await ws.send_json({"type": "input_audio_buffer.commit"})
        await ws.send_json({"type": "response.create"})

    @pc.on("track")
    def on_track(track):
        if track.kind != "audio":
            return
        async def pump():
            while True:
                try:
                    frame = await track.recv()
                except Exception:
                    return
                a = frame.to_ndarray().flatten().astype(np.int16)
                if frame.sample_rate == 48000:
                    state["mic"] += a.tobytes()
                if np.abs(a).mean() > 300:
                    state["last_voice"] = time.time(); state["speaking"] = True
                elif state["speaking"] and time.time() - state["last_voice"] > 1.2:
                    state["speaking"] = False
                    asyncio.ensure_future(commit_mic())
        asyncio.ensure_future(pump())

    @pc.on("datachannel")
    def on_dc(dc):
        state["dc"] = dc
        @dc.on("message")
        def on_msg(message):
            ws = state["ws"]
            if ws and isinstance(message, str):
                asyncio.ensure_future(ws.send_str(message))

    @pc.on("connectionstatechange")
    async def on_state():
        if pc.connectionState in ("failed", "closed", "disconnected"):
            pcs.discard(pc)
            await pc.close()

    await pc.setRemoteDescription(RTCSessionDescription(sdp=params["sdp"], type="offer"))
    answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    # wait ICE gathering (TURN relay candidates) before answering
    for _ in range(100):
        if pc.iceGatheringState == "complete":
            break
        await asyncio.sleep(0.1)
    return web.json_response({"sdp": pc.localDescription.sdp, "type": "answer"})

async def health(_):
    return web.json_response({"ok": True, "peers": len(pcs)})

# Gradio SDK (free; Docker needs PRO): mount /offer on Gradio's FastAPI app.
import gradio as gr
from fastapi import Request
from fastapi.responses import JSONResponse

with gr.Blocks(title="Roomie WebRTC") as demo:
    gr.Markdown("**Roomie WebRTC** peer. POST /offer")

@demo.app.post("/offer")
async def offer_route(request: Request):
    params = await request.json()
    class R:  # adapt to aiohttp-style handler above
        async def json(self): return params
    resp = await offer(R())
    return JSONResponse(json.loads(resp.text))

@demo.app.get("/health")
async def health_route():
    return {"ok": True, "peers": len(pcs)}

if __name__ == "__main__":
    demo.launch(server_name="0.0.0.0", server_port=7860)
