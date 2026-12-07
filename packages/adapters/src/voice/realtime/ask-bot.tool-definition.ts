import {
  MAX_REALTIME_BRIDGE_TASK_CHARS,
  REALTIME_BRIDGE_KINDS,
  REALTIME_BRIDGE_TOOL,
} from "@rakazo/core";
import { z } from "zod";

const askBotArgs = z.object({
  task: z
    .string()
    .max(MAX_REALTIME_BRIDGE_TASK_CHARS)
    .describe("The whole request in the caller's words, with every detail from the call"),
  kind: z
    .enum(REALTIME_BRIDGE_KINDS)
    .describe(
      "question: look something up. task: change something. message: send a message or email. purchase: buy, pay or order. delete: remove anything",
    ),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      "For message and purchase: true only after the caller said yes to what you read back",
    ),
  confirmation: z
    .string()
    .max(200)
    .optional()
    .describe("For message and purchase: the caller's exact words of confirmation"),
});

/** The one function a realtime call model gets: a turn of the bot being called. */
export function askBotTool(botName: string) {
  return {
    type: "function" as const,
    name: REALTIME_BRIDGE_TOOL,
    description: `Hand a request to ${botName}, who has the caller's tools, apps and memory. Call it for every task, action or question about the caller's data, apps or the web: you can't do any of that yourself, and nothing happens unless you call this. It returns {"status":"started"} at once and the result arrives later as a system message, so tell the caller you're on it and keep talking. Never ask it to delete anything. Before a message or purchase, read the exact content back, wait for a clear yes, then call it with confirmed and the caller's words.`,
    parameters: z.toJSONSchema(askBotArgs, { io: "input" }),
  };
}
