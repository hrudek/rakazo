import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { connectMobileRealtimeCall } from "./realtime-call";

const fake = vi.hoisted(() => ({
  granted: null as null | Promise<unknown>,
  audioStarted: null as null | Promise<void>,
  peers: [] as { close: ReturnType<typeof vi.fn>; addTrack: ReturnType<typeof vi.fn> }[],
  setCallAudio: vi.fn(async () => undefined),
  getUserMedia: vi.fn(),
}));
vi.mock("react-native-webrtc", () => ({
  mediaDevices: {
    getUserMedia: () => {
      fake.getUserMedia();
      return fake.granted;
    },
  },
  RTCPeerConnection: class {
    close = vi.fn();
    addTrack = vi.fn();
    connectionState = "new";
    constructor() {
      fake.peers.push(this);
    }
    createDataChannel() {
      return { readyState: "connecting", close: vi.fn(), send: vi.fn(), addEventListener() {} };
    }
    addEventListener() {}
    getReceivers() {
      return [];
    }
  },
}));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({ startRealtimeCallAudio: () => fake.audioStarted }),
}));
vi.mock("../voice/voice", () => ({
  ensureVoiceConsent: vi.fn(async () => undefined),
  setCallAudio: fake.setCallAudio,
}));
vi.mock("../voice/voice-clip", () => ({
  ExpectedTurnFailure: class extends Error {},
  microphonePermission: vi.fn(async () => ({ granted: true })),
}));
vi.mock("../api/server-headers", () => ({
  fetchServer: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("../api/user-error", () => ({
  errorText: () => "",
  voiceAccountErrorText: () => undefined,
}));

const handlers = {
  connected: vi.fn(),
  phase: vi.fn(),
  heard: vi.fn(),
  said: vi.fn(),
  toolCall: vi.fn(),
  failed: vi.fn(),
};

function connect(controller: AbortController) {
  return connectMobileRealtimeCall({
    botId: "bot-1",
    language: "en",
    requestContext: { apiBase: "https://api.test", headers: {} } as never,
    signal: controller.signal,
    handlers,
  });
}

function stream() {
  const track = { stop: vi.fn(), enabled: true };
  return {
    track,
    stream: { getTracks: () => [track], getAudioTracks: () => [track], release: vi.fn() },
  };
}

it("stops and releases a microphone granted after the caller hung up", async () => {
  const granted = deferred<unknown>();
  fake.granted = granted.promise;
  fake.audioStarted = Promise.resolve();
  const controller = new AbortController();
  const call = connect(controller);
  const result = expect(call).rejects.toThrow();
  await vi.waitFor(() => expect(fake.peers).toHaveLength(1));
  await Promise.resolve();

  controller.abort();
  const mic = stream();
  granted.resolve(mic.stream);
  await result;

  expect(mic.track.stop).toHaveBeenCalled();
  expect(mic.stream.release).toHaveBeenCalled();
  expect(fake.peers[0]!.addTrack).not.toHaveBeenCalled();
  // The hang-up resets the audio once the voice-chat mode has landed.
  await vi.waitFor(() => expect(fake.setCallAudio).toHaveBeenCalledWith(false));
});

it("never opens the microphone when the caller hangs up while the audio session starts", async () => {
  const started = deferred<void>();
  fake.audioStarted = started.promise;
  fake.getUserMedia.mockClear();
  fake.granted = null;
  fake.peers.length = 0;
  fake.setCallAudio.mockClear();
  const controller = new AbortController();
  const call = connect(controller);
  const result = expect(call).rejects.toThrow();
  await vi.waitFor(() => expect(fake.peers).toHaveLength(1));

  controller.abort();
  started.resolve();
  await result;

  expect(fake.getUserMedia).not.toHaveBeenCalled();
  expect(fake.peers[0]!.close).toHaveBeenCalled();
  await vi.waitFor(() => expect(fake.setCallAudio).toHaveBeenCalledWith(false));
});
