import type { MessageBlock } from "@rakazo/contracts";
import { isSecretAskBlock } from "../asks/ask-kind.js";
import { isApprovalAskBlock } from "../runs/action-approval.js";
import { isRunWaitingOnUser } from "../runs/run-state.js";
import { realtimeHandoffClientNonce } from "./call-nonce.js";
import type { CallThread } from "./call-session.js";
import { callRunStatus, callTurn } from "./call-session.js";
import {
  checkRealtimeBridgeRequest,
  parseRealtimeBridgeArguments,
  REALTIME_BRIDGE_TOOL,
} from "./realtime-bridge.js";
import { realtimeBridgeText } from "./realtime-bridge.prompt.js";
import type { RealtimeCall } from "./realtime-session.js";
import { speechFromBlocks } from "./speech-text.js";

/** A thread as a realtime call reads it: its runs, and who wrote each message. */
export type RealtimeHandoffThread = Omit<CallThread, "messages"> & {
  messages: readonly { id: string; role: string; runId?: string; blocks: MessageBlock[] }[];
};

/** What the handoff needs from the call that runs it, on the web or the phone. */
export interface RealtimeHandoffHost {
  callId: string;
  botName(): string;
  thread(): RealtimeHandoffThread | null;
  /** The connected call, or null before it connects. */
  call(): Pick<RealtimeCall, "answerTool" | "inform" | "bridgeStarted" | "bridgeFinished"> | null;
  /** False once the call ended: nothing more is said or shown. */
  live(): boolean;
  /** Requests still running, and a line for the screen when the caller has to act there. */
  show(patch: { tasks?: number; caption?: string }): void;
  /** What the screen says while an approval or code waits there. */
  approveOnScreenCaption(): string;
  runWorking(runId: string): boolean;
  /** Re-reads the thread, which reports results back through `react`. */
  reload(): Promise<unknown> | undefined;
  /** Keeps the call open on the server until this request has landed. */
  trackSend(request: Promise<unknown>): () => void;
  /** Starts a run; resolves with its id when the server says. */
  send(text: string, clientNonce: string): Promise<string | undefined>;
  answer(
    ask: { runId: string; messageId: string; answer: string },
    clientNonce: string,
  ): Promise<void>;
  followUp(text: string, clientNonce: string): Promise<void>;
  reportError(error: unknown): void;
  now(): number;
}

/**
 * Hands what the realtime model asked for to the bot, as a call message in its thread, so the bot
 * runs it with its own tools, connections and approvals. The model hears "started" at once and the
 * result once the run finishes. The server forces approval in every run a handoff reaches.
 */
export function createRealtimeHandoff(host: RealtimeHandoffHost) {
  /** Runs this call handed work to, with when each was handed over. */
  const runs = new Map<string, number>();
  /** Approval cards the call already told the caller about. */
  const approvals = new Set<string>();

  async function handOff(tool: { callId: string; name: string; arguments: string }) {
    const call = host.call();
    if (!call || !host.live()) return;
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
    const botName = host.botName();
    const turn = callTurn(host.thread(), request.task);
    if (turn.kind === "enter_code" || turn.kind === "approve_on_screen") {
      call.answerTool(tool.callId, realtimeBridgeText.busy(botName));
      call.bridgeStarted(turn.kind);
      if (turn.kind === "approve_on_screen") host.show({ caption: host.approveOnScreenCaption() });
      return;
    }
    const startedAt = host.now();
    let release: () => void = () => undefined;
    let answered = false;
    try {
      const clientNonce = realtimeHandoffClientNonce(host.callId);
      const sent =
        turn.kind === "answer"
          ? host
              .answer(
                { runId: turn.runId, messageId: turn.messageId, answer: request.task },
                clientNonce,
              )
              .then(() => turn.runId)
          : turn.kind === "follow_up"
            ? host.followUp(request.task, clientNonce).then(() => undefined)
            : host.send(request.task, clientNonce);
      release = host.trackSend(sent);
      const started = await sent;
      if (!host.live()) return;
      const runId = started ?? host.thread()?.run?.id;
      answered = true;
      if (!runId) {
        call.answerTool(tool.callId, realtimeBridgeText.delivered(botName));
        call.bridgeStarted("delivered");
        return;
      }
      call.answerTool(tool.callId, realtimeBridgeText.started);
      call.bridgeStarted("started");
      runs.set(runId, startedAt);
      host.show({ tasks: runs.size });
      await host.reload();
    } catch (error) {
      if (!host.live()) return;
      host.reportError(error);
      if (answered) {
        call.inform(realtimeBridgeText.failed(botName));
        call.bridgeFinished(host.now() - startedAt, "failed");
      } else {
        call.answerTool(tool.callId, realtimeBridgeText.unreachable(botName));
        call.bridgeStarted("send_failed");
      }
    } finally {
      release();
    }
  }

  /** The thread changed: say each finished handoff's result, or that it waits on screen. */
  function react() {
    const call = host.call();
    if (!call || !host.live() || !runs.size) return;
    const botName = host.botName();
    const messages = host.thread()?.messages ?? [];
    for (const [runId, startedAt] of runs) {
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
          call.inform(realtimeBridgeText.approval(botName, speechFromBlocks(reply.blocks)));
          call.bridgeFinished(host.now() - startedAt, "approval");
          host.show({ caption: host.approveOnScreenCaption() });
        }
        continue;
      }
      const card = reply?.blocks.some(
        (block) => isApprovalAskBlock(block) || isSecretAskBlock(block),
      );
      const waiting = card && isRunWaitingOnUser(callRunStatus(host.thread(), runId));
      if (!ask && (host.runWorking(runId) || waiting)) continue;
      runs.delete(runId);
      const text = reply && !card ? speechFromBlocks(reply.blocks) : "";
      call.inform(
        text ? realtimeBridgeText.result(botName, text) : realtimeBridgeText.failed(botName),
      );
      call.bridgeFinished(host.now() - startedAt, text ? "result" : "failed");
    }
    host.show({ tasks: runs.size });
  }

  return { handOff, react };
}
