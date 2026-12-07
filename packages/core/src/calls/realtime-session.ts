import { createRealtimeTurns } from "./realtime-turns.js";

/** A latency measurement a realtime call reports: numbers and short codes only. */
export type RealtimeMetric = Record<string, string | number> & { kind: string };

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

/** A connected realtime call, whatever carries its audio. */
export interface RealtimeCall {
  setMuted(muted: boolean): void;
  /** Answers a function call and lets the model speak about it right away. */
  answerTool(callId: string, output: string): void;
  /** Tells the model something new once nobody is talking, then lets it speak. */
  inform(text: string): void;
  /** A handoff the call model asked for: `started`, `delivered`, or the short code of why it did not start. */
  bridgeStarted(code: string): void;
  /** A handoff came back after `ms`: `result` or `failed` end it, `approval` waits on screen. */
  bridgeFinished(ms: number, code: string): void;
  close(): void;
}

/** The short-lived session the server mints for one realtime call. */
export interface RealtimeSessionGrant {
  clientSecret: string;
  callsUrl: string;
  model: string;
}

/** Posts the call's SDP offer to the provider and returns its answer. */
export async function exchangeRealtimeSdp(
  grant: RealtimeSessionGrant,
  offerSdp: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const res = await fetcher(grant.callsUrl, {
    method: "POST",
    body: offerSdp,
    headers: { authorization: `Bearer ${grant.clientSecret}`, "content-type": "application/sdp" },
    signal,
  });
  if (!res.ok) throw new Error("");
  return res.text();
}

/**
 * The provider's side of a realtime call, apart from its transport: reads the data channel's
 * events, keeps the turns, and measures latency. The browser and the phone carry the audio.
 */
export function createRealtimeSession(io: {
  /** Sends one client event over the data channel, if it is open. */
  send(event: object): void;
  setPlaybackMuted(muted: boolean): void;
  handlers: RealtimeCallHandlers;
  /** `final` is the hang-up's last report, which has to leave even as the call closes. */
  metric(metric: RealtimeMetric, final?: boolean): void;
  now(): number;
}) {
  const startedAt = io.now();
  const said = new Map<string, string>();
  const stats = {
    turns: [] as number[],
    bargeIns: [] as number[],
    bridgesStarted: 0,
    bridges: 0,
    model: "",
  };
  let closed = false;

  const turns = createRealtimeTurns({
    send: io.send,
    setPlaybackMuted: io.setPlaybackMuted,
    phase: io.handlers.phase,
    turn: (turnMs) => {
      stats.turns.push(turnMs);
      io.metric({ kind: "turn", turnMs });
    },
    bargeIn: (bargeInMs) => {
      stats.bargeIns.push(bargeInMs);
      io.metric({ kind: "barge_in", bargeInMs });
    },
    now: io.now,
  });

  const onEvent = (event: Record<string, unknown> & { type: string }) => {
    if (turns.event(event.type)) return;
    switch (event.type) {
      case "conversation.item.input_audio_transcription.completed": {
        const text = typeof event.transcript === "string" ? event.transcript.trim() : "";
        if (text) io.handlers.heard(text);
        break;
      }
      case "response.output_audio_transcript.delta": {
        const itemId = String(event.item_id ?? "");
        const text = (said.get(itemId) ?? "") + String(event.delta ?? "");
        said.set(itemId, text);
        io.handlers.said(itemId, text);
        break;
      }
      case "response.function_call_arguments.done":
        io.handlers.toolCall({
          callId: String(event.call_id ?? ""),
          name: String(event.name ?? ""),
          arguments: String(event.arguments ?? ""),
        });
        break;
      case "error": {
        const error = event.error as { code?: string } | undefined;
        // Cancelling a reply the server already stopped is expected after a barge-in.
        if (error?.code === "response_cancel_not_active") break;
        io.metric({ kind: "error", ...(error?.code ? { code: error.code } : {}) });
        break;
      }
    }
  };

  return {
    /** The session was minted: the model it runs on, and how long minting took. */
    minted(model: string) {
      stats.model = model;
      io.metric({ kind: "connect", mintMs: io.now() - startedAt, model });
    },
    /** The data channel opened: the call is live and the model greets first. */
    opened() {
      if (closed) return;
      io.metric({ kind: "connect", connectMs: io.now() - startedAt });
      io.handlers.connected();
      io.send({ type: "response.create" });
    },
    /** One data channel message, as the provider sent it. */
    message(data: unknown) {
      if (closed) return;
      let event: unknown;
      try {
        event = JSON.parse(String(data));
      } catch {
        return;
      }
      if (event && typeof event === "object" && "type" in event && typeof event.type === "string") {
        onEvent(event as Record<string, unknown> & { type: string });
      }
    },
    answerTool(callId: string, output: string) {
      io.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output },
      });
      turns.toolAnswered();
    },
    inform(text: string) {
      if (!closed) turns.inform(text);
    },
    bridgeStarted(code: string) {
      if (code === "started") stats.bridgesStarted += 1;
      io.metric({ kind: "bridge_start", code });
    },
    bridgeFinished(ms: number, code: string) {
      if (code !== "approval") stats.bridges += 1;
      io.metric({ kind: "bridge", bridgeMs: ms, code });
    },
    get closed() {
      return closed;
    },
    /** Ends the call's bookkeeping and reports its summary once; false if it was already done. */
    close(): boolean {
      if (closed) return false;
      closed = true;
      turns.stop();
      const median = (values: number[]) =>
        values.length
          ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
          : undefined;
      const turnMs = median(stats.turns);
      const bargeInMs = median(stats.bargeIns);
      io.metric(
        {
          kind: "call_end",
          durationSeconds: (io.now() - startedAt) / 1000,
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
      return true;
    },
  };
}
