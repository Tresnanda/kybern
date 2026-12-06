import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";
import { ComposerOptions } from "../src/features/ComposerControls";
import { MODEL_SHEET_DETENT } from "../src/features/ModelSheet";
import { errorText, loadThread, useApp, useThread, useThreadLive } from "../src/state/runtime";
import { useLayout } from "../src/state/layout";
import { ErrorBanner, Page, T, Tap } from "../src/ui/primitives";

/**
 * The Agent & model sheet (`ModelSheet`). No header bar: the platform sheet's
 * grabber, drag and tap outside close it. VoiceOver closes it with the escape
 * gesture or the Done button it finds first; sighted readers never see it.
 */
export default function ComposerOptionsScreen() {
  const { threadId } = useLocalSearchParams<{ threadId?: string }>();
  const { regular } = useLayout();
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
          title: "",
          // A light picker on a phone: medium first, full when dragged or searched.
          // On tablet iOS centers a form sheet as a card; a full-height detent
          // fills the screen top-to-bottom so it reads as grounded, not floating.
          sheetAllowedDetents: regular ? [1] : [MODEL_SHEET_DETENT, 1],
          ...(Platform.OS === "ios" ? { headerShown: false } : null),
        }}
      />
      <View
        style={{ flex: 1, paddingTop: Platform.OS === "ios" ? 8 : 0 }}
        accessibilityActions={[{ name: "escape" }]}
        onAccessibilityEscape={() => router.back()}
      >
        {/* For VoiceOver and TalkBack: an explicit way out of a sheet without a header. */}
        <View style={{ position: "absolute", top: 0, end: 0, zIndex: 1, opacity: 0.02 }}>
          <Tap label="Done" hint="Closes the model sheet" feedback="none" onPress={() => router.back()}>
            <View />
          </Tap>
        </View>
        {threadId && !thread ? (
          <Page>
            <ErrorBanner error={error} />
            <T tone="secondary">Loading thread options…</T>
          </Page>
        ) : (
          <ComposerOptions thread={thread} />
        )}
      </View>
    </>
  );
}
