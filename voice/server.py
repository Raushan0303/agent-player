"""Vesper's voice server: local WebRTC signalling plus one Pipecat bot per call.

The Vesper Mac app starts this (127.0.0.1:7788) and talks to it from a hidden
web view, so the browser engine cancels Vesper's own voice from the mic and the
user can talk over it. Keys come from agent-player/.env and never leave this Mac
except to Deepgram, Anthropic and ElevenLabs.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
ENV = Path(os.getenv("VESPER_ENV_FILE") or HERE.parent / ".env")
load_dotenv(ENV)
sys.path.insert(0, str(HERE))

import aiohttp  # noqa: E402
import sessions  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import BackgroundTasks, FastAPI, HTTPException  # noqa: E402
from fastapi.responses import FileResponse, JSONResponse  # noqa: E402
from loguru import logger  # noqa: E402
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection  # noqa: E402
from pipecat.transports.smallwebrtc.request_handler import (  # noqa: E402
    SmallWebRTCPatchRequest,
    SmallWebRTCRequest,
    SmallWebRTCRequestHandler,
)

from bot import MODEL, run_bot  # noqa: E402

REQUIRED = ("DEEPGRAM_API_KEY", "ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY")
app = FastAPI()
signalling = SmallWebRTCRequestHandler()


@app.get("/")
async def page():
    return FileResponse(HERE / "client" / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/vesper-voice.js")
async def script():
    return FileResponse(HERE / "client" / "dist" / "vesper-voice.js", headers={"Cache-Control": "no-store"})


@app.get("/health")
async def health():
    load_dotenv(ENV, override=True)  # A key added to .env counts without a restart.
    missing = [name for name in REQUIRED if not os.getenv(name)]
    return JSONResponse({"ok": not missing, "missing": missing, "model": MODEL})


@app.get("/details/{session_id}")
async def details(session_id: str):
    # Validate against the entire index, including an older task still open on a card.
    if not session_id.isascii() or not session_id.replace("-", "").replace("_", "").isalnum():
        raise HTTPException(404)
    try:
        async with aiohttp.ClientSession() as http:
            if not any(s.get("id") == session_id for s in await sessions.all_sessions(http)):
                raise HTTPException(404)
            detail = await sessions.details(http, session_id)
            if "error" in detail:
                raise HTTPException(404)
            return JSONResponse(detail, headers={"Cache-Control": "no-store"})
    except (aiohttp.ClientError, TimeoutError) as error:
        raise HTTPException(503) from error


@app.post("/api/offer")
async def offer(request: SmallWebRTCRequest, background: BackgroundTasks):
    load_dotenv(ENV, override=True)

    async def started(connection: SmallWebRTCConnection):
        background.add_task(run_bot, connection, request.request_data or {})

    return await signalling.handle_web_request(request=request, webrtc_connection_callback=started)


@app.patch("/api/offer")
async def candidate(request: SmallWebRTCPatchRequest):
    await signalling.handle_patch_request(request)
    return {"status": "success"}


def main() -> None:
    logger.remove()
    logger.add(sys.stderr, level=os.getenv("VESPER_VOICE_LOG", "INFO"))
    port = int(os.getenv("VESPER_VOICE_PORT", "7788"))
    # Loopback only: the call, the keys and the page never face the network.
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
