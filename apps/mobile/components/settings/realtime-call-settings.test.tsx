// @vitest-environment jsdom

import type { VoiceCatalogEntry, VoiceCredential } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/query/query";
import { RealtimeCallSettings } from "./realtime-call-settings";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: {},
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../../lib/native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: () => ({}),
}));
vi.mock("../../lib/voice/voice-settings-styles", () => ({ createVoiceStyles: () => ({}) }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  TextInput: ({
    value,
    placeholder,
    onChangeText,
    onBlur,
  }: {
    value: string;
    placeholder?: string;
    onChangeText: (value: string) => void;
    onBlur: () => void;
  }) => (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChangeText(event.target.value)}
      onBlur={onBlur}
    />
  ),
}));
vi.mock("../native/native-switch", () => ({
  NativeSwitch: ({
    value,
    onValueChange,
  }: {
    value: boolean;
    onValueChange: (next: boolean) => void;
  }) => (
    <button type="button" role="switch" aria-checked={value} onClick={() => onValueChange(!value)}>
      switch
    </button>
  ),
}));
notifyManager.setScheduler((callback) => callback());

const entry = {
  id: "openai",
  name: "OpenAI",
  realtime: { defaultModel: "gpt-realtime" },
} as VoiceCatalogEntry;
const credential = {
  id: "cred-1",
  provider: "openai",
  voiceId: "marin",
  realtimeModel: "",
} as VoiceCredential;

let root: Root;
let container: HTMLDivElement;
const onSaved = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  rpc.mockImplementation(async (_proc: string, input: { realtimeModel: string | null }) => ({
    ...credential,
    realtimeModel: input.realtimeModel ?? "",
  }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function show(saved: VoiceCredential) {
  await act(async () =>
    root.render(
      <RealtimeCallSettings
        entry={entry}
        credential={saved}
        target={{ scope: "account" }}
        onSaved={onSaved}
      />,
    ),
  );
  await act(flush);
}
const toggle = () => container.querySelector<HTMLElement>('[role="switch"]')!;
const field = () => container.querySelector("input")!;

it("turns realtime calls on with the provider's default model, and off with none", async () => {
  await show(credential);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(field().value).toBe("");
  expect(field().placeholder).toBe("gpt-realtime");

  await act(async () => toggle().click());
  await act(flush);
  expect(rpc).toHaveBeenLastCalledWith(
    "voice/setRealtimeModel",
    { scope: "account", provider: "openai", realtimeModel: "gpt-realtime" },
    expect.anything(),
  );
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(field().value).toBe("gpt-realtime");
  expect(onSaved).toHaveBeenLastCalledWith(
    expect.objectContaining({ realtimeModel: "gpt-realtime" }),
  );

  await act(async () => toggle().click());
  await act(flush);
  expect(rpc).toHaveBeenLastCalledWith(
    "voice/setRealtimeModel",
    expect.objectContaining({ realtimeModel: null }),
    expect.anything(),
  );
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});

it("shows the saved model after a reload", async () => {
  await show({ ...credential, realtimeModel: "gpt-realtime-mini" });
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(field().value).toBe("gpt-realtime-mini");
  expect(rpc).not.toHaveBeenCalled();
});

it("is hidden for a provider without realtime calls", async () => {
  await act(async () =>
    root.render(
      <RealtimeCallSettings
        entry={{ ...entry, realtime: undefined }}
        credential={credential}
        target={{ scope: "account" }}
        onSaved={onSaved}
      />,
    ),
  );
  expect(container.innerHTML).toBe("");
});
