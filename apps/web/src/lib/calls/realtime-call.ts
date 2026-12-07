import { readVoiceError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { selectedSpaceId, withSpaceHeaders } from "../query/rpc.js";
import { voiceAccountErrorText } from "../query/user-error.js";
import { createRealtimeTurns } from "./realtime-turns.js";

/** What the call session hears from a realtime call. */
export interface RealtimeCallHandlers {
  connected(): void;
  phase(phase: "listening" | "thinking" | "speaking"): void;
  /** What the caller said, once transcribed. */
  heard(text: string): void;
  /** The bot's spoken words so far for one reply. */
  said(itemId: string, text: string): void;
  /** The call model called a function; answer it with `RealtimeCall.answerTool`. */
  toolCall(call: { callId: string; name: string; arguments: string }): void;
  failed(): void;
}

export interface RealtimeCall {
  setMuted(muted: boolean): void;
  /** Answers a function call and lets the model speak about it right away. */
  answerTool(callId: string, output: string): void;
  /** Tells the model something new once nobody is talking, then lets it speak. */
  inform(text: string): void;
  /** A handoff the call model asked for: `started`, or the short code of why it did not. */
  bridgeStarted(code: string): void;
  /** A handoff came back after `ms`: `result` or `failed` end it, `approval` waits on screen. */
  bridgeFinished(ms: number, code: string): void;
  close(): void;
}

interface Session {
  clientSecret: string;
  callsUrl: string;
  model: string;
}

/** Posts one latency measurement; never the transcript, audio or any secret. */
function reportRealtimeMetric(metric: Record<string, string | number>, final = false) {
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
  return (await res.json()) as Session;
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
  const t0 = performance.now();
  // Minted while the microphone opens; settled now so a refused microphone leaves no rejection.
  const sessionRequest = openSession(options.botId, options.language, signal).then(
    (session) => {
      reportRealtimeMetric({
        kind: "connect",
        mintMs: performance.now() - t0,
        model: session.model,
      });
      return { session } as const;
    },
    (error: unknown) => ({ error }) as const,
  );
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  // Hung up while the microphone prompt was open: release it before anything else starts.
  if (signal.aborted) {
    for (const track of mic.getTracks()) track.stop();
    signal.throwIfAborted();
  }
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("oai-events");
  let closed = false;
  const said = new Map<string, string>();
  const stats = {
    turns: [] as number[],
    bargeIns: [] as number[],
    bridgesStarted: 0,
    bridges: 0,
    model: "",
  };

  const send = (event: object) => {
    if (channel.readyState === "open") channel.send(JSON.stringify(event));
  };
  const close = () => {
    if (closed) return;
    closed = true;
    turns.stop();
    const median = (values: number[]) =>
      values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : undefined;
    const turnMs = median(stats.turns);
    const bargeInMs = median(stats.bargeIns);
    reportRealtimeMetric(
      {
        kind: "call_end",
        durationSeconds: (performance.now() - t0) / 1000,
        turns: stats.turns.length,
        bargeIns: stats.bargeIns.length,
        bridgesStarted: stats.bridgesStarted,
        bridges: stats.bridges,
        ...(turnMs === undefined ? {} : { turnMs }),
        ...(bargeInMs === undefined ? {} : { bargeInMs }),
        ...(stats.model ? { model: stats.model } : {}),
      },
      true,
    );
    channel.close();
    pc.close();
    for (const track of mic.getTracks()) track.stop();
    audio.srcObject = null;
  };
  signal.addEventListener("abort", close, { once: true });

  const turns = createRealtimeTurns({
    send,
    setPlaybackMuted: (muted) => {
      audio.muted = muted;
    },
    phase: handlers.phase,
    turn: (turnMs) => {
      stats.turns.push(turnMs);
      reportRealtimeMetric({ kind: "turn", turnMs });
    },
    bargeIn: (bargeInMs) => {
      stats.bargeIns.push(bargeInMs);
      reportRealtimeMetric({ kind: "barge_in", bargeInMs });
    },
    now: () => performance.now(),
  });

  const onEvent = (event: Record<string, unknown> & { type: string }) => {
    if (turns.event(event.type)) return;
    switch (event.type) {
      case "conversation.item.input_audio_transcription.completed": {
        const text = typeof event.transcript === "string" ? event.transcript.trim() : "";
        if (text) handlers.heard(text);
        break;
      }
      case "response.output_audio_transcript.delta": {
        const itemId = String(event.item_id ?? "");
        const text = (said.get(itemId) ?? "") + String(event.delta ?? "");
        said.set(itemId, text);
        handlers.said(itemId, text);
        break;
      }
      case "response.function_call_arguments.done":
        handlers.toolCall({
          callId: String(event.call_id ?? ""),
          name: String(event.name ?? ""),
          arguments: String(event.arguments ?? ""),
        });
        break;
      case "error": {
        const error = event.error as { code?: string; message?: string } | undefined;
        // Cancelling a reply the server already stopped is expected after a barge-in.
        if (error?.code === "response_cancel_not_active") break;
        reportRealtimeMetric({ kind: "error", ...(error?.code ? { code: error.code } : {}) });
        break;
      }
    }
  };

  channel.addEventListener("message", (message) => {
    if (closed) return;
    let event: unknown;
    try {
      event = JSON.parse(String(message.data));
    } catch {
      return;
    }
    if (event && typeof event === "object" && "type" in event && typeof event.type === "string") {
      onEvent(event as Record<string, unknown> & { type: string });
    }
  });
  channel.addEventListener("open", () => {
    if (closed) return;
    reportRealtimeMetric({ kind: "connect", connectMs: performance.now() - t0 });
    handlers.connected();
    // The session tells the model to greet; this lets it speak first.
    send({ type: "response.create" });
  });
  pc.addEventListener("track", (event) => {
    audio.srcObject = event.streams[0] ?? null;
    void bestEffort("play call audio", audio.play());
  });
  pc.addEventListener("connectionstatechange", () => {
    if (!closed && (pc.connectionState === "failed" || pc.connectionState === "closed")) {
      handlers.failed();
    }
  });
  for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const minted = await sessionRequest;
    if ("error" in minted) throw minted.error;
    const { session } = minted;
    stats.model = session.model;
    const res = await fetch(session.callsUrl, {
      method: "POST",
      body: offer.sdp,
      headers: {
        authorization: `Bearer ${session.clientSecret}`,
        "content-type": "application/sdp",
      },
      signal,
    });
    if (!res.ok) throw new Error("");
    await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
  } catch (error) {
    close();
    throw error;
  }

  return {
    setMuted(muted) {
      for (const track of mic.getAudioTracks()) track.enabled = !muted;
    },
    answerTool(callId, output) {
      send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output },
      });
      turns.toolAnswered();
    },
    inform: (text) => {
      if (!closed) turns.inform(text);
    },
    bridgeStarted(code) {
      if (code === "started") stats.bridgesStarted += 1;
      reportRealtimeMetric({ kind: "bridge_start", code });
    },
    bridgeFinished(ms, code) {
      if (code !== "approval") stats.bridges += 1;
      reportRealtimeMetric({ kind: "bridge", bridgeMs: ms, code });
    },
    close,
  };
}
