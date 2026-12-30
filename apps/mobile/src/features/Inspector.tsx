import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, PANE } from "../components/liquid/motion";
import { type InspectorTab, useLayout } from "../state/layout";
import { useApp, useThread } from "../state/runtime";
import { useLists } from "../state/useLists";
import { useSandboxAgents } from "./SandboxAgents";
import { AgentsList, useAgents, type AgentsSegment } from "./AgentsSheet";
import { Changes } from "./Changes";
import { Files } from "./Files";
import { InSandbox } from "./Sandbox";
import { PreviewPane } from "./Preview";
import { Terminal } from "./Terminal";
import { ThreadNotes } from "./ThreadNotes";
import { Empty, Icon, IconButton, styles, T, Tap } from "../ui/primitives";
import type { IconName } from "../ui/icons";
import { useTheme } from "../ui/theme";
import { ProgressiveEdge } from "../ui/glass";

const TABS: { key: InspectorTab; label: string; icon: IconName }[] = [
  { key: "changes", label: "Changes", icon: "arrow.triangle.branch" },
  { key: "files", label: "Files", icon: "folder" },
  { key: "terminal", label: "Terminal", icon: "terminal" },
  { key: "preview", label: "Preview", icon: "globe" },
  { key: "tasks", label: "Agents", icon: "person.2" },
  { key: "notes", label: "Notes", icon: "square.and.pencil" },
];
/** Below this segment width the strip shows icons only (the active tab is named for VoiceOver). */
const LABEL_MIN = 84;

// The right dock, mirroring the desktop RightPanel: a tab strip over Changes /
// Files / Terminal / Preview / Agents / Notes panes. Panes are mounted lazily on first visit and
// then kept mounted (toggled by opacity, never unmounted) so the terminal's
// WebView session and each pane's scroll/selection survive tab switches.
function Inspector({ threadId }: { threadId: string }) {
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { inspectorTab, setInspectorTab, closeInspector } = useLayout();
  const snapshot = useThread(threadId);
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  const project = thread ? lists.projectOf(thread) : undefined;

  const [seen, setSeen] = useState<Set<InspectorTab>>(
    () => new Set([inspectorTab]),
  );
  useEffect(() => {
    setSeen((prev) =>
      prev.has(inspectorTab) ? prev : new Set(prev).add(inspectorTab),
    );
  }, [inspectorTab]);

  const [stripWidth, setStripWidth] = useState(0);
  const seg = stripWidth / TABS.length;
  const labels = seg >= LABEL_MIN;
  const index = Math.max(
    0,
    TABS.findIndex((t) => t.key === inspectorTab),
  );
  const pillX = useSharedValue(0);
  useEffect(() => {
    pillX.value = withSpring(index * seg, PANE);
  }, [index, seg, pillX]);
  const pill = useAnimatedStyle(() => ({
    width: seg,
    transform: [{ translateX: pillX.value }],
  }));

  // Delegated agents, subagents and processes: the Agents sheet's list.
  const agents = useAgents(thread, snapshot.tasks, { active: inspectorTab === "tasks", live: inspectorTab === "tasks" });
  const boxed = useSandboxAgents(threadId, agents.children, inspectorTab === "tasks");
  const [segment, setSegment] = useState<AgentsSegment>("agents");

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.background,
        borderLeftWidth: 0.5,
        borderColor: colors.line,
      }}
    >
      <View
        style={{
          paddingTop: insets.top + 8,
          paddingBottom: 8,
          paddingStart: 10,
          paddingEnd: 6,
          ...styles.line,
          gap: 8,
        }}
      >
        <View
          onLayout={(e) => setStripWidth(e.nativeEvent.layout.width)}
          style={{ flex: 1, height: 38, justifyContent: "center" }}
        >
          {seg > 0 && (
            <Animated.View
              style={[
                {
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  borderRadius: 11,
                  backgroundColor: colors.raised,
                },
                pill,
              ]}
            />
          )}
          <View style={{ flexDirection: "row" }}>
            {TABS.map((tab) => {
              const active = tab.key === inspectorTab;
              return (
                <Tap
                  key={tab.key}
                  label={tab.label}
                  selected={active}
                  static
                  onPress={() => setInspectorTab(tab.key)}
                  style={{
                    flex: 1,
                    height: 38,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  }}
                >
                  <Icon
                    name={tab.icon}
                    size={labels ? 15 : 18}
                    color={active ? colors.ink : colors.secondary}
                  />
                  {labels && (
                    <T variant="caption" tone={active ? "ink" : "secondary"} numberOfLines={1}>
                      {tab.label}
                    </T>
                  )}
                </Tap>
              );
            })}
          </View>
        </View>
        <IconButton
          name="xmark"
          label="Hide inspector"
          onPress={closeInspector}
        />
      </View>
      <View style={{ flex: 1 }}>
        {TABS.map((tab) => {
          if (!seen.has(tab.key)) return null;
          const active = tab.key === inspectorTab;
          return (
            <View
              key={tab.key}
              // Panes stay mounted; only the active one is visible and interactive.
              // Never conditionally render the terminal away — it would drop its PTY.
              pointerEvents={active ? "auto" : "none"}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                opacity: active ? 1 : 0,
                zIndex: active ? 1 : 0,
              }}
            >
              {tab.key === "changes" && (
                <ScrollView
                  contentContainerStyle={{
                    padding: 16,
                    paddingBottom: insets.bottom + 24,
                  }}
                  keyboardShouldPersistTaps="handled"
                >
                  <InSandbox thread={thread}>
                    <Changes threadId={threadId} />
                  </InSandbox>
                </ScrollView>
              )}
              {tab.key === "preview" && (
                <View style={{ flex: 1, paddingBottom: insets.bottom }}>
                  <InSandbox thread={thread}>
                    <PreviewPane threadId={threadId} />
                  </InSandbox>
                </View>
              )}
              {tab.key === "notes" && (
                <ScrollView
                  contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24 }}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode="interactive"
                >
                  <ThreadNotes threadId={threadId} />
                </ScrollView>
              )}
              {tab.key === "files" &&
                (project ? (
                  <InSandbox thread={thread}>
                    <Files project={project} threadId={threadId} sandbox={!!thread?.sandbox} />
                  </InSandbox>
                ) : (
                  <View style={{ padding: 16 }}>
                    <Empty
                      icon="folder"
                      title="No project"
                      detail="This thread is not attached to a project folder."
                    />
                  </View>
                ))}
              {tab.key === "terminal" && (
                <InSandbox thread={thread}>
                  <Terminal threadId={threadId} embedded />
                </InSandbox>
              )}
              {tab.key === "tasks" && (
                <ScrollView
                  contentContainerStyle={{
                    padding: 16,
                    paddingBottom: insets.bottom + 24,
                  }}
                >
                  <AgentsList threadId={threadId} model={agents} segment={segment} onSegment={setSegment} boxed={boxed} />
                </ScrollView>
              )}
            </View>
          );
        })}
        {/* The scrolling panes dissolve under the tab strip instead of being cut at its edge
            (their 16 pt padding keeps the fade empty at rest). */}
        {(inspectorTab === "changes" || inspectorTab === "notes" || inspectorTab === "tasks") && (
          <ProgressiveEdge edge="top" height={16} blur={false} style={{ zIndex: 2 }} />
        )}
      </View>
    </View>
  );
}

