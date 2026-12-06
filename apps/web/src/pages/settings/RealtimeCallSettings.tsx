import { useLingui } from "@lingui/react/macro";
import type { SettingsScope, VoiceCatalogEntry, VoiceCredential } from "@rakazo/contracts";
import { Input } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { SettingsRow, SettingsSwitchRow } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";

/**
 * Turns realtime calls on or off for a connection whose provider has them, and picks the model.
 * Turning them on picks the provider's default model. Typing a model while they are off turns
 * them on with it; clearing the field while they are on goes back to the default.
 */
export function RealtimeCallSettings({
  entry,
  credential,
  scope,
}: {
  entry: VoiceCatalogEntry | undefined;
  credential: VoiceCredential | undefined;
  scope: SettingsScope;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const modelId = useId();
  // What this control saved last; the form's copy of the connection updates only on its refresh.
  const [saved, setSaved] = useState<{ id: string; model: string } | null>(null);
  const model =
    (saved && saved.id === credential?.id ? saved.model : credential?.realtimeModel) ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const scoped = { input: { scope } };
  const save = useSave({
    save: (realtimeModel: string | null, client) =>
      client.voice.setRealtimeModel({ scope, provider: credential?.provider ?? "", realtimeModel }),
    stale: [queries.voice.status.queryKey(scoped), queries.voice.credentials.queryKey(scoped)],
    onSaved: (result) => {
      setSaved({ id: result.id, model: result.realtimeModel });
      setDraft(null);
    },
    failed: t`Could not save realtime calls`,
  });
  if (!entry?.realtime || !credential) return null;
  const { defaultModel } = entry.realtime;
  const commit = (typed: string) => {
    const next = typed.trim() || (model ? defaultModel : "");
    if (next && next !== model) save.run(next);
    else setDraft(null);
  };

  return (
    <>
      <SettingsSwitchRow
        label={t`Realtime calls`}
        description={t`Talk without pauses and interrupt the bot anytime.`}
        checked={model !== ""}
        disabled={save.pending}
        onCheckedChange={(checked) => save.run(checked ? defaultModel : null)}
      />
      <SettingsRow
        label={t`Realtime model`}
        labelFor={modelId}
        control={
          <Input
            id={modelId}
            className="w-56"
            value={draft ?? model}
            placeholder={defaultModel}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            disabled={save.pending}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              if (draft !== null) commit(draft);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.currentTarget.blur();
            }}
          />
        }
      />
    </>
  );
}
