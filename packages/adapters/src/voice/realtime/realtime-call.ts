import { ClientError } from "@rakazo/core";
import { knownVoiceProvider } from "../voice-providers.js";
import { askBotTool } from "./ask-bot.tool-definition.js";
import { realtimeCallInstructions } from "./realtime-call.prompt.js";

const REALTIME_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export class RealtimeModelInvalidError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Enter a model id such as gpt-realtime.", "REALTIME_MODEL_INVALID");
    this.name = "RealtimeModelInvalidError";
  }
}

/** The provider's realtime calls, when this build has them. */
export function realtimeVoiceSupport(provider: string) {
  return knownVoiceProvider(provider)?.realtime;
}

/**
 * The realtime model to save for a connection: null turns realtime calls off, blank picks the
 * provider's default, anything else must look like a model id.
 */
export function realtimeModelValue(provider: string, input: string | null): string | null {
  if (input === null) return null;
  const support = realtimeVoiceSupport(provider);
  if (!support) throw new RealtimeModelInvalidError();
  const model = input.trim() || support.defaultModel;
  if (!REALTIME_MODEL_ID.test(model)) throw new RealtimeModelInvalidError();
  return model;
}

/** A short-lived secret the browser opens one realtime call with, configured for this bot. */
export async function mintRealtimeCall(input: {
  provider: string;
  apiKey: string;
  model: string;
  voice?: string;
  bot: { name: string; description?: string };
  language?: string;
  signal?: AbortSignal;
}) {
  const support = realtimeVoiceSupport(input.provider);
  if (!support) throw new Error(`Voice provider "${input.provider}" has no realtime calls.`);
  const secret = await support.mintClientSecret(
    input.apiKey,
    {
      model: input.model,
      voice: input.voice,
      language: input.language,
      instructions: realtimeCallInstructions({
        botName: input.bot.name,
        botDescription: input.bot.description,
        language: input.language,
      }),
      tools: [askBotTool(input.bot.name)],
    },
    input.signal,
  );
  return { ...secret, callsUrl: support.callsUrl, model: input.model };
}
