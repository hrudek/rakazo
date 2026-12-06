/** A turn with no reply after this long is given up on, so pending results still get said. */
export const NO_REPLY_MS = 1_500;

export interface RealtimeTurnsIo {
  /** Sends one client event to the provider. */
  send(event: object): void;
  /** Silences this device's playback at once, or plays it again. */
  setPlaybackMuted(muted: boolean): void;
  phase(phase: "listening" | "thinking" | "speaking"): void;
  /** Speech stopped to first audio of the reply. */
  turn(ms: number): void;
  /** Caller started speaking over the bot to its audio stopping. */
  bargeIn(ms: number): void;
  now(): number;
}

/**
 * Who has the floor on a realtime call, from the provider's events. The caller cutting in silences
 * the bot here at once, and what the bot learns in the background is only said in a pause.
 */
export function createRealtimeTurns(io: RealtimeTurnsIo) {
  let userSpeaking = false;
  let responseActive = false;
  let playing = false;
  let awaitingReply = false;
  /** A function was answered mid-reply: the model speaks about it once that reply ends. */
  let replyAfterResponse = false;
  let replyTimer: ReturnType<typeof setTimeout> | null = null;
  let turnStartedAt: number | null = null;
  let bargeStartedAt: number | null = null;
  const pending: string[] = [];

  const flush = () => {
    if (!pending.length || userSpeaking || responseActive || playing || awaitingReply) return;
    for (const text of pending.splice(0)) {
      io.send({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
      });
    }
    io.send({ type: "response.create" });
  };

  return {
    /** Handles one provider event; false for events that are not about turns. */
    event(type: string): boolean {
      switch (type) {
        case "input_audio_buffer.speech_started":
          userSpeaking = true;
          io.phase("listening");
          if (playing || responseActive) {
            bargeStartedAt = io.now();
            io.setPlaybackMuted(true);
            if (responseActive) io.send({ type: "response.cancel" });
            io.send({ type: "output_audio_buffer.clear" });
          }
          return true;
        case "input_audio_buffer.speech_stopped":
          userSpeaking = false;
          awaitingReply = true;
          turnStartedAt = io.now();
          io.phase("thinking");
          if (replyTimer) clearTimeout(replyTimer);
          replyTimer = setTimeout(() => {
            awaitingReply = false;
            flush();
          }, NO_REPLY_MS);
          return true;
        case "response.created":
          awaitingReply = false;
          responseActive = true;
          return true;
        case "output_audio_buffer.started":
          playing = true;
          io.setPlaybackMuted(false);
          io.phase("speaking");
          if (turnStartedAt !== null) io.turn(io.now() - turnStartedAt);
          turnStartedAt = null;
          return true;
        case "output_audio_buffer.stopped":
        case "output_audio_buffer.cleared":
          playing = false;
          if (bargeStartedAt !== null) io.bargeIn(io.now() - bargeStartedAt);
          bargeStartedAt = null;
          io.setPlaybackMuted(false);
          if (!userSpeaking) io.phase("listening");
          flush();
          return true;
        case "response.done":
          responseActive = false;
          if (replyAfterResponse) {
            replyAfterResponse = false;
            io.send({ type: "response.create" });
          } else flush();
          return true;
        default:
          return false;
      }
    },
    /** A function's output went in; the model now says it is on it. */
    toolAnswered() {
      if (responseActive) replyAfterResponse = true;
      else io.send({ type: "response.create" });
    },
    /** Tells the model something new once nobody is talking, then lets it speak. */
    inform(text: string) {
      pending.push(text);
      flush();
    },
    stop() {
      if (replyTimer) clearTimeout(replyTimer);
      pending.length = 0;
    },
  };
}
