import { describe, expect, it } from "vitest";
import { checkRealtimeBridgeRequest, MAX_REALTIME_BRIDGE_TASK_CHARS } from "./realtime-bridge.js";

describe("checkRealtimeBridgeRequest", () => {
  it("passes a question or task through unchanged", () => {
    expect(checkRealtimeBridgeRequest({ task: " What's on today? ", kind: "question" })).toEqual({
      ok: true,
      kind: "question",
      task: "What's on today?",
    });
    expect(checkRealtimeBridgeRequest({ task: "Turn on the lights", kind: "task" })).toMatchObject({
      ok: true,
    });
  });

  it("never runs a delete, even when confirmed", () => {
    expect(
      checkRealtimeBridgeRequest({
        task: "Delete my notes",
        kind: "delete",
        confirmed: true,
        confirmation: "yes",
      }),
    ).toEqual({ ok: false, reason: "delete_refused" });
  });

  it.each([
    { kind: "message" },
    { kind: "purchase" },
    { kind: "message", confirmed: true },
    { kind: "purchase", confirmed: true, confirmation: "  " },
    { kind: "message", confirmed: "true", confirmation: "yes" },
  ])("holds a send or purchase without the caller's quoted yes: %j", (args) => {
    expect(checkRealtimeBridgeRequest({ task: "Email Sam the plan", ...args })).toEqual({
      ok: false,
      reason: "confirmation_required",
    });
  });

  it("hands a confirmed send to the bot with the caller's words", () => {
    const result = checkRealtimeBridgeRequest({
      task: "Email Sam the plan",
      kind: "message",
      confirmed: true,
      confirmation: "Ja, schick sie ab",
    });
    expect(result).toEqual({
      ok: true,
      kind: "message",
      task: 'Email Sam the plan\n\n(Confirmed on the call: "Ja, schick sie ab")',
    });
  });

  it.each([
    null,
    "task",
    {},
    { task: "x", kind: "launch" },
    { task: "", kind: "task" },
    { task: "x".repeat(MAX_REALTIME_BRIDGE_TASK_CHARS + 1), kind: "task" },
  ])("refuses malformed arguments: %j", (args) => {
    expect(checkRealtimeBridgeRequest(args)).toEqual({ ok: false, reason: "invalid" });
  });
});
