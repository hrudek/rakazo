import { describe, expect, it, vi } from "vitest";
import { createRealtimeSession, exchangeRealtimeSdp } from "./realtime-session.js";

function session() {
  let clock = 0;
  const sent: string[] = [];
  const metrics: { metric: Record<string, unknown>; final?: boolean }[] = [];
  const handlers = {
    connected: vi.fn(),
    phase: vi.fn(),
    heard: vi.fn(),
    said: vi.fn(),
    toolCall: vi.fn(),
    failed: vi.fn(),
  };
  const call = createRealtimeSession({
    send: (event) => sent.push((event as { type: string }).type),
    setPlaybackMuted: vi.fn(),
    handlers,
    metric: (metric, final) => metrics.push({ metric, final }),
    now: () => clock,
  });
  return {
    call,
    handlers,
    sent,
    metrics,
    at: (ms: number) => {
      clock = ms;
    },
    event: (event: object) => call.message(JSON.stringify(event)),
  };
}

describe("realtime call session", () => {
  it("lets the model greet first once the channel opens, and times minting and connecting", () => {
    const { call, handlers, sent, metrics, at } = session();
    at(120);
    call.minted("gpt-realtime");
    at(480);
    call.opened();
    expect(handlers.connected).toHaveBeenCalled();
    expect(sent).toEqual(["response.create"]);
    expect(metrics.map(({ metric }) => metric)).toEqual([
      { kind: "connect", mintMs: 120, model: "gpt-realtime" },
      { kind: "connect", connectMs: 480 },
    ]);
  });

  it("passes on what was heard, what the bot says, and its function calls", () => {
    const { handlers, event } = session();
    event({ type: "conversation.item.input_audio_transcription.completed", transcript: " Hi " });
    event({ type: "response.output_audio_transcript.delta", item_id: "a", delta: "Hel" });
    event({ type: "response.output_audio_transcript.delta", item_id: "a", delta: "lo" });
    event({
      type: "response.function_call_arguments.done",
      call_id: "c1",
      name: "ask_bot",
      arguments: "{}",
    });
    expect(handlers.heard).toHaveBeenCalledWith("Hi");
    expect(handlers.said).toHaveBeenLastCalledWith("a", "Hello");
    expect(handlers.toolCall).toHaveBeenCalledWith({
      callId: "c1",
      name: "ask_bot",
      arguments: "{}",
    });
  });

  it("logs errors by code only, skipping a cancel the server already did", () => {
    const { metrics, event, call } = session();
    call.message("not json");
    event({ type: "error", error: { code: "response_cancel_not_active", message: "x" } });
    event({ type: "error", error: { code: "rate_limited", message: "secret detail" } });
    expect(metrics.map(({ metric }) => metric)).toEqual([{ kind: "error", code: "rate_limited" }]);
  });

  it("reports one summary at hang-up and then ignores the channel", () => {
    const { call, metrics, handlers, event, at } = session();
    call.minted("gpt-realtime");
    event({ type: "input_audio_buffer.speech_stopped" });
    at(300);
    event({ type: "response.created" });
    event({ type: "output_audio_buffer.started" });
    call.bridgeStarted("started");
    call.bridgeFinished(2_000, "result");
    at(9_000);
    expect(call.close()).toBe(true);
    expect(call.close()).toBe(false);
    expect(metrics.at(-1)).toEqual({
      metric: {
        kind: "call_end",
        durationSeconds: 9,
        turns: 1,
        bargeIns: 0,
        bridgesStarted: 1,
        bridges: 1,
        turnMs: 300,
        model: "gpt-realtime",
      },
      final: true,
    });
    event({ type: "conversation.item.input_audio_transcription.completed", transcript: "late" });
    expect(handlers.heard).not.toHaveBeenCalled();
  });

  it("posts the SDP offer with the ephemeral secret and returns the answer", async () => {
    const fetcher = vi.fn(async () => new Response("answer-sdp"));
    const answer = await exchangeRealtimeSdp(
      { clientSecret: "ek_1", callsUrl: "https://provider.test/calls", model: "m" },
      "offer-sdp",
      new AbortController().signal,
      fetcher as unknown as typeof fetch,
    );
    expect(answer).toBe("answer-sdp");
    expect(fetcher).toHaveBeenCalledWith("https://provider.test/calls", {
      method: "POST",
      body: "offer-sdp",
      headers: { authorization: "Bearer ek_1", "content-type": "application/sdp" },
      signal: expect.any(AbortSignal),
    });
  });
});
