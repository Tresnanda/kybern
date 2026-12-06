// An inline visual full screen (Expand under it). The page loads on a fresh frame ticket and scrolls
// like a page; the inline copy stands down while this screen is in front, so the visual is live
// once. A visual that asks keeps its answer bar here.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AnswerBar, openVisualPage, useVisualAnswerApproval, visualTheme, VisualWebView, type VisualBlock, type VisualDraft, type VisualMessage } from "../src/features/Visual";
import type { OwnedPage } from "../src/state/machineRequests";
import { errorText, useThreadValue } from "../src/state/runtime";
import type { ThreadState } from "../src/state/transcript";
import { DonePill } from "../src/ui/glass";
import { haptics } from "../src/ui/haptics";
import { ErrorBanner, T } from "../src/ui/primitives";
import { space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

export default function VisualScreen() {
  const { threadId = "", visualId = "" } = useLocalSearchParams<{ threadId: string; visualId: string }>();
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const block = useThreadValue(
    threadId,
    useCallback(
      (snapshot: ThreadState) =>
        (snapshot.blocks.find((b) => b.kind === "visual" && b.id === visualId) as VisualBlock | undefined) ?? null,
      [visualId],
    ),
  );
  const approval = useVisualAnswerApproval(threadId, visualId);
  const theme = useMemo(() => visualTheme(colors, dark), [colors, dark]);
  const [page, setPage] = useState<OwnedPage | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<VisualDraft | null>(null);
  const known = !!block;
  const lockKey = block?.answer?.status ?? "";
  useEffect(() => {
    if (!block) return;
    let alive = true;
    let opened: OwnedPage | null = null;
    setError("");
    openVisualPage(threadId, block, theme)
      .then((next) => {
        if (!alive) return next.close();
        opened = next;
        setPage(next);
      })
      .catch((e) => alive && setError(errorText(e, "open the visual")));
    return () => {
      alive = false;
      opened?.close();
      setPage(null);
      setLoaded(false);
    };
    // `block` changes identity with every projection; what the page shows follows `lockKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, threadId, visualId, theme, lockKey, attempt]);
  const onMessage = useCallback((message: VisualMessage) => {
    if (message.kind !== "draft") return;
    setDraft(message.draft);
    if (message.draft) haptics.select();
  }, []);
  const close = <DonePill label="Close the visual" onPress={() => router.back()} />;
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ title: block?.visual.title ?? "Visual", headerRight: () => close }} />
      {!block ? (
        <View style={{ padding: space.lg }}>
          <T tone="secondary">This visual is no longer in the conversation. Close this and scroll to it again.</T>
        </View>
      ) : (
        <>
          <View style={{ flex: 1, paddingHorizontal: space.lg }}>
            {page && (
              <VisualWebView
                uri={page.url}
                full
                title={block.visual.title}
                onMessage={onMessage}
                onLoadEnd={() => setLoaded(true)}
                onFailed={() => setError("The visual didn't load. Try again.")}
              />
            )}
            {!loaded && !error && (
              <View pointerEvents="none" style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center" }}>
                <Working label="Opening the visual" />
              </View>
            )}
          </View>
          <View style={{ paddingHorizontal: space.lg, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
            <ErrorBanner error={error} onRetry={() => setAttempt((n) => n + 1)} />
            {approval && <AnswerBar approval={approval} draft={draft} live={!!page && loaded} onOpen={() => setAttempt((n) => n + 1)} />}
          </View>
        </>
      )}
    </View>
  );
}
