import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import type { Track } from "../../state/appFile";
import { updateCheckProblem } from "../../state/problems";
import { checkForUpdates, chooseTrack, useAppUpdates, useRestartReady } from "../../state/useAppUpdates";
import { confirm } from "../../ui/Alert";
import { ListRow } from "../../ui/List";
import { Button, ErrorBanner } from "../../ui/primitives";
import { Segmented } from "../../ui/Segmented";
import { space } from "../../ui/theme";
import { downloadApp } from "../AppFile";
import { Section } from "./common";

export const appVersion = () =>
  Constants.expoConfig?.version ?? Constants.nativeAppVersion ?? "";

const TRACKS: { value: Track; label: string }[] = [
  { value: "stable", label: "Stable" },
  { value: "dev", label: "Dev" },
];

export function AppUpdatesSettings() {
  const { isChecking, isDownloading } = Updates.useUpdates();
  const { track, newer, ahead, checking, checked, error } = useAppUpdates();
  const restartReady = useRestartReady();
  const { fontScale } = useWindowDimensions();
  const [restartError, setRestartError] = useState("");
  const restart = () =>
    confirm({
      title: "Restart to update?",
      message: "Finish or copy any unsent message first. Work on your computer will continue.",
      confirm: "Restart",
      destructive: false,
      onConfirm: () => {
        void Updates.reloadAsync().catch(() =>
          setRestartError("Unable to restart. Close and reopen Kybern to apply the update."),
        );
      },
    });
  const status = !Updates.isEnabled
    ? "Release builds only"
    : newer
      ? "New version ready"
      : isDownloading
        ? "Downloading…"
        : checking || isChecking
          ? "Checking…"
          : restartReady
            ? "Update ready"
            : checked
              ? "Up to date"
              : undefined;
  return (
    <>
      <Section
        title="Kybern on this phone"
        first
        footer={
          !Updates.isEnabled
            ? "App updates are available in an installed Kybern release build."
            : newer
              ? undefined
              : ahead
                ? "Stable takes over once it is newer than this version."
                : "Updates download in the background when Kybern starts and apply the next time you open it."
        }
      >
        <ListRow title="Version" value={appVersion()} />
        {status ? <ListRow title="Status" value={status} /> : null}
        {track ? (
          <ListRow
            title="Update track"
            titleLines={2}
            trailing={
              <View style={{ width: 148 * Math.min(fontScale, 1.35) }}>
                <Segmented compact label="Update track" options={TRACKS} value={track} onChange={(next) => void chooseTrack(next)} />
              </View>
            }
          />
        ) : null}
      </Section>
      {Updates.isEnabled ? (
        <View style={{ marginTop: space.xl }}>
          {newer ? (
            <Button role="prominent" icon="arrow.down.circle" onPress={() => downloadApp(newer.url)}>
              Download
            </Button>
          ) : restartReady && !checking ? (
            <Button role="prominent" icon="arrow.clockwise" onPress={restart}>
              Restart to update
            </Button>
          ) : (
            <Button
              icon="arrow.clockwise"
              busy={checking || isChecking || isDownloading}
              onPress={() => void checkForUpdates()}
            >
              Check for updates
            </Button>
          )}
        </View>
      ) : null}
      <ErrorBanner error={restartError} />
      <ErrorBanner error={error && !newer && !restartReady ? updateCheckProblem(error) : null} onRetry={() => void checkForUpdates()} />
    </>
  );
}
