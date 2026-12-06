import type {
  RealtimeCall,
  RealtimeCallHandlers,
  RealtimeMetric,
  RealtimeSessionGrant,
} from "@rakazo/core";
import { createRealtimeSession, exchangeRealtimeSdp, readVoiceError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { selectedSpaceId, withSpaceHeaders } from "../query/rpc.js";
import { voiceAccountErrorText } from "../query/user-error.js";

/** Posts one latency measurement; never the transcript, audio or any secret. */
function reportRealtimeMetric(metric: RealtimeMetric, final = false) {
  const body = JSON.stringify(metric);
  const url = "/api/voice/realtime/metrics";
  // A hang-up may unload the page: the beacon still goes out.
  if (final && navigator.sendBeacon?.(url, new Blob([body], { type: "application/json" }))) return;
  void bestEffort(
    "report a realtime call metric",
    fetch(url, {
      method: "POST",
      headers: withSpaceHeaders({ "content-type": "application/json" }, selectedSpaceId()),
      credentials: "include",
      body,
      keepalive: true,
    }),
  );
}

async function openSession(botId: string, language: string, signal: AbortSignal) {
  const res = await fetch("/api/voice/realtime/session", {
    method: "POST",
    headers: withSpaceHeaders({ "content-type": "application/json" }, selectedSpaceId()),
    credentials: "include",
    body: JSON.stringify({ botId, language }),
    signal,
  });
  if (!res.ok) {
    const body = await readVoiceError(res, signal);
    throw new Error(voiceAccountErrorText(body) ?? body.error ?? "");
  }
  return (await res.json()) as RealtimeSessionGrant;
}

/**
 * Plays the call's audio. Created inside the tap that starts the call, so iOS lets it play, and
 * inline so Safari keeps the call in the page.
 */
export function createCallAudio(): HTMLAudioElement {
  const audio = new Audio();
  audio.autoplay = true;
  audio.setAttribute("playsinline", "");
  void bestEffort("start call audio", audio.play());
  return audio;
}

/**
 * A speech-to-speech call straight from the browser to the provider over WebRTC. The server only
 * mints the short-lived secret; audio and events never pass through it.
 */
export async function connectRealtimeCall(options: {
  botId: string;
  language: string;
  audio: HTMLAudioElement;
  signal: AbortSignal;
  handlers: RealtimeCallHandlers;
}): Promise<RealtimeCall> {
  const { audio, signal, handlers } = options;
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("oai-events");
  const session = createRealtimeSession({
    send: (event) => {
      if (channel.readyState === "open") channel.send(JSON.stringify(event));
    },
    setPlaybackMuted: (muted) => {
      audio.muted = muted;
    },
    handlers,
    metric: reportRealtimeMetric,
    now: () => performance.now(),
  });
  // Minted while the microphone opens; settled now so a refused microphone leaves no rejection.
  const sessionRequest = openSession(options.botId, options.language, signal).then(
    (grant) => {
      session.minted(grant.model);
      return { grant } as const;
    },
    (error: unknown) => ({ error }) as const,
  );
  let mic: MediaStream | null = null;
  const close = () => {
    // Every close stops the microphone: one granted after a hang-up arrives after the first close.
    for (const track of mic?.getTracks() ?? []) track.stop();
    if (!session.close()) return;
    channel.close();
    pc.close();
    audio.srcObject = null;
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    signal.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  }
  const microphone = mic;

  channel.addEventListener("message", (message) => session.message(message.data));
  channel.addEventListener("open", () => session.opened());
  pc.addEventListener("track", (event) => {
    audio.srcObject = event.streams[0] ?? null;
    void bestEffort("play call audio", audio.play());
  });
  pc.addEventListener("connectionstatechange", () => {
    if (!session.closed && (pc.connectionState === "failed" || pc.connectionState === "closed")) {
      handlers.failed();
    }
  });
  for (const track of microphone.getAudioTracks()) pc.addTrack(track, microphone);

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const minted = await sessionRequest;
    if ("error" in minted) throw minted.error;
    const answer = await exchangeRealtimeSdp(minted.grant, offer.sdp ?? "", signal);
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (error) {
    close();
    throw error;
  }

  return {
    setMuted(muted) {
      for (const track of microphone.getAudioTracks()) track.enabled = !muted;
    },
    answerTool: session.answerTool,
    inform: session.inform,
    bridgeStarted: session.bridgeStarted,
    bridgeFinished: session.bridgeFinished,
    close,
  };
}
