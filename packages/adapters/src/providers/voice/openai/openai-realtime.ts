import { deadlineSignal } from "@rakazo/core";
import { readVoiceJson, voiceRequestError } from "../../../voice/voice-http.js";
import type {
  RealtimeCallSession,
  RealtimeClientSecret,
  RealtimeVoiceSupport,
} from "../../../voice/voice-provider-descriptor.js";

const API = "https://api.openai.com/v1";
const MINT_TIMEOUT_MS = 10_000;
/** Long enough to answer a ringing call; the secret only opens the connection. */
const SECRET_TTL_SECONDS = 120;
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

/** Voices the realtime models speak; the first two are the provider's recommendation. */
const REALTIME_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;

/**
 * Server VAD ends a turn after a fixed short silence, which answers fastest. Semantic VAD at high
 * eagerness still waits up to two seconds when a sentence sounds unfinished, so it trades latency
 * for fewer cut-offs. Interrupting stays on: speaking over the bot cancels its reply at once.
 */
const REALTIME_TURN_DETECTION = {
  type: "server_vad",
  threshold: 0.55,
  prefix_padding_ms: 300,
  silence_duration_ms: 400,
  create_response: true,
  interrupt_response: true,
} as const;

/** The session the call opens with. The browser negotiates the audio format over WebRTC. */
function openAiRealtimeSessionConfig(session: RealtimeCallSession) {
  const language = session.language?.split("-")[0]?.toLowerCase();
  return {
    type: "realtime",
    model: session.model,
    instructions: session.instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        noise_reduction: { type: "near_field" },
        transcription: {
          model: TRANSCRIPTION_MODEL,
          ...(language && /^[a-z]{2}$/.test(language) ? { language } : {}),
        },
        turn_detection: REALTIME_TURN_DETECTION,
      },
      output: { voice: realtimeVoice(session.voice) },
    },
    tools: session.tools,
    tool_choice: "auto",
    // Reasoning realtime models think before the first word; the least effort answers soonest.
    ...(session.model.startsWith("gpt-realtime-2") ? { reasoning: { effort: "minimal" } } : {}),
  };
}

/** The saved voice when the realtime models have it, otherwise the recommended one. */
function realtimeVoice(voiceId: string | undefined): string {
  return REALTIME_VOICES.find((voice) => voice === voiceId) ?? REALTIME_VOICES[0];
}

async function mintClientSecret(
  apiKey: string,
  session: RealtimeCallSession,
  signal?: AbortSignal,
): Promise<RealtimeClientSecret> {
  const res = await fetch(`${API}/realtime/client_secrets`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      expires_after: { anchor: "created_at", seconds: SECRET_TTL_SECONDS },
      session: openAiRealtimeSessionConfig(session),
    }),
    signal: deadlineSignal(MINT_TIMEOUT_MS, signal),
  });
  const body = await readVoiceJson(res);
  if (!res.ok) throw voiceRequestError(res.status, "OpenAI", "starting the call", body);
  const result = body as { value?: unknown; expires_at?: unknown } | null;
  // Only an ephemeral secret goes to the browser; anything else means the reply is not one.
  if (typeof result?.value !== "string" || !result.value.startsWith("ek_")) {
    throw new Error("OpenAI returned no client secret.");
  }
  return {
    clientSecret: result.value,
    expiresAt: typeof result.expires_at === "number" ? result.expires_at : undefined,
  };
}

export const openAiRealtime: RealtimeVoiceSupport = {
  defaultModel: "gpt-realtime",
  callsUrl: `${API}/realtime/calls`,
  mintClientSecret,
};
