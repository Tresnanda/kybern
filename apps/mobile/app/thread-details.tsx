import { useLocalSearchParams } from "expo-router";
import { ThreadDetails } from "../src/features/ThreadDetails";
import { useApp, useThread } from "../src/state/runtime";
import { FitSheet } from "../src/ui/glass/PageChrome";
import { T } from "../src/ui/primitives";

/**
 * Thread details, opened from the thread's title pill (and "Rename…" in its "…"
 * menu, with `rename=1`). A sheet sized to its content (`FitSheet`): register it
 * in `_layout.tsx` with `smallSheet`.
 */
export default function ThreadDetailsScreen() {
  const { threadId, rename } = useLocalSearchParams<{ threadId?: string; rename?: string }>();
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  return (
    <FitSheet title="Thread details" doneLabel="Close thread details">
      {thread ? <ThreadDetails thread={thread} rename={rename === "1"} /> : <T tone="secondary">Loading the thread…</T>}
    </FitSheet>
  );
}
