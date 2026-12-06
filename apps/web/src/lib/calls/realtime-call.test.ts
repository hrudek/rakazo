import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { connectRealtimeCall } from "./realtime-call";

vi.mock("../query/rpc.js", () => ({
  selectedSpaceId: () => null,
  withSpaceHeaders: (headers: Record<string, string>) => headers,
}));

class FakeChannel {
  readyState = "connecting";
  close = vi.fn();
  send = vi.fn();
  addEventListener() {}
}
class FakePeerConnection {
  static last: FakePeerConnection;
  channel = new FakeChannel();
  connectionState = "new";
  close = vi.fn();
  addTrack = vi.fn();
  constructor() {
    FakePeerConnection.last = this;
  }
  createDataChannel() {
    return this.channel;
  }
  addEventListener() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("stops a microphone granted after the caller hung up", async () => {
  const granted = deferred<MediaStream>();
  const track = { stop: vi.fn(), enabled: true };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => granted.promise } });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => undefined)),
  );
  const controller = new AbortController();
  const audio = { muted: false, srcObject: null } as unknown as HTMLAudioElement;
  const call = connectRealtimeCall({
    botId: "bot-1",
    language: "en",
    audio,
    signal: controller.signal,
    handlers: {
      connected: vi.fn(),
      phase: vi.fn(),
      heard: vi.fn(),
      said: vi.fn(),
      toolCall: vi.fn(),
      failed: vi.fn(),
    },
  });
  const result = expect(call).rejects.toThrow();

  // The caller hangs up while the browser still asks for the microphone.
  controller.abort();
  expect(FakePeerConnection.last.close).toHaveBeenCalled();
  granted.resolve(stream);
  await result;

  expect(track.stop).toHaveBeenCalled();
  expect(FakePeerConnection.last.addTrack).not.toHaveBeenCalled();
});
