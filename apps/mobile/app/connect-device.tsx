// One device on the Kybern Connect account, and the way to take it off.
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { confirmRemoval } from "../src/features/connect/ConnectCards";
import { lastSeenText } from "../src/machines/labels";
import { connectProblemFor, useConnectDirectory } from "../src/state/connectAccount";
import { removeFromAccount } from "../src/state/connectStatus";
import type { ProblemModel } from "../src/state/problems";
import { FitSheet, goBack } from "../src/ui/glass/PageChrome";
import { haptics } from "../src/ui/haptics";
import { InsetGroup, ListRow } from "../src/ui/List";
import { ErrorBanner } from "../src/ui/primitives";

export default function ConnectDevice() {
  const { id = "" } = useLocalSearchParams<{ id: string }>();
  const found = useConnectDirectory()?.devices.find((device) => device.id === id);
  // Removed elsewhere, or a moment ago here: the sheet keeps what it says while it closes.
  const [device] = useState(found);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemModel | null>(null);
  if (!device) return <FitSheet title="Device" doneLabel="Close">{null}</FitSheet>;
  const remove = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await removeFromAccount("device", device.id);
      haptics.commit();
      goBack();
    } catch (error) {
      setProblem(connectProblemFor(error, "account"));
      setBusy(false);
    }
  };
  return (
    <FitSheet title={device.name} doneLabel="Close">
      <View style={{ gap: 8 }}>
        <ErrorBanner error={problem} onRetry={() => void remove()} />
        <InsetGroup>
          <ListRow title="Last active" value={lastSeenText(Date.parse(device.last_active_at))} />
          <ListRow title="Added" value={new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(Date.parse(device.added_at))} />
          <ListRow title="Remove device" leading="trash" destructive disabled={busy} onPress={() => confirmRemoval("device", device.name, () => void remove())} />
        </InsetGroup>
      </View>
    </FitSheet>
  );
}
