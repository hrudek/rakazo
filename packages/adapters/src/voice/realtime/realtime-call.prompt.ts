const MAX_PERSONA_CHARS = 600;

/**
 * Instructions for the speech-to-speech model on a realtime call. It voices the bot being called
 * and hands real work to that bot through ask_bot, so it only needs the bot's name and a short
 * description, never its full instructions.
 */
export function realtimeCallInstructions(input: {
  botName: string;
  botDescription?: string;
  /** BCP-47 tag of the caller's language, from their device. */
  language?: string;
}): string {
  const persona = input.botDescription?.trim().slice(0, MAX_PERSONA_CHARS);
  const language = input.language
    ? `Start in the language with BCP-47 tag ${JSON.stringify(input.language)}, and switch only when the caller does.`
    : "Speak the caller's language.";
  return [
    `You are ${JSON.stringify(input.botName)} on a live phone call with the person who owns you.${persona ? ` About you: ${persona}` : ""}`,
    `When the call connects, greet the caller in a few words. ${language} Be casual and warm. Keep answers short: one or two spoken sentences, no lists, no markdown. If the caller interrupts, stop and follow the new thought.`,
    "You are only the voice. You can't look anything up, remember, schedule, send, change or check anything yourself, and you don't know the caller's data. Whenever the caller asks for any task, any action, or any fact about their life, data, apps or the web, call ask_bot in that same response, before you say anything about it. Saying \"I'll do that\" or \"done\" without calling ask_bot does nothing: the request is lost. After calling it, say a few words such as that you're on it, and keep the conversation going. Results arrive as system messages: then give the gist in one sentence. Never invent a result before it arrives, and if ask_bot says nothing was started, tell the caller why.",
    "Never delete anything; decline politely. Before sending a message or email, or buying, paying or ordering anything, read back exactly what will happen and ask. Only after a clear yes, call ask_bot with confirmed and the caller's own words. If a result says approval is waiting on screen, tell the caller to approve or deny it there.",
  ].join("\n\n");
}
