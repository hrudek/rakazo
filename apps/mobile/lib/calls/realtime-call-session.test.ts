import type { RealtimeCall, RealtimeCallHandlers } from "@rakazo/core";
import { flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import type { MobileSnapshot } from "../api/mobile-types";
import type { CallState } from "./call-session";
import { startMobileRealtimeCall } from "./realtime-call-session";

const fake = vi.hoisted(() => ({ handlers: null as RealtimeCallHandlers | null }));
vi.mock("./realtime-call", () => ({
  connectMobileRealtimeCall: async (options: { handlers: RealtimeCallHandlers }) => {
    fake.handlers = options.handlers;
    return call;
  },
}));
vi.mock("../i18n/i18n", () => ({
  deviceLanguage: async () => "en-US",
  getActiveUiLocale: () => "en",
}));
vi.mock("../platform/monitoring", () => ({ reportMobileError: vi.fn() }));
vi.mock("../voice/voice-clip", () => ({ ExpectedTurnFailure: class extends Error {} }));

const call = {
  setMuted: vi.fn(),
  answerTool: vi.fn(),
  inform: vi.fn(),
  bridgeStarted: vi.fn(),
  bridgeFinished: vi.fn(),
  close: vi.fn(),
} satisfies RealtimeCall;

it("hands a spoken task to the bot as a run in its thread and speaks the result back", async () => {
  let state = { botName: "Ada", exchanges: [], muted: false } as unknown as CallState;
  let thread: MobileSnapshot | null = null;
  const deps = {
    send: vi.fn(async () => "run-1"),
    answer: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  const set = vi.fn((patch: Partial<CallState>) => {
    state = { ...state, ...patch };
  });
  const session = startMobileRealtimeCall({
    botId: "bot-1",
    callId: "call-1",
    requestContext: async () => ({ apiBase: "https://api.test", headers: {} }) as never,
    state: () => state,
    set,
    thread: () => thread,
    deps: () => deps,
    trackSend: () => () => undefined,
  });
  await flush();

  fake.handlers!.toolCall({
    callId: "fc-1",
    name: "ask_bot",
    arguments: JSON.stringify({ task: "Add milk to my shopping list", kind: "task" }),
  });
  await flush();
  expect(call.answerTool).toHaveBeenCalledWith("fc-1", expect.stringContaining('"started"'));
  expect(deps.send).toHaveBeenCalledWith(
    "bot-1",
    "Add milk to my shopping list",
    expect.stringMatching(/^call:call-1:handoff-/),
  );
  expect(call.bridgeStarted).toHaveBeenCalledWith("started");
  expect(set).toHaveBeenCalledWith({ tasks: 1 });

  thread = {
    threadId: "thread-1",
    botId: "bot-1",
    cursor: 2,
    olderCursor: null,
    run: { id: "run-1", status: "completed" },
    messages: [
      {
        id: "m-2",
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Milk is on it." }],
      },
    ],
  } as unknown as MobileSnapshot;
  session.react();
  expect(call.inform).toHaveBeenCalledWith(expect.stringContaining("Milk is on it."));
  expect(call.bridgeFinished).toHaveBeenCalledWith(expect.any(Number), "result");
  expect(set).toHaveBeenLastCalledWith({ tasks: 0 });
  session.stop();
});
