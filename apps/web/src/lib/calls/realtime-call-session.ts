import { t } from "@lingui/core/macro";
import type { ThreadSnapshot } from "@rakazo/contracts";
import {
  callTurn,
  checkRealtimeBridgeRequest,
  isApprovalAskBlock,
  isSecretAskBlock,
  parseRealtimeBridgeArguments,
  REALTIME_BRIDGE_TOOL,
  realtimeBridgeText,
  realtimeHandoffClientNonce,
  speechFromBlocks,
} from "@rakazo/core";
import { reportClientError } from "../platform/monitoring";
import { rpc } from "../query/rpc.js";
import { errorText } from "../query/user-error";
import type { CallState } from "./call-session.js";
import type { RealtimeCall } from "./realtime-call.js";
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
  /** Runs this call handed work to, with when each was handed over. */
  const bridgeRuns = new Map<string, number>();
  /** Approval cards the call already told the caller about. */
  const approvals = new Set<string>();
  /** Where each reply the bot speaks sits in the transcript. */
  const botLines = new Map<string, number>();
  const live = () => !controller.signal.aborted && host.state() !== null;

  /**
   * Hands what the realtime model asked for to the bot, as a call message in its thread, so the
   * bot runs it with its own tools, connections and approvals. The model hears "started" at once
   * and the result once the run finishes.
   */
  async function handOff(tool: { callId: string; name: string; arguments: string }) {
    const state = host.state();
    if (!state || !call) return;
    if (tool.name !== REALTIME_BRIDGE_TOOL) {
      call.answerTool(tool.callId, realtimeBridgeText.refused("invalid"));
      call.bridgeStarted("invalid");
      return;
    }
    const request = checkRealtimeBridgeRequest(parseRealtimeBridgeArguments(tool.arguments));
    if (!request.ok) {
      call.answerTool(tool.callId, realtimeBridgeText.refused(request.reason));
      call.bridgeStarted(request.reason);
      return;
    }
    const turn = callTurn(host.thread(), request.task);
    if (turn.kind === "enter_code" || turn.kind === "approve_on_screen") {
      call.answerTool(tool.callId, realtimeBridgeText.busy(state.botName));
      call.bridgeStarted(turn.kind);
      if (turn.kind === "approve_on_screen")
        host.set({ caption: t`Approve or deny it on screen.` });
      return;
    }
    const { botId } = host;
    const startedAt = performance.now();
    let release: () => void = () => undefined;
    let answered = false;
    try {
      const clientNonce = realtimeHandoffClientNonce(host.callId);
      const sendRequest =
        turn.kind === "answer"
          ? rpc.threads.answer({
              botId,
              runId: turn.runId,
              messageId: turn.messageId,
              answer: request.task,
              clientNonce,
            })
          : turn.kind === "follow_up"
            ? rpc.threads.followUp({ botId, text: request.task, clientNonce })
            : rpc.threads.send({ botId, clientNonce, text: request.task });
      release = host.trackSend(sendRequest);
      const receipt = await sendRequest;
      if (!live()) return;
      const runId =
        "runId" in receipt && receipt.runId
          ? receipt.runId
          : turn.kind === "answer"
            ? turn.runId
            : host.thread()?.run?.id;
      answered = true;
      if (!runId) {
        call.answerTool(tool.callId, realtimeBridgeText.delivered(state.botName));
        call.bridgeStarted("delivered");
        return;
      }
      call.answerTool(tool.callId, realtimeBridgeText.started);
      call.bridgeStarted("started");
      bridgeRuns.set(runId, startedAt);
      host.set({ tasks: bridgeRuns.size });
      await host.reload();
    } catch (error) {
      if (!live()) return;
      reportClientError(error, "voice.turn", { call: "realtime" });
      if (answered) {
        call.inform(realtimeBridgeText.failed(state.botName));
        call.bridgeFinished(performance.now() - startedAt, "failed");
      } else {
        call.answerTool(tool.callId, realtimeBridgeText.unreachable(state.botName));
        call.bridgeStarted("send_failed");
      }
    } finally {
      release();
    }
  }

  function react() {
    const state = host.state();
    if (!state || !call || !bridgeRuns.size) return;
    const messages = host.thread()?.messages ?? [];
    for (const [runId, startedAt] of bridgeRuns) {
      const reply = messages.findLast(
        (message) =>
          message.role === "bot" && message.runId === runId && !message.id.startsWith("progress:"),
      );
      const ask = reply?.blocks.find(
        (block) => block.kind === "ask" && block.status !== "answered",
      );
      if (reply && ask && (isApprovalAskBlock(ask) || isSecretAskBlock(ask))) {
        if (!approvals.has(reply.id)) {
          approvals.add(reply.id);
          call.inform(realtimeBridgeText.approval(state.botName, speechFromBlocks(reply.blocks)));
          call.bridgeFinished(performance.now() - startedAt, "approval");
          host.set({ caption: t`Approve or deny it on screen.` });
        }
        continue;
      }
      if (!ask && host.runWorking(runId)) continue;
      bridgeRuns.delete(runId);
      const text = reply ? speechFromBlocks(reply.blocks) : "";
      call.inform(
        text
          ? realtimeBridgeText.result(state.botName, text)
          : realtimeBridgeText.failed(state.botName),
      );
      call.bridgeFinished(performance.now() - startedAt, text ? "result" : "failed");
    }
    host.set({ tasks: bridgeRuns.size });
  }

  void connectRealtimeCall({
    botId: host.botId,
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
        if (live()) void handOff(tool);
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
    react,
    stop: () => controller.abort(),
  };
}
