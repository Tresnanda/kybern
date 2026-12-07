// Rename a machine for the whole network (`network.rename`, asked of a member). A short sheet: one field.
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { MACHINES_COPY } from "../src/machines/settingsModel";
import { renameMachine } from "../src/state/machineActions";
import { haptics } from "../src/ui/haptics";
import { Button, ErrorBanner, Field } from "../src/ui/primitives";
import { FitSheet } from "../src/ui/glass/PageChrome";

export default function MachineRename() {
  const { id = "", name: current = "" } = useLocalSearchParams<{ id: string; name?: string }>();
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trimmed = name.trim();
  const ready = !!trimmed && trimmed !== current.trim() && !busy;
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      await renameMachine(id, trimmed);
      haptics.success();
      router.back();
    } catch {
      setError(MACHINES_COPY.renameError);
      setBusy(false);
    }
  };
  return (
    <FitSheet title={MACHINES_COPY.renameTitle} done="Cancel" doneLabel="Cancel renaming">
      <View style={{ gap: 16 }}>
        <Field
          label={MACHINES_COPY.renameField}
          placeholder={MACHINES_COPY.renamePlaceholder}
          value={name}
          onChangeText={setName}
          autoFocus
          autoCorrect={false}
          maxLength={64}
          returnKeyType="done"
          onSubmitEditing={() => void save()}
        />
        <ErrorBanner error={error} />
        <Button role="prominent" busy={busy} disabled={!ready} onPress={() => void save()}>
          {MACHINES_COPY.renameAction}
        </Button>
      </View>
    </FitSheet>
  );
}
