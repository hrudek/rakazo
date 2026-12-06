import { useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry, VoiceCredential } from "@rakazo/contracts";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { NativeSwitch } from "../native/native-switch";

/**
 * Turns realtime calls on or off for a connection whose provider has them, and picks the model.
 * Turning them on picks the provider's default model. Typing a model while they are off turns
 * them on with it; clearing the field while they are on goes back to the default.
 */
export function RealtimeCallSettings({
  entry,
  credential,
  target,
  onSaved,
}: {
  entry: VoiceCatalogEntry | undefined;
  credential: VoiceCredential | undefined;
  target: SettingsTarget;
  onSaved: (credential: VoiceCredential) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  // What this control saved last; the screen's copy of the connection updates on its next load.
  const [saved, setSaved] = useState<{ id: string; model: string } | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const saving = useSave({
    target,
    save: (realtimeModel: string | null, send) =>
      send("voice/setRealtimeModel", {
        scope: target.scope,
        provider: credential?.provider ?? "",
        realtimeModel,
      }),
    onSaved: (result) => {
      setSaved({ id: result.id, model: result.realtimeModel });
      setDraft(null);
      onSaved(result);
    },
  });
  if (!entry?.realtime || !credential) return null;
  const { defaultModel } = entry.realtime;
  const model = (saved?.id === credential.id ? saved.model : credential.realtimeModel) ?? "";
  const { pending } = saving;
  const error = saving.error ? errorText(saving.error, t`Could not save realtime calls`) : null;
  const save = (realtimeModel: string | null) => saving.run(realtimeModel);
  const commit = (typed: string) => {
    const next = typed.trim() || (model ? defaultModel : "");
    if (next && next !== model) save(next);
    else setDraft(null);
  };

  return (
    <>
      <View style={styles.group}>
        <View style={styles.groupRow}>
          <View style={styles.rowCopy}>
            <Text style={styles.cardTitle}>{t`Realtime calls`}</Text>
            <Text style={{ color: native.secondaryLabel, fontSize: 13, marginTop: 2 }}>
              {t`Talk without pauses and interrupt the bot anytime.`}
            </Text>
          </View>
          <NativeSwitch
            accessibilityLabel={t`Realtime calls`}
            value={model !== ""}
            disabled={pending}
            onValueChange={(next) => save(next ? defaultModel : null)}
          />
        </View>
      </View>
      <Text style={styles.fieldLabel}>{t`Realtime model`}</Text>
      <TextInput
        accessibilityLabel={t`Realtime model`}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        maxLength={64}
        value={draft ?? model}
        onChangeText={setDraft}
        onBlur={() => {
          if (draft !== null) commit(draft);
        }}
        onSubmitEditing={() => {
          if (draft !== null) commit(draft);
        }}
        placeholder={defaultModel}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.input}
      />
      {error ? <Text style={{ color: native.secondaryLabel, marginTop: 6 }}>{error}</Text> : null}
    </>
  );
}
