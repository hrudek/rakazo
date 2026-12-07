/** The function a realtime call model calls to hand work to the bot being called. */
export const REALTIME_BRIDGE_TOOL = "ask_bot";

/** What a realtime call hands to the bot it called, as the call model declares it. */
export const REALTIME_BRIDGE_KINDS = ["question", "task", "message", "purchase", "delete"] as const;
export type RealtimeBridgeKind = (typeof REALTIME_BRIDGE_KINDS)[number];

/** Kinds that act for the caller outside the call: they run only after the caller said yes. */
const NEEDS_SPOKEN_YES: ReadonlySet<RealtimeBridgeKind> = new Set(["message", "purchase"]);

export const MAX_REALTIME_BRIDGE_TASK_CHARS = 4000;

export type RealtimeBridgeRequest =
  | { ok: true; task: string; kind: RealtimeBridgeKind }
  | { ok: false; reason: "invalid" | "delete_refused" | "confirmation_required" };

export function parseRealtimeBridgeArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Checks a handoff the call model asked for before the bot runs it. The model can be wrong or
 * steered, so a send or purchase needs the caller's own yes quoted back, and deleting never runs
 * from a call. The bot's run still applies every approval the space sets on top of this.
 */
export function checkRealtimeBridgeRequest(raw: unknown): RealtimeBridgeRequest {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "invalid" };
  const args = raw as Record<string, unknown>;
  const task = typeof args.task === "string" ? args.task.trim() : "";
  const kind = REALTIME_BRIDGE_KINDS.find((candidate) => candidate === args.kind);
  if (!task || task.length > MAX_REALTIME_BRIDGE_TASK_CHARS || !kind) {
    return { ok: false, reason: "invalid" };
  }
  if (kind === "delete") return { ok: false, reason: "delete_refused" };
  if (NEEDS_SPOKEN_YES.has(kind)) {
    const quote = typeof args.confirmation === "string" ? args.confirmation.trim() : "";
    if (args.confirmed !== true || !quote) return { ok: false, reason: "confirmation_required" };
    return { ok: true, kind, task: `${task}\n\n(Confirmed on the call: "${quote.slice(0, 200)}")` };
  }
  return { ok: true, kind, task };
}
