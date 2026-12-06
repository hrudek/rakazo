import { t } from "@lingui/core/macro";
import type { RealtimeCall } from "@rakazo/core";
import {
  callRunStatus,
  createRealtimeHandoff,
  isRunWorking,
  recognitionLocaleTag,
} from "@rakazo/core";
import type { ApiRequestContext } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import { errorText } from "../api/user-error";
import { deviceLanguage, getActiveUiLocale } from "../i18n/i18n";
import { reportMobileError } from "../platform/monitoring";
import { ExpectedTurnFailure } from "../voice/voice-clip";
import type { CallDeps, CallState } from "./call-session";
import { connectMobileRealtimeCall } from "./realtime-call";

/** What a realtime call needs from the call session that runs it. */
export interface MobileRealtimeHost {
  botId: string;
  callId: string;
  requestContext(): Promise<ApiRequestContext>;
  state(): CallState | null;
  set(patch: Partial<CallState>): void;
  thread(): MobileSnapshot | null;
  deps(): Pick<CallDeps, "send" | "answer" | "followUp">;
  /** Keeps the call open on the server until this request has landed. */
  trackSend(request: Promise<unknown>): () => void;
}

export interface MobileRealtimeSession {
  setMuted(muted: boolean): void;
  /** The thread changed: say each finished handoff's result. */
  react(): void;
  stop(): void;
}

/**
 * Runs a call speech to speech on the voice connection's realtime model. The bot's own work goes
 * to its thread through the shared handoff, which the server holds to on-screen approval.
 */
export function startMobileRealtimeCall(host: MobileRealtimeHost): MobileRealtimeSession {
  const controller = new AbortController();
  let call: RealtimeCall | null = null;
  /** Where each reply the bot speaks sits in the transcript. */
  const botLines = new Map<string, number>();
  const live = () => !controller.signal.aborted && host.state() !== null;
  const { botId } = host;
  const handoff = createRealtimeHandoff({
    callId: host.callId,
    botName: () => host.state()?.botName ?? "",
    thread: host.thread,
    call: () => call,
    live,
    show: (patch) => host.set(patch),
    approveOnScreenCaption: () => t`Approve or deny it on screen.`,
    runWorking: (runId) => isRunWorking(callRunStatus(host.thread(), runId)),
    // The live feed delivers the thread; nothing to read again.
    reload: () => undefined,
    trackSend: host.trackSend,
    send: (text, clientNonce) => host.deps().send(botId, text, clientNonce),
    answer: (ask, clientNonce) => host.deps().answer(botId, ask, clientNonce),
    followUp: (text, clientNonce) => host.deps().followUp(botId, text, clientNonce),
    reportError: (error) => reportMobileError(error, "voice.turn", { call: "realtime" }),
    now: () => performance.now(),
  });

  void (async () => {
    const requestContext = await host.requestContext();
    const language = recognitionLocaleTag(getActiveUiLocale(), await deviceLanguage());
    controller.signal.throwIfAborted();
    return connectMobileRealtimeCall({
      botId,
      language,
      requestContext,
      signal: controller.signal,
      handlers: {
        connected: () => {
          if (live()) host.set({ phase: "listening", caption: "" });
        },
        phase: (phase) => {
          if (live()) host.set({ phase });
        },
        heard: (text) => {
          const state = host.state();
          if (live() && state) {
            host.set({ exchanges: [...state.exchanges, { role: "user", text }] });
          }
        },
        said: (itemId, text) => {
          const state = host.state();
          if (!live() || !state) return;
          const exchanges = [...state.exchanges];
          const line = botLines.get(itemId);
          if (line === undefined) {
            botLines.set(itemId, exchanges.length);
            exchanges.push({ role: "bot", text });
          } else exchanges[line] = { role: "bot", text };
          host.set({ exchanges, caption: text });
        },
        toolCall: (tool) => {
          if (live()) void handoff.handOff(tool);
        },
        failed: () => {
          if (live()) host.set({ caption: t`The call dropped.` });
        },
      },
    });
  })().then(
    (connected) => {
      if (!live()) {
        connected.close();
        return;
      }
      call = connected;
      if (host.state()?.muted) connected.setMuted(true);
    },
    (error: unknown) => {
      if (!live()) return;
      if (!(error instanceof ExpectedTurnFailure)) {
        reportMobileError(error, "voice.turn", { call: "realtime" });
      }
      host.set({ caption: errorText(error, t`Could not start the call`) });
    },
  );

  return {
    setMuted: (muted) => call?.setMuted(muted),
    react: handoff.react,
    stop: () => controller.abort(),
  };
}
