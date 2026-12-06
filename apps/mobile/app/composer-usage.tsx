import { useLocalSearchParams } from "expo-router";
import { ComposerUsage } from "../src/features/ComposerControls";
import { useApp, useThread } from "../src/state/runtime";
import { Page, T } from "../src/ui/primitives";
import { SheetChrome, SheetTitle } from "../src/ui/glass/PageChrome";

/** Usage, opened from the composer's context ring. */
export default function ComposerUsageScreen() {
  const { threadId } = useLocalSearchParams<{ threadId?: string }>();
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  return (
    <>
      <SheetChrome title="Usage" doneLabel="Close usage" />
      <Page>
        <SheetTitle title="Usage" />
        {thread ? <ComposerUsage thread={thread} /> : <T tone="secondary">Loading usage…</T>}
      </Page>
    </>
  );
}
