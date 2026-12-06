import { flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MobileSnapshot } from "../api/mobile-types";
import type { CallDeps, CallEnded } from "./call-session";
import { endCall, getSnapshot, startCall, toggleMute } from "./call-session";
import type { MobileRealtimeHost } from "./realtime-call-session";

const realtime = vi.hoisted(() => ({
  hosts: [] as MobileRealtimeHost[],
  setMuted: vi.fn(),
  react: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("./realtime-call-session", () => ({
  startMobileRealtimeCall: (host: MobileRealtimeHost) => {
    realtime.hosts.push(host);
    return { setMuted: realtime.setMuted, react: realtime.react, stop: realtime.stop };
  },
}));
vi.mock("../native/haptics", () => ({ hapticImpact: vi.fn(), hapticSuccess: vi.fn() }));
vi.mock("../platform/monitoring", () => ({ reportMobileError: vi.fn() }));
vi.mock("expo-localization", () => ({ getLocales: () => [{ languageTag: "en-US" }] }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-file-system", () => ({ File: class {}, Paths: {} }));
vi.mock("expo-audio", () => ({ AudioModule: {}, RecordingPresets: {} }));
vi.mock("../voice/voice", () => ({
  createSpeechOwner: () => Symbol("SpeechOwner"),
  ensureVoiceConsent: vi.fn(async () => undefined),
  setCallAudio: vi.fn(async () => undefined),
  setDictationAudio: vi.fn(async () => undefined),
  speakText: vi.fn(),
  stopSpeaking: vi.fn(),
}));
vi.mock("./call-sounds", () => ({ playCallCue: vi.fn() }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock("../notifications/live-notifications", () => ({
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("../thread/send/thread-feedback", () => ({ clearFailedSends: vi.fn() }));
vi.mock("../api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../api/api", () => ({
  applyMobileThreadEvent: vi.fn(),
  captureApiRequestContext: vi.fn(async () => ({ apiBase: "https://api.test", headers: {} })),
  rpc: vi.fn(),
}));
vi.mock("../api/api-server", () => ({ configureSessionEndHangUp: vi.fn() }));
vi.mock("../api/api-live", () => ({ subscribeThread: vi.fn() }));

function fakeDeps() {
  let onThread: ((thread: MobileSnapshot) => void) | undefined;
  let onEnded: ((ended: CallEnded) => void) | undefined;
  const deps: Partial<CallDeps> = {
    dictate: vi.fn(async () => true),
    send: vi.fn(async () => "run-1"),
    answer: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    endCall: vi.fn(async () => undefined),
    speak: vi.fn(async () => undefined),
    stopSpeaking: vi.fn(),
    cue: vi.fn(async () => undefined),
    audio: vi.fn(async () => undefined),
    waitSound: vi.fn(),
    watch: vi.fn((_botId, _onReply, ended, thread) => {
      onEnded = ended;
      onThread = thread;
      return () => undefined;
    }),
  };
  return {
    deps,
    thread: (snapshot: MobileSnapshot) => onThread?.(snapshot),
    ended: (ended: CallEnded) => onEnded?.(ended),
  };
}

const snapshot: MobileSnapshot = {
  threadId: "thread-1",
  botId: "bot-1",
  cursor: 0,
  olderCursor: null,
  run: null,
  messages: [],
};

afterEach(() => {
  endCall();
  realtime.hosts.length = 0;
  vi.clearAllMocks();
});

describe("a realtime call on the phone", () => {
  it("runs on the realtime model instead of the turn-by-turn loop", async () => {
    const fake = fakeDeps();
    const callId = startCall(
      { botId: "bot-1", botName: "Ada", realtimeModel: "gpt-realtime" },
      fake.deps,
    );
    await flush();
    expect(getSnapshot()).toMatchObject({ realtimeModel: "gpt-realtime", tasks: 0 });
    expect(realtime.hosts).toHaveLength(1);
    expect(realtime.hosts[0]).toMatchObject({ botId: "bot-1", callId });
    // No cue, greeting or dictation: the realtime model greets and listens itself.
    expect(fake.deps.cue).not.toHaveBeenCalled();
    expect(fake.deps.dictate).not.toHaveBeenCalled();

    // The handoff sends through the call's own deps, with the bot's id.
    await realtime.hosts[0]!.deps().send("bot-1", "Check my calendar", "call:x:handoff-1");
    expect(fake.deps.send).toHaveBeenCalledWith("bot-1", "Check my calendar", "call:x:handoff-1");

    fake.thread(snapshot);
    expect(realtime.react).toHaveBeenCalled();
    expect(realtime.hosts[0]!.thread()).toBe(snapshot);

    toggleMute();
    expect(realtime.setMuted).toHaveBeenCalledWith(true);
    expect(fake.deps.dictate).not.toHaveBeenCalled();
  });

  it("hangs up with the bot without speaking a farewell, and stops the realtime side", async () => {
    const fake = fakeDeps();
    const callId = startCall(
      { botId: "bot-1", botName: "Ada", realtimeModel: "gpt-realtime" },
      fake.deps,
    );
    await flush();
    fake.ended({ callId, farewell: "Bye!" });
    expect(fake.deps.speak).not.toHaveBeenCalled();
    expect(realtime.stop).toHaveBeenCalled();
    expect(getSnapshot()).toBeNull();
    // The bot already closed the call on the server.
    expect(fake.deps.endCall).not.toHaveBeenCalled();
  });

  it("keeps a call the bot placed turn by turn", async () => {
    const fake = fakeDeps();
    startCall(
      {
        botId: "bot-1",
        botName: "Ada",
        realtimeModel: "gpt-realtime",
        answered: { callId: "incoming-1" },
      },
      fake.deps,
    );
    await flush();
    expect(realtime.hosts).toHaveLength(0);
    expect(getSnapshot()?.realtimeModel).toBeUndefined();
  });
});
