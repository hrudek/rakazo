import { voiceCatalogEntry } from "@rakazo/adapters";
import type { VoiceStatus } from "@rakazo/contracts";

/** What a voice connection lets calls do, as the client reads it before calling. */
type VoiceStatusRow = { provider: string; voiceId: string; realtimeModel?: string | null };
export function toVoiceStatus(cred: VoiceStatusRow | null): VoiceStatus {
  const entry = cred ? voiceCatalogEntry(cred.provider) : undefined;
  return {
    configured: Boolean(cred),
    ready: Boolean(cred?.voiceId),
    transcribe: Boolean(entry?.transcribe && cred),
    provider: cred?.provider ?? null,
    voiceId: cred?.voiceId ?? "",
    ...(entry?.realtime && cred?.realtimeModel
      ? { realtime: true, realtimeModel: cred.realtimeModel }
      : {}),
  };
}
