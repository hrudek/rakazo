import { afterEach, describe, expect, it, vi } from "vitest";
import { createRealtimeTurns, NO_REPLY_MS } from "./realtime-turns.js";

function turns() {
  let clock = 0;
  const sent: string[] = [];
  const io = {
    send: vi.fn((event: { type: string }) => {
      sent.push(event.type);
    }),
    setPlaybackMuted: vi.fn(),
    phase: vi.fn(),
    turn: vi.fn(),
    bargeIn: vi.fn(),
    now: () => clock,
  };
  const call = createRealtimeTurns(io);
  return {
    call,
    io,
    sent,
    at(ms: number, ...events: string[]) {
      clock = ms;
      for (const type of events) call.event(type);
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("realtime call turns", () => {
  it("silences the bot the moment the caller talks over it, and times the cut", () => {
    const { at, io, sent } = turns();
    at(0, "response.created", "output_audio_buffer.started");
    at(1_000, "input_audio_buffer.speech_started");
    expect(io.setPlaybackMuted).toHaveBeenLastCalledWith(true);
    expect(sent).toEqual(["response.cancel", "output_audio_buffer.clear"]);
    at(1_180, "output_audio_buffer.cleared");
    expect(io.bargeIn).toHaveBeenCalledWith(180);
    expect(io.setPlaybackMuted).toHaveBeenLastCalledWith(false);
  });

  it("does not cancel anything when the caller speaks into silence", () => {
    const { at, io, sent } = turns();
    at(0, "input_audio_buffer.speech_started");
    expect(sent).toEqual([]);
    expect(io.setPlaybackMuted).not.toHaveBeenCalled();
  });

  it("times speech stopped to the first audio of the reply", () => {
    const { at, io } = turns();
    at(0, "input_audio_buffer.speech_started");
    at(2_000, "input_audio_buffer.speech_stopped", "response.created");
    at(2_650, "output_audio_buffer.started");
    expect(io.turn).toHaveBeenCalledWith(650);
  });

  it("holds a result while anyone speaks and says it in the next pause", () => {
    const { at, call, sent } = turns();
    at(0, "response.created", "output_audio_buffer.started");
    call.inform("Result: done");
    expect(sent).toEqual([]);
    at(500, "response.done");
    expect(sent).toEqual([]);
    at(900, "output_audio_buffer.stopped");
    expect(sent).toEqual(["conversation.item.create", "response.create"]);
  });

  it("says a held result once a turn gets no reply", () => {
    vi.useFakeTimers();
    const { at, call, sent } = turns();
    at(0, "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped");
    call.inform("Result: done");
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(NO_REPLY_MS);
    expect(sent).toEqual(["conversation.item.create", "response.create"]);
  });

  it("lets the model acknowledge a handoff after the reply that called it", () => {
    const { at, call, sent } = turns();
    at(0, "response.created");
    call.toolAnswered();
    expect(sent).toEqual([]);
    at(100, "response.done");
    expect(sent).toEqual(["response.create"]);
    call.toolAnswered();
    expect(sent).toEqual(["response.create", "response.create"]);
  });

  it("leaves other events to the caller", () => {
    expect(turns().call.event("response.output_audio_transcript.delta")).toBe(false);
  });
});
