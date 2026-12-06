import { isChildThread } from "../../../packages/kybern-client/src/subagents";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Alert } from "../src/ui/Alert";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { TaskRow } from "../src/features/Tasks";
import { Changes } from "../src/features/Changes";
import { ChromeInset, ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { Files } from "../src/features/Files";
import { Terminal } from "../src/features/Terminal";
import { Artifacts } from "../src/features/Artifacts";
import { ThreadNotes } from "../src/features/ThreadNotes";
import { showArchivedToast } from "../src/features/threadActions";
import { showToast } from "../src/ui/Toast";
import { useLists } from "../src/state/useLists";
import { type Checkpoint, type RuntimeTask } from "../src/state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  threadMachine,
  useApp,
  useThread,
  useThreadLive,
} from "../src/state/runtime";
import {
  Button,
  ErrorBanner,
  Field,
  Group,
  Row,
  T,
} from "../src/ui/primitives";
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
  // Checkpoints, renames and workspace actions go to the thread's own machine (#245).
  const live = useThreadLive(threadId);
  const tab = initialTab ?? (threadId ? "More" : "Files");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const tasks = snapshot.tasks;
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [title, setTitle] = useState(thread?.title ?? "");
  useEffect(() => {
    if (!threadId || !live) return;
    let alive = true;
    void Promise.all([rpc("threads.checkpoints", { thread_id: threadId })])
      .then(([c]) => {
        if (alive) {
          setCheckpoints(c.checkpoints);
        }
      })
      .catch((e) => {
        if (alive) setError(errorText(e, "load this workspace"));
      });
    return () => {
      alive = false;
    };
  }, [threadId, tab, live]);
  async function run(work: () => Promise<unknown>, done?: string, failed = "update the thread") {
    setBusy(true);
    setError("");
    try {
      await work();
      if (done) showToast(done);
      await refresh(threadMachine(threadId));
      if (threadId) await loadThread(threadId);
    } catch (e) {
      setError(errorText(e, failed));
    } finally {
      setBusy(false);
    }
  }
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
            <Terminal key={`${app.activeId}:${threadId}:${terminalId ?? ""}`} threadId={threadId} initialTerminalId={terminalId} connectorLogin={login === "1"} />
          </ChromeInset>
        ) : tab === "Files" && project ? (
          <ChromeInset>
            {where}
            <Files key={project.id} project={project} threadId={threadId} reveal={reveal} />
          </ChromeInset>
        ) : (
          <ChromePage>
            <View style={{ marginTop: -8, marginBottom: 16 }}>{where}</View>
            <ErrorBanner error={error} />
            {tab === "Artifacts" && thread && <Artifacts key={`${app.activeId}:${threadId}`} thread={thread} />}
            {tab === "Notes" && threadId && <ThreadNotes key={`${app.activeId}:${threadId}`} threadId={threadId} />}
            {tab === "Changes" && threadId && <Changes threadId={threadId} />}
            {tab === "More" && thread && (
              <>
                <Group title="Conversation">
                  <Field
                    label="Thread title"
                    value={title}
                    onChangeText={setTitle}
                  />
                  <View style={{ marginTop: 12 }}>
                    <Button
                      role="tinted"
                      busy={busy}
                      disabled={!title.trim() || title === thread.title}
                      onPress={() =>
                        void run(() =>
                          rpc("threads.update", {
                            thread_id: thread.id,
                            title: title.trim(),
                          }),
                          "Thread renamed",
                          "rename the thread",
                        )
                      }
                    >
                      Rename thread
                    </Button>
                  </View>
                  <Row
                    title={thread.pinned ? "Unpin thread" : "Pin thread"}
                    icon="pin"
                    onPress={() =>
                      void run(() =>
                        rpc("threads.update", {
                          thread_id: thread.id,
                          pinned: !thread.pinned,
                        }),
                        thread.pinned ? "Thread unpinned" : "Thread pinned",
                        thread.pinned ? "unpin the thread" : "pin the thread",
                      )
                    }
                  />
                  <Row
                    title="Agent, model, and permissions"
                    icon="slider.horizontal.3"
                    onPress={() =>
                      router.push({
                        pathname: "/configure",
                        params: { threadId: thread.id },
                      })
                    }
                  />
                  <Row
                    title="Hand off to another agent"
                    icon="arrow.triangle.swap"
                    onPress={() =>
                      router.push({
                        pathname: "/configure",
                        params: { threadId: thread.id, handoff: "1" },
                      })
                    }
                  />
                  <Row
                    title="Compact conversation"
                    detail="Let the agent summarize context to make room."
                    icon="arrow.down.right.and.arrow.up.left"
                    onPress={() =>
                      void run(() =>
                        rpc("threads.compact", { thread_id: thread.id }),
                        "Compacting the conversation",
                        "compact the conversation",
                      )
                    }
                  />
                  <Row
                    title="Release agent session"
                    detail="Free resources. Your next message resumes the session."
                    icon="pause.circle"
                    onPress={() =>
                      void run(() =>
                        rpc("threads.release", { thread_id: thread.id }),
                        "Session released",
                        "release the session",
                      )
                    }
                  />
                  {thread.status === "archived" ? (
                    // Delegated and subagent children stay archived with their parent.
                    isChildThread(thread) ? null : (
                      <Row
                        title="Unarchive thread"
                        icon="tray.and.arrow.up"
                        onPress={() =>
                          void run(
                            () => rpc("threads.unarchive", { thread_id: thread.id }),
                            "Thread unarchived",
                            "unarchive the thread",
                          )
                        }
                      />
                    )
                  ) : (
                  <Row
                    title="Archive thread"
                    icon="archivebox"
                    onPress={() => Alert.alert(
                        "Archive this thread?",
                        "You can find it in the Archived filter in Threads.",
                        [
                          { text: "Cancel", style: "cancel" },
                          {
                            text: "Archive thread",
                            onPress: () =>
                              void run(async () => {
                                await rpc("threads.archive", {
                                  thread_id: thread.id,
                                });
                                showArchivedToast(thread.id, thread.updated_at);
                                router.dismissTo("/library");
                              }, undefined, "archive the thread"),
                          },
                        ],
                      )
                    }
                  />
                  )}
                </Group>
                <Group title="Agent activity">
                  {tasks.length ? (
                    tasks.map((task) => <TaskRow key={task.id} task={task} />)
                  ) : (
                    <T variant="caption" tone="secondary">
                      No background agents or processes.
                    </T>
                  )}
                </Group>
                <Group title="Agent limits">
                  {snapshot.providerUsage?.context && (
                    <Row
                      title="Context used"
                      detail={`${snapshot.providerUsage.context.used_tokens.toLocaleString()} of ${snapshot.providerUsage.context.window_tokens.toLocaleString()} tokens`}
                    />
                  )}
                  {snapshot.providerUsage?.limits?.map((limit) => (
                    <Row
                      key={limit.name}
                      title={limit.name}
                      detail={
                        limit.resets_at
                          ? `Resets ${new Date(limit.resets_at * 1000).toLocaleString()}`
                          : undefined
                      }
                      trailing={
                        <T variant="caption">
                          {Math.round(limit.used_percent)}% used
                        </T>
                      }
                    />
                  ))}
                  {!snapshot.providerUsage?.context &&
                    !snapshot.providerUsage?.limits?.length && (
                      <T variant="caption" tone="secondary">
                        This agent has not reported its limits.
                      </T>
                    )}
                </Group>
                <Row
                  title="Skills, plugins, and commands"
                  icon="sparkles"
                  onPress={() =>
                    router.push({
                      pathname: "/capabilities",
                      params: { threadId: thread.id },
                    })
                  }
                />
                <Group title="Checkpoints">
                  {checkpoints.map((checkpoint, i) => (
                    <Row
                      key={checkpoint.turn_id}
                      title={`Checkpoint ${i + 1}`}
                      detail={new Date(checkpoint.created_at).toLocaleString()}
                      icon="clock.arrow.circlepath"
                      onPress={() =>
                        Alert.alert(
                          `Restore checkpoint ${i + 1}?`,
                          "Workspace files and the conversation will return to this point.",
                          [
                            { text: "Cancel", style: "cancel" },
                            {
                              text: "Restore checkpoint",
                              style: "destructive",
                              onPress: () =>
                                void run(
                                  () =>
                                    rpc("threads.revert", {
                                      thread_id: thread.id,
                                      turn_id: checkpoint.turn_id,
                                    }),
                                  "Checkpoint restored",
                                  "restore the checkpoint",
                                ),
                            },
                          ],
                        )
                      }
                    />
                  ))}
                  {!checkpoints.length && (
                    <T variant="caption" tone="secondary">
                      Checkpoints appear after completed turns.
                    </T>
                  )}
                </Group>
              </>
            )}
          </ChromePage>
        )}
      </PageChrome>
    </KeyboardAvoidingView>
  );
}
