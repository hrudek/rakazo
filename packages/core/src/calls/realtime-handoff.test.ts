import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { isRealtimeHandoffClientNonce } from "./call-nonce.js";
import { realtimeBridgeText } from "./realtime-bridge.prompt.js";
import type { RealtimeHandoffThread } from "./realtime-handoff.js";
import { createRealtimeHandoff } from "./realtime-handoff.js";
import { createRealtimeSession } from "./realtime-session.js";

const task = (extra: object = {}) =>
  JSON.stringify({ task: "Check my calendar for tomorrow", kind: "question", ...extra });

function handoff(initial: RealtimeHandoffThread | null) {
  let thread = initial;
  const call = {
    answerTool: vi.fn(),
    inform: vi.fn(),
    bridgeStarted: vi.fn(),
    bridgeFinished: vi.fn(),
  };
  const shown: { tasks?: number; caption?: string }[] = [];
  const host = {
    callId: "call-1",
    botName: () => "Helper",
    thread: () => thread,
    call: () => call,
    live: () => true,
    show: (patch: { tasks?: number; caption?: string }) => shown.push(patch),
    approveOnScreenCaption: () => "Approve it on screen.",
    runWorking: vi.fn(() => false),
    reload: vi.fn(async () => undefined),
    trackSend: vi.fn(() => () => undefined),
    send: vi.fn(async () => "run-new"),
    answer: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    reportError: vi.fn(),
    now: () => 0,
  };
  return {
    ...createRealtimeHandoff(host),
    host,
    call,
    shown,
    setThread: (next: RealtimeHandoffThread) => {
      thread = next;
    },
  };
}

const bot = (id: string, runId: string, blocks: MessageBlock[]) => ({
  id,
  role: "bot",
  runId,
  blocks,
});
const tool = (args: string, name = "ask_bot") => ({ callId: "c1", name, arguments: args });

