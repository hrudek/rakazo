import { t } from "@lingui/core/macro";
import type { ThreadSnapshot } from "@rakazo/contracts";
import type { RealtimeCall } from "@rakazo/core";
import { createRealtimeHandoff } from "@rakazo/core";
import { reportClientError } from "../platform/monitoring";
import { rpc } from "../query/rpc.js";
import { errorText } from "../query/user-error";
import type { CallState } from "./call-session.js";
import { connectRealtimeCall, createCallAudio } from "./realtime-call.js";

/** What a realtime call needs from the call session that runs it. */
export interface RealtimeCallHost {
  botId: string;
  callId: string;
  state(): CallState | null;
  set(patch: Partial<CallState>): void;
  thread(): ThreadSnapshot | null;
  /** Re-reads the thread, which reports results back through `react`. */
  reload(): Promise<unknown> | undefined;
  /** Keeps the call open on the server until this request has landed. */
  trackSend(request: Promise<unknown>): () => void;
  runWorking(runId: string): boolean;
}

export interface RealtimeCallSession {
  setMuted(muted: boolean): void;
  /** The thread changed: say each finished handoff's result. */
  react(): void;
  stop(): void;
}

/**
 * Connects a realtime call. Called inside the tap that starts the call, so the audio element and
 * the microphone request keep the gesture iOS requires.
 */
export function startRealtimeCallSession(host: RealtimeCallHost): RealtimeCallSession {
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
    runWorking: host.runWorking,
    reload: host.reload,
    trackSend: host.trackSend,
    send: async (text, clientNonce) => {
      const receipt = await rpc.threads.send({ botId, clientNonce, text });
      return "runId" in receipt && receipt.runId ? receipt.runId : undefined;
    },
    answer: async (ask, clientNonce) => {
      await rpc.threads.answer({ botId, ...ask, clientNonce });
    },
    followUp: async (text, clientNonce) => {
      await rpc.threads.followUp({ botId, text, clientNonce });
    },
    reportError: (error) => reportClientError(error, "voice.turn", { call: "realtime" }),
    now: () => performance.now(),
  });

  void connectRealtimeCall({
    botId,
    language: navigator.language,
    audio: createCallAudio(),
    signal: controller.signal,
    handlers: {
      connected: () => {
        if (live()) host.set({ phase: "listening", connectedAt: Date.now() });
      },
      phase: (phase) => {
        if (live() && host.state()?.phase !== "ringing") host.set({ phase });
      },
      heard: (text) => {
        const state = host.state();
        if (live() && state) host.set({ exchanges: [...state.exchanges, { role: "user", text }] });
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
  }).then(
    (connected) => {
      if (!live()) {
        connected.close();
        return;
      }
      call = connected;
      if (host.state()?.muted) connected.setMuted(true);
    },
    (error: unknown) => {
      if (live()) host.set({ caption: errorText(error, t`Could not start the call`) });
    },
  );

  return {
    setMuted: (muted) => call?.setMuted(muted),
    react: handoff.react,
    stop: () => controller.abort(),
  };
}
