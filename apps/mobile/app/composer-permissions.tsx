import { useLocalSearchParams } from "expo-router";
import { ComposerPermissions } from "../src/features/ComposerControls";
import { useApp, useThread } from "../src/state/runtime";
import { Page } from "../src/ui/primitives";
import { SheetChrome, SheetTitle } from "../src/ui/glass/PageChrome";

/** The permission choice, opened from the composer's shield. */
export default function ComposerPermissionsScreen() {
  const { threadId } = useLocalSearchParams<{ threadId?: string }>();
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  return (
    <>
      <SheetChrome title="Permissions" doneLabel="Close permissions" />
      <Page>
        <SheetTitle title="Permissions" />
        <ComposerPermissions thread={thread} />
      </Page>
    </>
  );
}
