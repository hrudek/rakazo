// @vitest-environment jsdom

import type { ThreadItem } from "@rakazo/core";
import type { ReactElement } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MobileMessage, MobileSnapshot } from "../../lib/api/mobile-types";
import { useThreadRows } from "./thread-rows";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: unknown }) => children,
}));
vi.mock("../../lib/i18n/i18n", () => ({ useUiLocale: () => "en" }));
vi.mock("../../lib/thread/scroll/thread-edges", () => ({ threadHeaderFloats: () => false }));
vi.mock("../../lib/thread/thread-message-text", () => ({ previewMessageText: () => "" }));
vi.mock("../calls/VoiceChatCard", () => ({ VoiceChatCard: () => null }));
vi.mock("./message-bubble", () => ({ hasSenderLabelContent: () => false }));
vi.mock("./message-row", () => ({ MessageRow: () => null }));
vi.mock("./time-separator", () => ({ TimeSeparator: () => null }));
vi.mock("./unread-divider", () => ({ UnreadDivider: () => null }));

const approval = {
  kind: "ask" as const,
  text: "Create a new bot named Sam?",
  status: "pending" as const,
  approvalEffectId: "effect-1",
  actions: [
    { id: "allow", label: "Allow" },
    { id: "deny", label: "Deny" },
  ],
};
const messages = [
  {
    id: "task",
    role: "user",
    runId: "run-1",
    callId: "call-1",
    createdAt: "2026-12-07T12:18:41.000Z",
    blocks: [{ kind: "text", text: "Make me a bot named Sam" }],
  },
  {
    id: "card",
    role: "bot",
    runId: "run-1",
    createdAt: "2026-12-07T12:18:47.000Z",
    blocks: [approval],
  },
] as unknown as MobileMessage[];
const snap = {
  threadId: "thread-1",
  botId: "bot-1",
  cursor: 2,
  olderCursor: null,
  run: { id: "run-1", status: "waiting_input", userId: "user-1" },
  messages,
} as unknown as MobileSnapshot;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
});

it("shows a voice handoff's approval as an answerable chat card, not inside the call card", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let rows: ReturnType<typeof useThreadRows> | undefined;
  function Harness() {
    rows = useThreadRows({
      snap,
      userId: "user-1",
      transcript: {
        showBotSenderName: false,
        visibleMessages: messages,
        reactionView: { reactions: new Map(), mentions: new Map(), visibleMessages: messages },
        exchanges: { lines: new Map() },
      } as never,
      rowActions: {} as never,
      inGroup: false,
      readOnly: false,
      onCall: true,
      botId: "bot-1",
      mentionBots: [],
      columnWidth: 400,
      readSeq: null,
      highlightedMessageId: null,
      selectedIds: null,
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Harness />));

  const items = [...rows!.liveItems].reverse() as ThreadItem<MobileMessage>[];
  expect(
    items.map((item) =>
      item.kind === "voiceChat" ? item.messages.map((m) => m.id) : item.message.id,
    ),
  ).toEqual([["task"], "card"]);
  const row = rows!.renderItem({ item: items[1]!, index: 0 } as never) as ReactElement<{
    message: MobileMessage;
    canAnswer: boolean;
  }>;
  expect(row.props.message.id).toBe("card");
  expect(row.props.canAnswer).toBe(true);
});
