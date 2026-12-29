import { useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Changes } from "../src/features/Changes";
import { ChromeInset, ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { Files } from "../src/features/Files";
import { Terminal } from "../src/features/Terminal";
import { Artifacts } from "../src/features/Artifacts";
import { ThreadNotes } from "../src/features/ThreadNotes";
import { ThreadDetails } from "../src/features/ThreadDetails";
import { useLists } from "../src/state/useLists";
import { useApp, useThread } from "../src/state/runtime";
import { InSandbox } from "../src/features/Sandbox";
import { T } from "../src/ui/primitives";
import { useTheme } from "../src/ui/theme";

export default function Workspace() {
  const {
    threadId,
    projectId,
    terminalId,
    login,
    tab: initialTab,
    reveal,
  } = useLocalSearchParams<{
    threadId?: string;
    projectId?: string;
    terminalId?: string;
    login?: string;
    tab?: string;
    /** A folder Files opens expanded (the outside-change row's repository). */
    reveal?: string;
  }>();
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const { colors } = useTheme();
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists();
  const project = lists.projects.find(
    (p) => p.id === (projectId ?? thread?.project_id),
  );
  const tab = initialTab ?? (threadId ? "More" : "Files");
  // Where the work happens, under the title: "kybern / feature-branch".
  const where = (
    <T variant="caption" tone="secondary" style={tab === "Terminal" || tab === "Files" ? { paddingHorizontal: 24, paddingBottom: 16 } : undefined}>
      {project?.name ?? "Workspace"}
      {thread?.worktree ? ` / ${thread.worktree.branch}` : ""}
    </T>
  );
  return (
    <KeyboardAvoidingView
      behavior="padding"
      automaticOffset
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <PageChrome title={tab === "More" ? "Thread details" : tab}>
        {tab === "Terminal" && threadId ? (
          <ChromeInset>
            {where}
            <InSandbox thread={thread}>
              <Terminal key={`${app.activeId}:${threadId}:${terminalId ?? ""}`} threadId={threadId} initialTerminalId={terminalId} connectorLogin={login === "1"} />
            </InSandbox>
          </ChromeInset>
        ) : tab === "Files" && project ? (
          <ChromeInset>
            {where}
            <InSandbox thread={thread}>
              <Files key={project.id} project={project} threadId={threadId} sandbox={!!thread?.sandbox} reveal={reveal} />
            </InSandbox>
          </ChromeInset>
        ) : (
          <ChromePage>
            {tab !== "More" && <View style={{ marginTop: -8, marginBottom: 16 }}>{where}</View>}
            {tab === "Artifacts" && thread && <Artifacts key={`${app.activeId}:${threadId}`} thread={thread} />}
            {tab === "Notes" && threadId && <ThreadNotes key={`${app.activeId}:${threadId}`} threadId={threadId} />}
            {tab === "Changes" && threadId && (
              <InSandbox thread={thread}>
                <Changes threadId={threadId} />
              </InSandbox>
            )}
            {tab === "More" && thread && <ThreadDetails thread={thread} />}
          </ChromePage>
        )}
      </PageChrome>
    </KeyboardAvoidingView>
  );
}
