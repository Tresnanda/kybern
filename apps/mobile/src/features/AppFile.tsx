// A new version of the Android app: the browser downloads it, and Android installs it.
import { Linking, View } from "react-native";
import { downloadProblem } from "../state/problems";
import { skipAppFile, useAppUpdates } from "../state/useAppUpdates";
import { showProblemToast } from "../ui/Problem";
import { space } from "../ui/theme";
import { Choice } from "./connect/ConnectCards";
import { RequestCardShell, RequestHeader } from "./RequestCards";

export function downloadApp(url: string) {
  Linking.openURL(url).catch((error) => showProblemToast(downloadProblem(error), () => downloadApp(url)));
}

/** Home's notice, until the person says "Not now" to this version. */
export function AppFileCard() {
  const { newer, notNow } = useAppUpdates();
  if (!newer || newer.versionCode <= notNow) return null;
  return (
    <View style={{ marginBottom: space.xl }}>
      <RequestCardShell live={false}>
        <RequestHeader title="New version of Kybern" />
        <Choice quiet={{ title: "Not now", onPress: skipAppFile }} main={{ title: "Download", onPress: () => downloadApp(newer.url) }} />
      </RequestCardShell>
    </View>
  );
}
