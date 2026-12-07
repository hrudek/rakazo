import type { Actor } from "@rakazo/contracts";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  saveVoicePreference: vi.fn(
    async (
      _tx: unknown,
      _target: unknown,
      _id: string,
      data: { realtimeModel: string | null },
    ) => ({
      isDefault: true,
      voiceId: "marin",
      speechModel: null,
      realtimeModel: data.realtimeModel,
    }),
  ),
}));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lockSpaceSettings: vi.fn(async () => undefined),
  voicePreferenceTarget: vi.fn(async () => ({ kind: "user" })),
  saveVoicePreference: db.saveVoicePreference,
  withTransactionRetry: (run: () => unknown) => run(),
}));

import {
  MAX_METRICS_PER_MINUTE,
  metricsAllowed,
  mountRealtimeCallRoutes,
  realtimeCallMetric,
  updateVoiceRealtimeModel,
} from "./realtime-call.js";
import type { VoiceDeps } from "./voice.js";
import { effectiveVoiceStatus, mountVoiceHttpRoutes, toVoiceStatus } from "./voice.js";

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;
const KEY = "sk-test-realtime-secret-0123456789";
const originEnv = {
  webOrigin: "https://app.example.test",
  apiUrl: "https://api.example.test",
  authUrl: "https://app.example.test",
};

afterEach(() => {
  vi.unstubAllGlobals();
  installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
});

function deps(options: { realtimeModel?: string | null; bot?: object | null } = {}) {
  return {
    prisma: {
      bot: {
        findFirst: vi
          .fn()
          .mockResolvedValue(
            options.bot === undefined
              ? { name: "Helper", description: "Runs errands.", voiceId: null }
              : options.bot,
          ),
      },
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          isDefault: true,
          voiceId: "cedar",
          speechModel: null,
          realtimeModel:
            options.realtimeModel === undefined ? "gpt-realtime" : options.realtimeModel,
          credential: {
            id: "cred-1",
            userId: actor.userId,
            provider: "openai",
            secretId: "secret-1",
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        }),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "c" }) },
    },
    secrets: { load: vi.fn().mockReturnValue(KEY), put: vi.fn() },
  } as unknown as VoiceDeps;
}

function routes(voiceDeps: VoiceDeps, authenticate: () => Promise<Actor | null>) {
  const app = new Hono();
  mountVoiceHttpRoutes(app, voiceDeps, authenticate, originEnv);
  mountRealtimeCallRoutes(app, voiceDeps, authenticate);
  return app;
}

function post(app: Hono, path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("realtime call session", () => {
  it("returns only the ephemeral secret and never the connection's key", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ value: "ek_test", expires_at: 1_900_000_000 }));
    vi.stubGlobal("fetch", fetchMock);
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    const app = routes(deps(), async () => actor);

    const response = await post(app, "/api/voice/realtime/session", {
      botId: "bot-1",
      language: "de-DE",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({
      clientSecret: "ek_test",
      expiresAt: 1_900_000_000,
      callsUrl: "https://api.openai.com/v1/realtime/calls",
      model: "gpt-realtime",
    });
    expect(fetchMock.mock.calls[0]?.[1].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(sink.events)).not.toContain(KEY);
    expect(sink.events.find((event) => event.message === "realtime call started")).toBeTruthy();
  });

  it("refuses when realtime calls are off for the connection", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const app = routes(deps({ realtimeModel: null }), async () => actor);

    const response = await post(app, "/api/voice/realtime/session", { botId: "bot-1" });

    expect(response.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a bot outside the caller's space", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const app = routes(deps({ bot: null }), async () => actor);

    const response = await post(app, "/api/voice/realtime/session", { botId: "bot-2" });

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires a signed-in caller", async () => {
    const app = routes(deps(), async () => null);
    expect((await post(app, "/api/voice/realtime/session", { botId: "bot-1" })).status).toBe(401);
    expect((await post(app, "/api/voice/realtime/metrics", { kind: "turn" })).status).toBe(401);
  });
});

