import { ORPCError } from "@orpc/server";
import { mintRealtimeCall, NoVoiceConfigured, realtimeModelValue } from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceCredential } from "@rakazo/contracts";
import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  IsolationError,
  lockSpaceSettings,
  newestVoiceCredentialOrder,
  Prisma,
  runAsTenant,
  saveVoicePreference,
  voicePreferenceTarget,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import { hasCredentialVoiceConsent } from "../voice/credential-consent.js";
import { optionalString, parseVoiceRequestBody } from "../voice/http-audio-input.js";
import { voiceHttpError } from "../voice/http-errors.js";
import type { VoiceDeps } from "./voice.js";
import { loadDefaultVoiceCredential, toVoiceCredential, withVoiceConnection } from "./voice.js";

const MAX_REALTIME_REQUEST_BYTES = 4 * 1024;

const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i;

/**
 * Opens a realtime call with the caller's default voice connection: the server mints a
 * short-lived client secret with the session already configured, and the browser connects to the
 * provider with it. The connection's key never leaves the server.
 */
export async function startRealtimeCall(
  deps: VoiceDeps,
  actor: Actor,
  input: { botId: string; language?: string; signal?: AbortSignal },
) {
  const started = performance.now();
  if (!input.botId || input.botId.includes("\u0000")) throw new IsolationError();
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: actor.spaceId, archivedAt: null },
    select: { name: true, description: true, voiceId: true },
  });
  if (!bot) throw new IsolationError();
  const loaded = await loadDefaultVoiceCredential(deps, actor, undefined, input.signal);
  // Operator-funded voice is priced per clip, so realtime runs only on the caller's own key.
  const realtimeModel =
    loaded && !loaded.deployment && "realtimeModel" in loaded.cred ? loaded.cred.realtimeModel : "";
  if (!loaded || !realtimeModel) throw new NoVoiceConfigured("key");
  if (
    !(await hasCredentialVoiceConsent(
      deps.prisma,
      actor,
      loaded.cred.provider,
      loaded.apiKey,
      "transcribe",
    ))
  ) {
    throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, "AI_CONSENT_REQUIRED");
  }
  const language = input.language && LANGUAGE_TAG.test(input.language) ? input.language : undefined;
  const call = await withVoiceConnection(loaded.cred.provider, loaded.linked, () =>
    mintRealtimeCall({
      provider: loaded.cred.provider,
      apiKey: loaded.apiKey,
      model: realtimeModel,
      voice: bot.voiceId || loaded.cred.voiceId,
      bot: { name: bot.name, description: bot.description },
      language,
      signal: input.signal,
    }),
  );
  getLogger().info("realtime call started", {
    provider: loaded.cred.provider,
    model: call.model,
    "mint.ms": Math.round(performance.now() - started),
  });
  return {
    clientSecret: call.clientSecret,
    expiresAt: call.expiresAt,
    callsUrl: call.callsUrl,
    model: call.model,
  };
}

/** Durations a realtime call measures on the device, in milliseconds unless named otherwise. */
const METRIC_FIELDS = [
  "connectMs",
  "mintMs",
  "turnMs",
  "bargeInMs",
  "bridgeMs",
  "durationSeconds",
  "turns",
  "bargeIns",
  "bridgesStarted",
  "bridges",
] as const;
const METRIC_KINDS = new Set([
  "connect",
  "turn",
  "barge_in",
  "bridge_start",
  "bridge",
  "call_end",
  "error",
]);
const MAX_METRIC = 24 * 60 * 60 * 1000;

/**
 * One structured log line per measurement. Only known numeric fields and short codes pass, so
 * nothing the call said, and no secret, reaches the logs.
 */
export function realtimeCallMetric(body: unknown): Record<string, string | number> | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  if (typeof raw.kind !== "string" || !METRIC_KINDS.has(raw.kind)) return null;
  const line: Record<string, string | number> = { kind: raw.kind };
  for (const field of METRIC_FIELDS) {
    const value = raw[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_METRIC) {
      line[field] = Math.round(value);
    }
  }
  for (const field of ["model", "code"] as const) {
    const value = raw[field];
    if (typeof value === "string" && /^[\w.-]{1,64}$/.test(value)) line[field] = value;
  }
  return line;
}

/** Turns realtime calls on with a model, or off with null, for the provider's connection. */
export async function updateVoiceRealtimeModel(
  deps: VoiceDeps,
  actor: Actor,
  input: { provider: string; realtimeModel: string | null; scope?: SettingsScope },
): Promise<VoiceCredential> {
  const realtimeModel = realtimeModelValue(input.provider, input.realtimeModel);
  return withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const found = await tx.userVoiceCredential.findFirst({
          where: { userId: actor.userId, provider: input.provider },
          orderBy: newestVoiceCredentialOrder,
        });
        if (!found) {
          throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
        }
        await lockSpaceSettings(tx, actor);
        const target = await voicePreferenceTarget(tx, actor, input.scope);
        const saved = await saveVoicePreference(tx, target, found.id, { realtimeModel });
        return toVoiceCredential({
          ...found,
          isDefault: saved.isDefault,
          voiceId: saved.voiceId,
          speechModel: saved.speechModel,
          realtimeModel: saved.realtimeModel,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/** A call sends a few metrics a turn; more than this a minute is not a call. Per process. */
export const MAX_METRICS_PER_MINUTE = 120;
const metricWindows = new Map<string, { startedAt: number; count: number }>();

export function metricsAllowed(userId: string, now = Date.now()): boolean {
  const window = metricWindows.get(userId);
  if (!window || now - window.startedAt >= 60_000) {
    // Old windows only matter for the minute they cover.
    if (metricWindows.size > 10_000) metricWindows.clear();
    metricWindows.set(userId, { startedAt: now, count: 1 });
    return true;
  }
  window.count += 1;
  return window.count <= MAX_METRICS_PER_MINUTE;
}

/** Realtime call routes, under the origin check `mountVoiceHttpRoutes` puts on `/api/voice/*`. */
export function mountRealtimeCallRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
) {
  app.post("/api/voice/realtime/session", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_REALTIME_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const body = parseVoiceRequestBody(raw);
    try {
      const call = await runAsTenant(actor, () =>
        startRealtimeCall(deps, actor, {
          botId: optionalString(body.botId) ?? "",
          language: optionalString(body.language)?.slice(0, 35),
          signal: c.req.raw.signal,
        }),
      );
      c.header("cache-control", "no-store");
      return c.json(call);
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });

  app.post("/api/voice/realtime/metrics", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    if (!metricsAllowed(actor.userId)) return c.json({ error: "Too many metrics." }, 429);
    const raw = await readBoundedBody(c.req.raw, MAX_REALTIME_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const metric = realtimeCallMetric(parseVoiceRequestBody(raw));
    if (!metric) return c.json({ error: "Unknown metric." }, 400);
    getLogger().info("realtime call metric", metric);
    return c.body(null, 204);
  });
}
