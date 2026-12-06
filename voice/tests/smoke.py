"""Build the real Pipecat pipeline offline. No connection is offered."""
import asyncio
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
from unittest.mock import AsyncMock, patch

from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection

import bot


async def main():
    with (
        patch.dict(os.environ, DEEPGRAM_API_KEY="fixture", ELEVENLABS_API_KEY="fixture"),
        patch.object(bot.sessions, "fetch", AsyncMock(return_value=[])),
        patch.object(bot.DeepgramSTTService, "_connect", AsyncMock()),
        patch.object(bot.ElevenLabsTTSService, "_connect", AsyncMock()),
    ):
        await check_pipeline()


async def check_pipeline():
    task = asyncio.create_task(bot.run_bot(SmallWebRTCConnection(), {}))
    await asyncio.sleep(6)
    if task.done():
        task.result()  # Raises what went wrong.
    task.cancel()
    print("SMOKE OK: pipeline built and started")


asyncio.run(main())