describe("realtime call metrics", () => {
  it("logs known durations and drops everything else", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    const app = routes(deps(), async () => actor);

    const response = await post(app, "/api/voice/realtime/metrics", {
      kind: "turn",
      turnMs: 612.4,
      transcript: "my secret plan",
      clientSecret: "ek_leak",
      bargeInMs: -5,
      model: "gpt-realtime",
    });

    expect(response.status).toBe(204);
    const logged = JSON.stringify(sink.events);
    expect(logged).toContain("realtime call metric");
    expect(logged).not.toContain("my secret plan");
    expect(logged).not.toContain("ek_leak");
  });

  it.each([null, "turn", { kind: "speech" }, { kind: "turn", model: "a b" }])(
    "shapes %j safely",
    (body) => {
      const line = realtimeCallMetric(body);
      if (line) expect(line).toEqual({ kind: "turn" });
    },
  );

  it("caps how many lines one user logs a minute", () => {
    for (let sent = 0; sent < MAX_METRICS_PER_MINUTE; sent += 1) {
      expect(metricsAllowed("user-capped", 1_000)).toBe(true);
    }
    expect(metricsAllowed("user-capped", 1_000)).toBe(false);
    expect(metricsAllowed("user-other", 1_000)).toBe(true);
    expect(metricsAllowed("user-capped", 61_000)).toBe(true);
  });

  it("keeps only finite, non-negative numbers", () => {
    expect(
      realtimeCallMetric({
        kind: "bridge",
        bridgeMs: 2400.6,
        turnMs: Number.NaN,
        mintMs: -1,
        outcome: "sent",
      }),
    ).toEqual({ kind: "bridge", bridgeMs: 2401 });
  });

  it("logs when a call hands work to the bot, and how many it handed over", () => {
    expect(realtimeCallMetric({ kind: "bridge_start", code: "approve_on_screen" })).toEqual({
      kind: "bridge_start",
      code: "approve_on_screen",
    });
    expect(
      realtimeCallMetric({ kind: "call_end", turns: 3, bridgesStarted: 2, bridges: 1 }),
    ).toEqual({ kind: "call_end", turns: 3, bridgesStarted: 2, bridges: 1 });
  });
});

describe("realtime model setting", () => {
  it("refuses a malformed model id before touching the database", async () => {
    const empty = { prisma: {}, secrets: {} } as unknown as VoiceDeps;
    await expect(
      updateVoiceRealtimeModel(empty, actor, { provider: "openai", realtimeModel: "not a model" }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    await expect(
      updateVoiceRealtimeModel(empty, actor, { provider: "elevenlabs", realtimeModel: "" }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("reports realtime calls in the status only for a provider that has them", () => {
    expect(
      toVoiceStatus({ provider: "openai", voiceId: "marin", realtimeModel: "gpt-realtime" }),
    ).toMatchObject({ realtime: true });
    expect(
      toVoiceStatus({ provider: "elevenlabs", voiceId: "v", realtimeModel: "gpt-realtime" }),
    ).not.toHaveProperty("realtime");
    expect(
      toVoiceStatus({ provider: "openai", voiceId: "marin", realtimeModel: "" }),
    ).not.toHaveProperty("realtime");
  });

  it("saves the provider's default model when turned on blank, and none when turned off", async () => {
    const tx = {
      userVoiceCredential: {
        findFirst: vi.fn().mockResolvedValue({
          id: "cred-1",
          userId: actor.userId,
          provider: "openai",
          secretId: "secret-1",
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
      },
    };
    const voiceDeps = {
      prisma: { $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => run(tx)) },
      secrets: {},
    } as unknown as VoiceDeps;

    const on = await updateVoiceRealtimeModel(voiceDeps, actor, {
      provider: "openai",
      realtimeModel: "",
    });
    expect(db.saveVoicePreference).toHaveBeenLastCalledWith(tx, expect.anything(), "cred-1", {
      realtimeModel: "gpt-realtime",
    });
    expect(on.realtimeModel).toBe("gpt-realtime");

    const off = await updateVoiceRealtimeModel(voiceDeps, actor, {
      provider: "openai",
      realtimeModel: null,
    });
    expect(db.saveVoicePreference).toHaveBeenLastCalledWith(tx, expect.anything(), "cred-1", {
      realtimeModel: null,
    });
    expect(off.realtimeModel).toBe("");
  });

  it("tells calls the stored realtime model, so they start realtime", async () => {
    await expect(effectiveVoiceStatus(deps(), actor)).resolves.toMatchObject({
      ready: true,
      realtime: true,
      realtimeModel: "gpt-realtime",
    });
    await expect(
      effectiveVoiceStatus(deps({ realtimeModel: null }), actor),
    ).resolves.not.toHaveProperty("realtime");
  });
});
