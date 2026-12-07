import type { ThreadSnapshot } from "@rakazo/contracts";
import { realtimeBridgeText } from "@rakazo/core";
import { flush } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { rpc } from "../query/rpc.js";
import type { CallState } from "./call-session.js";
import type { RealtimeCall, RealtimeCallHandlers } from "./realtime-call.js";
import { startRealtimeCallSession } from "./realtime-call-session";

vi.mock("@lingui/core/macro", () => ({
  t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
}));
vi.mock("../platform/monitoring", () => ({ reportClientError: vi.fn() }));
vi.mock("../query/rpc.js", () => ({
  rpc: { threads: { answer: vi.fn(), followUp: vi.fn(), send: vi.fn() } },
}));
const fake = vi.hoisted(() => ({ handlers: null as RealtimeCallHandlers | null }));
vi.mock("./realtime-call.js", () => ({
  createCallAudio: () => ({}),
  connectRealtimeCall: async (options: { handlers: RealtimeCallHandlers }) => {
    fake.handlers = options.handlers;
    return call;
  },
}));

const call = {
  setMuted: vi.fn(),
  answerTool: vi.fn(),
  inform: vi.fn(),
  bridgeStarted: vi.fn(),
  bridgeFinished: vi.fn(),
  close: vi.fn(),
} satisfies RealtimeCall;
const send = vi.mocked(rpc.threads.send);

function open(thread: () => ThreadSnapshot | null, runWorking = () => false) {
  let state = {
    botName: "Ada",
    exchanges: [],
    muted: false,
    phase: "listening",
  } as unknown as CallState | null;
  const host = {
    botId: "bot-1",
    callId: "call-1",
    state: () => state,
    set: vi.fn((patch: Partial<CallState>) => {
      state = { ...state!, ...patch };
    }),
    thread,
    reload: vi.fn(() => undefined),
    trackSend: vi.fn(() => () => undefined),
    runWorking,
  };
  const session = startRealtimeCallSession(host);
  return { host, session, hangUp: () => (state = null) };
}

function askBot(args: object) {
  fake.handlers!.toolCall({ callId: "fc-1", name: "ask_bot", arguments: JSON.stringify(args) });
}

afterEach(() => {
  vi.clearAllMocks();
});

it("hands a spoken task to the bot as a run in its thread and speaks the result back", async () => {
  let thread = { run: null, messages: [] } as unknown as ThreadSnapshot;
  send.mockResolvedValue({ runId: "run-1" } as never);
  const { host, session } = open(() => thread);
  await flush();

  askBot({ task: "Add milk to my shopping list", kind: "task" });
  await flush();
  expect(call.answerTool).toHaveBeenCalledTimes(1);
  expect(call.answerTool).toHaveBeenCalledWith("fc-1", realtimeBridgeText.started);
  expect(send).toHaveBeenCalledWith({
    botId: "bot-1",
    clientNonce: expect.stringMatching(/^call:call-1:handoff-/),
    text: "Add milk to my shopping list",
  });
  expect(call.bridgeStarted).toHaveBeenCalledWith("started");
  expect(host.set).toHaveBeenCalledWith({ tasks: 1 });

  thread = {
    run: { id: "run-1", status: "completed" },
    messages: [
      {
        id: "m-2",
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Milk is on it." }],
      },
    ],
  } as unknown as ThreadSnapshot;
  session.react();
  expect(call.inform).toHaveBeenCalledWith(expect.stringContaining("Milk is on it."));
  expect(call.bridgeFinished).toHaveBeenCalledWith(expect.any(Number), "result");
  expect(host.set).toHaveBeenLastCalledWith({ tasks: 0 });
});

it("says nothing started while an earlier request waits for approval on screen", async () => {
  const approval = {
    kind: "ask",
    status: "pending",
    approvalEffectId: "effect-1",
    actions: [
      { id: "allow", label: "Allow" },
      { id: "deny", label: "Deny" },
    ],
  };
  const thread = {
    run: { id: "run-0", status: "waiting_input" },
    messages: [{ id: "m-1", role: "bot", runId: "run-0", blocks: [approval] }],
  } as unknown as ThreadSnapshot;
  const { host } = open(() => thread);
  await flush();

  askBot({ task: "What's on my calendar today?", kind: "question" });
  await flush();
  expect(send).not.toHaveBeenCalled();
  expect(call.answerTool).toHaveBeenCalledWith("fc-1", realtimeBridgeText.busy("Ada"));
  expect(JSON.parse(realtimeBridgeText.busy("Ada"))).toMatchObject({ status: "not_started" });
  expect(call.bridgeStarted).toHaveBeenCalledWith("approve_on_screen");
  expect(host.set).toHaveBeenCalledWith({ caption: "Approve or deny it on screen." });
});