describe("realtime call handoff", () => {
  it("refuses another function, and arguments that are incomplete", async () => {
    const { handOff, call, host } = handoff(null);
    await handOff(tool(task(), "send_email"));
    await handOff(tool("{"));
    expect(call.answerTool).toHaveBeenCalledTimes(2);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("sends a new request with a handoff nonce, and says its result once the run finishes", async () => {
    const h = handoff({ run: null, messages: [] });
    await h.handOff(tool(task()));
    expect(h.host.send).toHaveBeenCalledWith("Check my calendar for tomorrow", expect.any(String));
    const nonce = (h.host.send.mock.calls[0] as unknown as [string, string])[1];
    expect(isRealtimeHandoffClientNonce(nonce)).toBe(true);
    expect(h.shown).toContainEqual({ tasks: 1 });

    h.setThread({
      run: null,
      messages: [bot("m1", "run-new", [{ kind: "text", text: "Two meetings." }])],
    });
    h.react();
    expect(h.call.inform).toHaveBeenCalledWith(expect.stringContaining("Two meetings."));
    expect(h.call.bridgeFinished).toHaveBeenCalledWith(expect.any(Number), "result");
    expect(h.shown.at(-1)).toEqual({ tasks: 0 });
  });

  it("steers a working run and answers its open question, both with the handoff nonce", async () => {
    const working = handoff({ run: { id: "run-1", status: "running" }, messages: [] });
    await working.handOff(tool(task()));
    expect(working.host.followUp).toHaveBeenCalled();
    expect(working.host.send).not.toHaveBeenCalled();

    const asking = handoff({
      run: { id: "run-1", status: "waiting_input" },
      messages: [bot("q", "run-1", [{ kind: "ask", text: "Which day?", status: "pending" }])],
    });
    await asking.handOff(tool(task()));
    expect(asking.host.answer).toHaveBeenCalledWith(
      { runId: "run-1", messageId: "q", answer: "Check my calendar for tomorrow" },
      expect.any(String),
    );
  });

  it("never speaks over an approval card: says it waits on screen, once", async () => {
    const approval: MessageBlock = {
      kind: "ask",
      text: "Send it?",
      status: "pending",
      approvalEffectId: "effect-1",
      actions: [
        { id: "allow", label: "Allow" },
        { id: "deny", label: "Deny" },
      ],
    };
    const h = handoff({ run: null, messages: [] });
    await h.handOff(tool(task({ kind: "task" })));
    h.setThread({
      run: { id: "run-new", status: "waiting_input" },
      messages: [bot("card", "run-new", [approval])],
    });
    h.react();
    h.react();
    expect(h.call.inform).toHaveBeenCalledTimes(1);
    expect(h.shown).toContainEqual({ caption: "Approve it on screen." });

    await h.handOff(tool(task()));
    expect(h.host.answer).not.toHaveBeenCalled();
    expect(h.call.answerTool).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.stringContaining("Nothing was started"),
    );
    expect(h.call.bridgeStarted).toHaveBeenLastCalledWith("approve_on_screen");
  });

  it("says the run's own result once an approved card lets it finish", async () => {
    const approval = (status: "pending" | "answered"): MessageBlock => ({
      kind: "ask",
      text: "Turn on the hallway light?",
      status,
      approvalEffectId: "effect-1",
      actions: [
        { id: "allow", label: "Allow" },
        { id: "deny", label: "Deny" },
      ],
    });
    const h = handoff({ run: null, messages: [] });
    await h.handOff(tool(task({ kind: "task" })));
    h.setThread({
      run: { id: "run-new", status: "waiting_input" },
      messages: [bot("card", "run-new", [approval("pending")])],
    });
    h.react();
    h.setThread({
      run: { id: "run-new", status: "waiting_input" },
      messages: [bot("card", "run-new", [approval("answered")])],
    });
    h.react();
    expect(h.call.bridgeFinished).toHaveBeenCalledTimes(1);
    expect(h.call.bridgeFinished).toHaveBeenLastCalledWith(0, "approval");

    h.setThread({
      run: { id: "run-new", status: "completed" },
      messages: [
        bot("card", "run-new", [approval("answered")]),
        bot("done", "run-new", [{ kind: "text", text: "The hallway light is on." }]),
      ],
    });
    h.react();
    expect(h.call.inform).toHaveBeenLastCalledWith(
      realtimeBridgeText.result("Helper", "The hallway light is on."),
    );
    expect(h.call.bridgeFinished).toHaveBeenLastCalledWith(0, "result");
  });

  it("answers that nothing started when the request never reaches the bot", async () => {
    const h = handoff({ run: null, messages: [] });
    h.host.send.mockRejectedValueOnce(new Error("offline"));
    await h.handOff(tool(task()));
    expect(h.host.reportError).toHaveBeenCalled();
    expect(h.call.answerTool).toHaveBeenCalledTimes(1);
    expect(h.call.answerTool).toHaveBeenCalledWith(
      expect.any(String),
      realtimeBridgeText.unreachable("Helper"),
    );
    expect(h.call.inform).not.toHaveBeenCalled();
    expect(h.call.bridgeStarted).toHaveBeenCalledWith("send_failed");
  });
});

describe("a handoff the bot took without a run to follow", () => {
  it("tells the model the answer will show in the app", async () => {
    const h = handoff({ run: null, messages: [] });
    h.host.send.mockResolvedValueOnce(undefined as never);
    await h.handOff(tool(task()));
    expect(h.call.answerTool).toHaveBeenCalledTimes(1);
    expect(h.call.answerTool).toHaveBeenCalledWith("c1", realtimeBridgeText.delivered("Helper"));
    expect(h.call.bridgeStarted).toHaveBeenCalledWith("delivered");
    expect(h.call.inform).not.toHaveBeenCalled();
    expect(h.host.reportError).not.toHaveBeenCalled();
  });
});

describe("a handoff over a realtime session", () => {
  function wired(thread: RealtimeHandoffThread, send: () => Promise<string | undefined>) {
    const sent: object[] = [];
    const session = createRealtimeSession({
      send: (event) => sent.push(event),
      setPlaybackMuted: vi.fn(),
      handlers: {
        connected: vi.fn(),
        phase: vi.fn(),
        heard: vi.fn(),
        said: vi.fn(),
        toolCall: vi.fn(),
        failed: vi.fn(),
      },
      metric: vi.fn(),
      now: () => 0,
    });
    const handoff = createRealtimeHandoff({
      callId: "call-1",
      botName: () => "Helper",
      thread: () => thread,
      call: () => session,
      live: () => true,
      show: vi.fn(),
      approveOnScreenCaption: () => "Approve it on screen.",
      runWorking: () => false,
      reload: () => undefined,
      trackSend: () => () => undefined,
      send,
      answer: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
      reportError: vi.fn(),
      now: () => 0,
    });
    const outputs = () =>
      sent.filter(
        (event) => (event as { item?: { type?: string } }).item?.type === "function_call_output",
      );
    return { handoff, outputs };
  }

  it("answers the model's function call with a function_call_output once the bot has it", async () => {
    const { handoff, outputs } = wired({ run: null, messages: [] }, async () => "run-new");
    await handoff.handOff({ callId: "fc-7", name: "ask_bot", arguments: task() });
    expect(outputs()).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "fc-7", output: realtimeBridgeText.started },
      },
    ]);
  });

  it("answers that nothing started while a card waits on screen", async () => {
    const approval = {
      kind: "ask",
      status: "pending",
      approvalEffectId: "effect-1",
      actions: [
        { id: "allow", label: "Allow" },
        { id: "deny", label: "Deny" },
      ],
    } as unknown as MessageBlock;
    const send = vi.fn(async () => "run-new");
    const { handoff, outputs } = wired(
      {
        run: { id: "run-0", status: "waiting_input" },
        messages: [bot("card", "run-0", [approval])],
      },
      send,
    );
    await handoff.handOff({ callId: "fc-8", name: "ask_bot", arguments: task() });
    expect(send).not.toHaveBeenCalled();
    expect(outputs()).toEqual([
      {
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: "fc-8",
          output: realtimeBridgeText.busy("Helper"),
        },
      },
    ]);
    expect(JSON.parse(realtimeBridgeText.busy("Helper"))).toMatchObject({
      status: "not_started",
      note: expect.stringContaining("Nothing was started"),
    });
  });
});
