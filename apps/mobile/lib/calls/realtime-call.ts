import { t } from "@lingui/core/macro";
import type {
  RealtimeCall,
  RealtimeCallHandlers,
  RealtimeMetric,
  RealtimeSessionGrant,
} from "@rakazo/core";
import { createRealtimeSession, exchangeRealtimeSdp, readJsonObjectWithin } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";
import { fetchServer } from "../api/server-headers";
import { errorText, voiceAccountErrorText } from "../api/user-error";
import { ensureVoiceConsent, setCallAudio } from "../voice/voice";
import { ExpectedTurnFailure, microphonePermission } from "../voice/voice-clip";

/** A minted session's reply stays tiny; anything larger is not one. */
const MAX_SESSION_RESPONSE_BYTES = 16 * 1024;

function apiRequest(context: ApiRequestContext, path: string, body: object, signal?: AbortSignal) {
  return fetchServer(
    `${context.apiBase}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: "rakazo://", ...context.headers },
      body: JSON.stringify(body),
      signal,
    },
    context.apiBase,
  );
}

async function openSession(
  context: ApiRequestContext,
  botId: string,
  language: string,
  signal: AbortSignal,
): Promise<RealtimeSessionGrant> {
  const res = await apiRequest(context, "/api/voice/realtime/session", { botId, language }, signal);
  const body = await readJsonObjectWithin<Partial<RealtimeSessionGrant> & { error?: string }>(res, {
    maxBytes: MAX_SESSION_RESPONSE_BYTES,
    tooLargeMessage: t`Could not start the call`,
    signal,
  });
  if (!res.ok || !body.clientSecret || !body.callsUrl) {
    throw new ExpectedTurnFailure(
      voiceAccountErrorText(body) ?? errorText(body.error ?? "", t`Could not start the call`),
    );
  }
  return { clientSecret: body.clientSecret, callsUrl: body.callsUrl, model: body.model ?? "" };
}

/**
 * A speech-to-speech call straight from the phone to the provider over WebRTC. The server only
 * mints the short-lived secret; audio and events never pass through it. The bot's work goes
 * through the same handoff as on the web.
 */
export async function connectMobileRealtimeCall(options: {
  botId: string;
  language: string;
  requestContext: ApiRequestContext;
  signal: AbortSignal;
  handlers: RealtimeCallHandlers;
}): Promise<RealtimeCall> {
  const { signal, handlers, requestContext } = options;
  const { mediaDevices, RTCPeerConnection } = await import("react-native-webrtc");
  const { requireOptionalNativeModule } = await import("expo-modules-core");
  const voiceChat = requireOptionalNativeModule<{ startRealtimeCallAudio(): Promise<void> }>(
    "RakazoVoiceChat",
  );
  const permission = await microphonePermission(signal);
  signal.throwIfAborted();
  if (!permission.granted) throw new ExpectedTurnFailure(t`Allow microphone access to call a bot.`);
  await ensureVoiceConsent(requestContext);
  signal.throwIfAborted();

  const metric = (line: RealtimeMetric) => {
    // Posted after the call's own requests; a hang-up need not wait for it.
    void bestEffort(
      "report a realtime call metric",
      apiRequest(requestContext, "/api/voice/realtime/metrics", line),
    );
  };
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("oai-events");
  const remoteAudio = () =>
    pc
      .getReceivers()
      .map((receiver) => receiver.track)
      .filter((track) => track?.kind === "audio");
  const session = createRealtimeSession({
    send: (event) => {
      if (channel.readyState === "open") channel.send(JSON.stringify(event));
    },
    setPlaybackMuted: (muted) => {
      for (const track of remoteAudio()) if (track) track.enabled = !muted;
    },
    handlers,
    metric,
    now: () => performance.now(),
  });
  const sessionRequest = openSession(requestContext, options.botId, options.language, signal).then(
    (grant) => {
      session.minted(grant.model);
      return { grant } as const;
    },
    (error: unknown) => ({ error }) as const,
  );
  type LocalStream = Awaited<ReturnType<typeof mediaDevices.getUserMedia>>;
  let mic: LocalStream | null = null;
  let audioStarted: Promise<void> | undefined;
  const close = () => {
    // Every close stops the microphone: one granted after a hang-up arrives after the first close.
    const stream = mic;
    mic = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream?.release();
    if (!session.close()) return;
    channel.close();
    pc.close();
    if (signal.aborted && audioStarted) {
      // The call's own hang-up may have reset the audio before the voice-chat mode landed.
      void bestEffort(
        "release realtime call audio",
        audioStarted.then(() => setCallAudio(false)),
      );
    }
  };
  signal.addEventListener("abort", close, { once: true });

  channel.addEventListener("message", (event) => session.message(event.data));
  channel.addEventListener("open", () => session.opened());
  pc.addEventListener("track", () => {
    // WebRTC set up the audio session as it started; keep it on the speaker with voice processing.
    void bestEffort("route realtime call audio", voiceChat?.startRealtimeCallAudio());
  });
  pc.addEventListener("connectionstatechange", () => {
    if (!session.closed && (pc.connectionState === "failed" || pc.connectionState === "closed")) {
      handlers.failed();
    }
  });

  try {
    audioStarted = voiceChat?.startRealtimeCallAudio();
    await audioStarted;
    signal.throwIfAborted();
    const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
    mic = stream;
    signal.throwIfAborted();
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    const offer = await pc.createOffer({});
    await pc.setLocalDescription(offer);
    const minted = await sessionRequest;
    if ("error" in minted) throw minted.error;
    const answer = await exchangeRealtimeSdp(minted.grant, offer.sdp ?? "", signal);
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (error) {
    close();
    throw error;
  }
  const microphone = mic;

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
