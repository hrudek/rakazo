// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { VoiceCatalogEntry, VoiceCredential } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RealtimeCallSettings } from "./RealtimeCallSettings";

const voice = vi.hoisted(() => ({
  setRealtimeModel: vi.fn(),
  status: vi.fn(),
  credentials: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { voice };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => "s" };
});
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: string[]) =>
      parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
  }),
  Trans: ({ children }: { children?: ReactNode }) => children,
}));

const entry = { name: "OpenAI", realtime: { defaultModel: "gpt-realtime" } } as VoiceCatalogEntry;
const credential = {
  id: "cred-1",
  provider: "openai",
  voiceId: "marin",
  realtimeModel: "",
} as VoiceCredential;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  notifyManager.setScheduler((callback) => callback());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  voice.setRealtimeModel.mockImplementation(async (input: { realtimeModel: string | null }) => ({
    ...credential,
    realtimeModel: input.realtimeModel ?? "",
  }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function show(saved: VoiceCredential) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <RealtimeCallSettings entry={entry} credential={saved} scope="account" />
      </QueryClientProvider>,
    );
  });
  await act(flush);
}
const toggle = () => host.querySelector<HTMLElement>('[role="switch"]')!;
const field = () => host.querySelector<HTMLInputElement>("input:not([type=checkbox])")!;
const checked = () => toggle().getAttribute("aria-checked");

it("turns realtime calls on with the provider's default model, and off with none", async () => {
  await show(credential);
  expect(checked()).toBe("false");
  expect(field().value).toBe("");
  expect(field().placeholder).toBe("gpt-realtime");

  await act(async () => toggle().click());
  await act(flush);
  expect(voice.setRealtimeModel).toHaveBeenLastCalledWith(
    expect.objectContaining({ provider: "openai", realtimeModel: "gpt-realtime" }),
  );
  expect(checked()).toBe("true");
  expect(field().value).toBe("gpt-realtime");

  await act(async () => toggle().click());
  await act(flush);
  expect(voice.setRealtimeModel).toHaveBeenLastCalledWith(
    expect.objectContaining({ realtimeModel: null }),
  );
  expect(checked()).toBe("false");
});

it("shows a saved model after a reload", async () => {
  await show({ ...credential, realtimeModel: "gpt-realtime-mini" });
  expect(checked()).toBe("true");
  expect(field().value).toBe("gpt-realtime-mini");
  expect(voice.setRealtimeModel).not.toHaveBeenCalled();
});
