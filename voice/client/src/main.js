// The call between the Vesper Mac app and its voice server.
//
// It runs in a hidden web view inside the app so WebKit's echo cancellation keeps
// Vesper's own voice out of the mic: the user can talk over it and it stops.
// Nothing is drawn here; every event goes to the app, which owns the screen.
import { PipecatClient, RTVIEvent } from '@pipecat-ai/client-js';
import { SmallWebRTCTransport } from '@pipecat-ai/small-webrtc-transport';

let client = null;
let speaker = null;

function post(message) {
  try {
    window.webkit?.messageHandlers?.vesper?.postMessage(message);
  } catch (error) {
    console.error(error);
  }
}

function play(track) {
  if (!speaker) {
    speaker = document.createElement('audio');
    speaker.autoplay = true;
    document.body.appendChild(speaker);
  }
  speaker.muted = muted;
  speaker.srcObject = new MediaStream([track]);
  post({ type: 'track' });
  speaker.play().catch((error) => post({ type: 'error', message: `audio: ${error.message}` }));
}

let muted = false;

async function start({ mic = true, silent = false } = {}) {
  muted = silent;
  if (client) return;
  const call = new PipecatClient({
    transport: new SmallWebRTCTransport({ waitForICEGathering: true }),
    enableMic: mic,
    enableCam: false,
    callbacks: {
      onConnected: () => post({ type: 'connected' }),
      onDisconnected: () => {
        if (client === call) client = null;
        post({ type: 'disconnected' });
      },
      onBotReady: () => post({ type: 'ready' }),
      onUserStartedSpeaking: () => post({ type: 'user', speaking: true }),
      onUserStoppedSpeaking: () => post({ type: 'user', speaking: false }),
      onBotStartedSpeaking: () => post({ type: 'bot', speaking: true }),
      onBotStoppedSpeaking: () => post({ type: 'bot', speaking: false }),
      onUserTranscript: (data) => post({ type: 'heard', text: data.text, final: !!data.final }),
      onServerMessage: (data) => post({ type: 'action', data }),
      onError: (message) => post({ type: 'error', message: JSON.stringify(message?.data ?? message) }),
    },
  });
  call.on(RTVIEvent.TrackStarted, (track, participant) => {
    if (!participant?.local && track.kind === 'audio') play(track);
  });
  client = call;
  try {
    await call.connect({ webrtcRequestParams: { endpoint: '/api/offer' } });
  } catch (error) {
    if (client === call) client = null;
    post({ type: 'error', message: `connect: ${error?.message ?? error}` });
  }
}

async function stop() {
  const call = client;
  client = null;
  try {
    await call?.disconnect();
  } catch (error) {
    console.error(error);
  }
}

function mic(on) {
  client?.enableMic(!!on);
}

function say(type, data) {
  try {
    client?.sendClientMessage(type, data);
  } catch (error) {
    post({ type: 'error', message: `send: ${error?.message ?? error}` });
  }
}

window.vesperCall = { start, stop, mic, say };
post({ type: 'loaded' });
