import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useTheme } from "../src/ui/theme";
import { ComposerOptions, type ComposerSection } from "../src/features/ComposerControls";
import { errorText, loadThread, useApp, useThread, useThreadLive } from "../src/state/runtime";
import { useLayout } from "../src/state/layout";
import { ErrorBanner, Page, T } from "../src/ui/primitives";
import { DonePill } from "../src/ui/glass";

/**
 * The Agent & model sheet. One title for every section: the segmented control
 * inside switches Model, Permissions and Usage in place (no navigation, no motion
 * beyond its thumb), so the sheet keeps its size while you switch.
 */
export default function ComposerOptionsScreen() {
  const { threadId, section: requested } = useLocalSearchParams<{
    threadId?: string;
    section?: string;
  }>();
  const { colors } = useTheme();
  const { regular } = useLayout();
  const section: ComposerSection =
    requested === "permissions" || (requested === "usage" && threadId) ? requested : "model";
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const live = useThreadLive(threadId);
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  const [error, setError] = useState("");
  useEffect(() => {
    if (threadId && !snapshot.loaded && live)
      void loadThread(threadId).catch((e) => setError(errorText(e, "load the thread options")));
  }, [threadId, snapshot.loaded, live]);
  return (
    <>
      <Stack.Screen
        options={{
          title: "Agent & model",
          // On tablet iOS centers a form sheet as a card; a full-height detent
          // fills the screen top-to-bottom so it reads as grounded, not floating.
          sheetAllowedDetents: regular ? [1] : [0.75, 1],
          headerTransparent: false,
          headerStyle: { backgroundColor: colors.background },
          headerRight: () => (
            <DonePill label="Close composer options" onPress={() => router.back()} />
          ),
        }}
      />
      {threadId && !thread ? (
        <Page>
          <ErrorBanner error={error} />
          <T tone="secondary">Loading thread options…</T>
        </Page>
      ) : (
        <ComposerOptions
          thread={thread}
          section={section}
          onSection={(next) => router.setParams({ section: next })}
        />
      )}
    </>
  );
}
