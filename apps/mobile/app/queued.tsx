// Queued messages for a running thread, on their own page.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { QueuedPrompts } from "../src/features/QueuedPrompts";
import { useApp } from "../src/state/runtime";
import { Page, T } from "../src/ui/primitives";

export default function QueuedSheet() {
  const { threadId = "" } = useLocalSearchParams<{ threadId: string }>();
  const app = useApp();
  const items = app.queue.filter((item) => item.thread_id === threadId);
  // The queue drained (the turn picked them up): nothing left to show.
  useEffect(() => {
    if (!items.length && router.canGoBack()) router.back();
  }, [items.length]);
  return (
    <Page>
      <QueuedPrompts items={items} inline={false} />
      <T variant="caption" tone="secondary" style={{ marginTop: 12 }}>
        These send in order when the current turn ends.
      </T>
    </Page>
  );
}