it("says nothing started when the request never reaches the bot", async () => {
  send.mockRejectedValue(new Error("offline"));
  open(() => ({ run: null, messages: [] }) as unknown as ThreadSnapshot);
  await flush();

  askBot({ task: "Add milk to my shopping list", kind: "task" });
  await flush();
  expect(call.answerTool).toHaveBeenCalledTimes(1);
  expect(call.answerTool).toHaveBeenCalledWith("fc-1", realtimeBridgeText.unreachable("Ada"));
  expect(JSON.parse(realtimeBridgeText.unreachable("Ada"))).toMatchObject({
    status: "not_started",
  });
  expect(call.inform).not.toHaveBeenCalled();
  expect(call.bridgeStarted).toHaveBeenCalledWith("send_failed");
});

it("tells the model a delivered request will answer in the app when no run shows yet", async () => {
  send.mockResolvedValue({} as never);
  open(() => ({ run: null, messages: [] }) as unknown as ThreadSnapshot);
  await flush();

  askBot({ task: "Add milk to my shopping list", kind: "task" });
  await flush();
  expect(call.answerTool).toHaveBeenCalledTimes(1);
  expect(call.answerTool).toHaveBeenCalledWith("fc-1", realtimeBridgeText.delivered("Ada"));
  expect(call.bridgeStarted).toHaveBeenCalledWith("delivered");
  expect(call.inform).not.toHaveBeenCalled();
});

it("waits past an approved card for the run's own result", async () => {
  const card = (status: string) => ({
    id: "m-1",
    role: "bot",
    runId: "run-1",
    blocks: [
      { kind: "text", text: "Turn on the hallway light?" },
      {
        kind: "ask",
        status,
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
      },
    ],
  });
  let thread = { run: null, messages: [] } as unknown as ThreadSnapshot;
  let working = false;
  send.mockResolvedValue({ runId: "run-1" } as never);
  const { session } = open(
    () => thread,
    () => working,
  );
  await flush();
  askBot({ task: "Turn on the hallway light", kind: "task" });
  await flush();

  thread = {
    run: { id: "run-1", status: "waiting_input" },
    messages: [card("pending")],
  } as unknown as ThreadSnapshot;
  session.react();
  expect(call.bridgeFinished).toHaveBeenCalledWith(expect.any(Number), "approval");

  thread = {
    run: { id: "run-1", status: "waiting_input" },
    messages: [card("answered")],
  } as unknown as ThreadSnapshot;
  session.react();
  working = true;
  thread = { ...thread, run: { id: "run-1", status: "queued" } } as unknown as ThreadSnapshot;
  session.react();
  expect(call.bridgeFinished).toHaveBeenCalledTimes(1);
  expect(call.inform).toHaveBeenCalledTimes(1);

  working = false;
  thread = {
    run: { id: "run-1", status: "completed" },
    messages: [
      card("answered"),
      {
        id: "m-2",
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "The hallway light is on." }],
      },
    ],
  } as unknown as ThreadSnapshot;
  session.react();
  expect(call.inform).toHaveBeenLastCalledWith(
    realtimeBridgeText.result("Ada", "The hallway light is on."),
  );
  expect(call.bridgeFinished).toHaveBeenLastCalledWith(expect.any(Number), "result");
});

it("reports a failure when the run stops after its approved card without a reply", async () => {
  send.mockResolvedValue({ runId: "run-1" } as never);
  const answered = {
    id: "m-1",
    role: "bot",
    runId: "run-1",
    blocks: [
      { kind: "text", text: "Turn on the hallway light?" },
      {
        kind: "ask",
        status: "answered",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
      },
    ],
  };
  let thread = { run: null, messages: [] } as unknown as ThreadSnapshot;
  const { session } = open(() => thread);
  await flush();
  askBot({ task: "Turn on the hallway light", kind: "task" });
  await flush();

  thread = {
    run: { id: "run-1", status: "failed" },
    messages: [answered],
  } as unknown as ThreadSnapshot;
  session.react();
  expect(call.inform).toHaveBeenCalledWith(realtimeBridgeText.failed("Ada"));
  expect(call.bridgeFinished).toHaveBeenCalledWith(expect.any(Number), "failed");
});
