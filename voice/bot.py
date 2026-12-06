"""Hands-free Pipecat audio for the API brain.

WebRTC handles microphone ownership, echo cancellation and interruption. Smart
Turn sends each complete utterance once to the Mac. The Mac plans it with the
same context, local commands and safety checks as Fn, then returns only the
Hinglish speech to synthesize. No model round trips for tool results.
"""

from __future__ import annotations

import os
import time

import aiohttp
from loguru import logger

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import EndFrame, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.services.deepgram.stt import DeepgramSTTService
from pipecat.services.elevenlabs.tts import ElevenLabsTTSService
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.workers.runner import WorkerRunner

import sessions

MODEL = os.getenv("VESPER_MODEL", "claude-haiku-5-5")
VOICE = os.getenv("VESPER_VOICE_ID", "fG9s0SXJb213f4UxVHyG")  # Ananya


async def run_bot(connection: SmallWebRTCConnection, body: dict | None = None) -> None:
    try:
        async with aiohttp.ClientSession() as http:
            agents = await sessions.fetch(http)
    except (aiohttp.ClientError, TimeoutError):
        logger.warning("Sessions unavailable for recognition keyterms")
        agents = []

    transport = SmallWebRTCTransport(
        webrtc_connection=connection,
        params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
    )
    projects = sorted({sessions.project(s) for s in agents})
    stt = DeepgramSTTService(
        api_key=os.environ["DEEPGRAM_API_KEY"],
        settings=DeepgramSTTService.Settings(
            model="nova-3", language="multi", smart_format=True, keyterm=["Vesper", "Whisper", *projects][:40],
        ),
    )
    tts = ElevenLabsTTSService(
        api_key=os.environ["ELEVENLABS_API_KEY"],
        settings=ElevenLabsTTSService.Settings(voice=VOICE, model="eleven_flash_v2_5"),
    )
    context = LLMContext()
    user, assistant = LLMContextAggregatorPair(
        context, user_params=LLMUserAggregatorParams(vad_analyzer=SileroVADAnalyzer()),
    )
    pipeline = Pipeline([transport.input(), stt, user, tts, transport.output(), assistant])
    worker = PipelineWorker(pipeline, params=PipelineParams(enable_metrics=True), enable_rtvi=True,
                            idle_timeout_secs=600)
    runner = WorkerRunner(handle_sigint=False)

    @user.event_handler("on_user_turn_stopped")
    async def turn_stopped(aggregator, strategy, message):
        if message.content and message.content.strip():
            await worker.rtvi.send_server_message({"action": "turn", "text": message.content})
        # History is bounded and kept by the Mac, shared with Fn turns.
        context.set_messages([])

    @worker.rtvi.event_handler("on_client_message")
    async def on_client_message(rtvi, message):
        if message.type == "interrupt":
            await worker.rtvi.interrupt_bot()
        elif message.type == "speak" and isinstance(message.data, dict):
            text = message.data.get("text")
            if isinstance(text, str) and text.strip():
                await worker.queue_frames([TTSSpeakFrame(text, append_to_context=False)])

    if os.getenv("VESPER_VOICE_SELFTEST"):  # `Vesper --call-test`: speak once and send one action.
        @worker.rtvi.event_handler("on_client_ready")
        async def on_client_ready(rtvi):
            await worker.queue_frames([TTSSpeakFrame("ठीक है, मैं सुन रही हूँ।")])
            await worker.rtvi.send_server_message({"action": "show_pending"})

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(transport, client):
        logger.info("client left")
        await worker.queue_frames([EndFrame()])

    started = time.monotonic()
    await runner.add_workers(worker)
    try:
        await runner.run()
    finally:
        logger.info(f"conversation over after {time.monotonic() - started:.0f} s")