// The column on wide layouts. The inspector is an absolute layer that slides with
// translateX on the PANE spring; the conversation's width changes once (as the
// inspector starts to open, and after it has finished closing) so the transcript
// and its Markdown never re-lay-out on every frame. The inspector is mounted on
// first open and then kept mounted so reopening (and any running terminal) is
// instant. Reduce Motion fades instead.
export function InspectorColumn({ threadId }: { threadId: string }) {
  const { regular, inspectorOpen, inspectorWidth } = useLayout();
  const reduced = useReducedMotion();
  const shown = regular && inspectorOpen;
  const opened = useRef(false);
  if (shown) opened.current = true;
  const [committed, setCommitted] = useState(shown);
  const progress = useSharedValue(shown ? 1 : 0);
  useEffect(() => {
    if (shown) setCommitted(true);
    const done = (finished?: boolean) => {
      "worklet";
      if (finished && !shown) scheduleOnRN(setCommitted, false);
    };
    progress.value = reduced
      ? withTiming(shown ? 1 : 0, { duration: DURATION.enter }, done)
      : withSpring(shown ? 1 : 0, PANE, done);
  }, [shown, progress, reduced]);
  const content = useAnimatedStyle(() =>
    reduced
      ? { opacity: progress.value }
      : { transform: [{ translateX: (1 - progress.value) * inspectorWidth }] },
  );
  return (
    <View style={{ width: committed ? inspectorWidth : 0, overflow: "hidden" }}>
      {opened.current ? (
        <Animated.View
          pointerEvents={shown ? "auto" : "none"}
          style={[{ position: "absolute", top: 0, bottom: 0, end: 0, width: inspectorWidth }, content]}
        >
          <Inspector threadId={threadId} />
        </Animated.View>
      ) : null}
    </View>
  );
}
