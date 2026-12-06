import { keepRestoredPlaces } from "../src/features/restoredPlaces";
import { isThreadCached, prefetchThreads, threadHasActivity } from "../src/state/runtime";
import { markThreadTap } from "../src/state/devTiming";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  FadeIn,
  ReduceMotion,
  useAnimatedScrollHandler,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Composer, ComposerBottomSpace, useComposerKeyboardOffset } from "../src/features/Composer";
import { MachineTitle } from "../src/features/MachineFilter";
import { MachineChip } from "../src/features/MachineChip";
import { MachineGlyph } from "../src/features/MachineGlyph";
import { useSpaceMenuItems } from "../src/features/Spaces";
import { setDraft, useDraft } from "../src/state/draft";
import { plural } from "../src/state/format";
import { isFreeChatProject, type Project, type Thread, type UserMessage } from "../src/state/protocol";
import { activeEnvironment, ensureThread, refresh, rpc, startNewChat, supportsOptimisticCreate, useApp, useMachineView } from "../src/state/runtime";
import { homeReach } from "../src/state/homeReach";
import { useLists } from "../src/state/useLists";
import { pickMachine, useMachineTarget } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { queueNewChat } from "../src/state/outbox";
import { newThreadId } from "../src/state/ids";
import { groupCreateFields, supportsWorktree } from "../src/state/groups";
import { currentSpaceId, loadSpacesThroughNetwork, useSpaceProjects, useSpaces } from "../src/state/spaces";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { optimisticThread } from "../../../packages/kybern-client/src/newChat";
import { isSubagentThread } from "../../../packages/kybern-client/src/subagents";
import { useLayout } from "../src/state/layout";
import { MenuButton } from "../src/ui/ActionMenu";
import { Brand } from "../src/ui/Brand";
import { Button, Icon, T, Tap, styles, type IconName } from "../src/ui/primitives";
import { FloatingHeader, GlassButtonGroup, GlassCircleButton, HEADER_ROW, ProgressiveEdge } from "../src/ui/glass";
import { useTheme } from "../src/ui/theme";
import { useSendTransition } from "../src/components/liquid/SendTransition";
import { TRANSCRIPT_INSET } from "../src/components/liquid/sendGeometry";
import { DRAFT_SEND_THREAD, outgoingBlock } from "../src/state/sendTransition";
import { UserMessageBubble } from "../src/features/UserMessageBubble";

/** The threads Home offers to pick up: the newest top-level ones of the active space (no subagents, delegated children or archived). */
function recentThreads(threads: readonly Thread[], projects: readonly Project[]) {
  const ids = new Set(projects.map((p) => p.id));
  return threads
    .filter(
      (t) =>
        ids.has(t.project_id) &&
        !t.parent_thread_id &&
        !isSubagentThread(t) &&
        !t.delegation &&
        t.status !== "archived",
    )
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 2);
}

/** The active space, as a quiet line under the greeting that opens the space menu. Only with two or more spaces. */
function SpaceLine() {
  const { colors } = useTheme();
  const s = useSpaces();
  const items = useSpaceMenuItems();
  const active = s.spaces.find((x) => x.id === currentSpaceId(s));
  if (!active || s.spaces.length < 2 || !items.length) return null;
  return (
    <View style={{ marginTop: 14, alignSelf: "flex-start" }}>
      <MenuButton items={items} title="Space" label={`Space: ${active.name}. Switch space`}>
        <View style={[styles.line, { gap: 7, minHeight: 44 }]}>
          <Icon name="square.stack.3d.up" size={15} color={colors.secondary} />
          <T variant="caption" tone="secondary" numberOfLines={1}>
            {active.name}
          </T>
          <Icon name="chevron.down" size={9} color={colors.muted} />
        </View>
      </MenuButton>
    </View>
  );
}

/**
 * Home's header, floating glass chrome. Phone: a Threads circle, the wordmark
 * (the machine filter with two or more machines), and Tasks · Notes · Settings
 * on one glass capsule. Wide layout: the sidebar carries all that, so only a
 * way back to it when it is collapsed.
 */
function HomeHeader({ scrollY, onHeight }: { scrollY: SharedValue<number>; onHeight: (height: number) => void }) {
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  return regular ? (
    <FloatingHeader
      scrollY={scrollY}
      onHeight={onHeight}
      left={
        !sidebarOpen ? (
          <GlassCircleButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} />
        ) : null
      }
    />
  ) : (
    <FloatingHeader
      scrollY={scrollY}
      onHeight={onHeight}
      left={<GlassCircleButton name="sidebar.left" label="Open threads" onPress={() => router.push("/library")} />}
      center={<MachineTitle />}
      right={
        <GlassButtonGroup
          items={[
            { name: "checklist", label: "Open tasks", onPress: () => router.push("/todo") },
            { name: "doc.text", label: "Open notes", onPress: () => router.push("/notes") },
            { name: "gearshape", label: "Open settings", onPress: () => router.push("/settings") },
          ]}
        />
      }
    />
  );
}

/**
 * One small chip in the row above the composer (machine, project, workspace,
 * branch): glyph, value, ⌃⌄ on a `raised` capsule. 32 pt to the eye, a 44 pt
 * target; it opens the existing picker.
 */
function ChoiceChip({ icon, label, value, onPress }: { icon: IconName; label: string; value: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap label={label} onPress={onPress} hitSlop={{ top: 6, bottom: 6 }} style={[styles.line, chipStyle, { backgroundColor: colors.raised }]}>
      <Icon name={icon} size={14} color={colors.secondary} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ maxWidth: 180 }}>
        {value}
      </T>
      <Icon name="chevron.up.chevron.down" size={9} color={colors.muted} />
    </Tap>
  );
}
const chipStyle = { height: 32, borderRadius: 16, paddingHorizontal: 12, gap: 6 } as const;

/** Where Home's scroll area dissolves into the dock. */
const BOTTOM_EDGE = 32;

export default function Home() {
  const app = useApp();
  const lists = useLists();
  const draft = useDraft();
  const { colors } = useTheme();
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(insets.top + HEADER_ROW);
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    scrollY.set(event.contentOffset.y);
  });
  const keyboardOffset = useComposerKeyboardOffset();
  // While typing, the hero keeps only its question: the column is short, and a
  // clipped greeting ("buildi…" cut mid-word) reads as broken.
  const typing = useKeyboardState((state) => state.isVisible);
  const sendMotion = useSendTransition();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const outgoing =
    sendMotion.outgoing?.sourceThreadId === DRAFT_SEND_THREAD
      ? sendMotion.outgoing
      : null;
  useEffect(() => {
    if (focused && outgoing?.receipt && sendMotion.flight?.id !== outgoing.id)
      // On a wide layout the home screen is the detail pane, so swap it in place
      // rather than pushing another entry onto the detail stack.
      (regular ? router.navigate : router.push)({
        pathname: "/thread/[id]",
        params: { id: outgoing.receipt.threadId, created: "1" },
      });
  }, [
    focused,
    regular,
    outgoing?.receipt?.threadId,
    outgoing?.id,
    sendMotion.flight?.id,
  ]);
  const [prompt, setPrompt] = useState("");
  // The computer the phone is at answers (`connected`), or another machine of the network does (`reachable`): Home
  // works either way, and only shows the way to Connections when nothing answers.
  const view = useMachineView();
  const { connected, reachable } = homeReach(app.status, view.machines);
  useEffect(() => {
    if (!connected && reachable) loadSpacesThroughNetwork();
  }, [connected, reachable, view.version]);
  // Home works in the active space: a draft project from another space gives way to this one's first.
  const spaceProjects = useSpaceProjects();
  const project =
    spaceProjects.find((p) => p.id === draft.projectId) ??
    spaceProjects.find((p) => !isFreeChatProject(p.id)) ??
    spaceProjects[0];
  const workspaceLabel = draft.worktree ? "Worktree" : "This checkout";
  // Where the thread runs (`state/machineTarget.ts`): the last machine used for the project, else the one the phone is at.
  const target = useMachineTarget(project);
  // Another machine, or the computer the phone is at while it is away: a send there goes through the network (and waits
  // in the outbox when that machine cannot take it now).
  const chosenMachine = target.remote || !target.reachable ? target.chosen : undefined;
  // The agents follow the machine: another machine's come from that machine.
  const providers = useProviders(chosenMachine ? { machineId: chosenMachine.machineId, reachable: target.reachable } : undefined);
  const recent = useMemo(() => recentThreads(keepRestoredPlaces(lists.threads), spaceProjects), [lists.threads, spaceProjects]);
  // The threads Home offers to pick up load ahead of a tap (#248).
  useEffect(() => {
    if (focused) prefetchThreads(recent);
  }, [recent, focused]);
  // With threads to pick up, they replace the suggestions under the greeting,
  // which tightens so the heading and its rows show above the dock at rest.
  const pickUp = reachable && recent.length > 0;
  const active = lists.threads.filter((t) =>
    threadHasActivity(t, lists.activity),
  ).length;
  useEffect(() => {
    if (project && project.id !== draft.projectId)
      setDraft({ projectId: project.id });
    if (
      providers.length &&
      !providers.some((p) => p.kind === draft.provider && p.available)
    ) {
      const first = providers.find((p) => p.available);
      if (first)
        setDraft({
          provider: first.kind,
          instance: first.instances[0] ?? "default",
          model: "",
          effort: "",
          permission: first.supported_permission_modes.includes(draft.permission)
            ? draft.permission : first.supported_permission_modes[0] ?? "supervised",
        });
    }
    const selected = providers.find((p) => p.kind === draft.provider && p.available);
    if (selected && !selected.supported_permission_modes.includes(draft.permission)) {
      setDraft({ permission: selected.supported_permission_modes[0] ?? "supervised" });
    }
  }, [project?.id, providers, draft.projectId, draft.provider, draft.permission]);
  async function send(message: UserMessage) {
    if (!project) throw new Error("Add a project before starting a thread.");
    const provider = { kind: draft.provider, instance: draft.instance };
    // The checkout on the chosen machine; the machine that owns the project instance gets the request.
    const chosen = chosenMachine?.project ?? project;
    const worktree = draft.worktree && supportsWorktree(chosen);
    const params = {
      project_id: chosen.id,
      provider,
      permission_mode: draft.permission,
      use_worktree: worktree,
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.effort ? { effort: draft.effort } : {}),
      // A group names a base branch per repository instead.
      ...(draft.baseBranch && !isGroupProject(chosen) ? { base_branch: draft.baseBranch } : {}),
      ...groupCreateFields(chosen, draft, worktree),
    };
    if (target.show && target.chosen) pickMachine(target.key, target.chosen.machineId);
    if (chosenMachine && !target.reachable) {
      // The machine is away: the thread is ours, shown at once, and its create waits in the outbox ("Waiting for satyamas").
      const threadId = newThreadId();
      const messageId = newThreadId();
      startNewChat(
        {
          threadId,
          messageId,
          message,
          worktree,
          machineId: chosenMachine.machineId,
          machineName: chosenMachine.name,
          thread: optimisticThread({ id: threadId, projectId: project.id, provider, model: draft.model || null, effort: draft.effort || null, permissionMode: draft.permission, message }),
        },
        (first, id) => queueNewChat(chosenMachine.machineId, { ...params, message: first, thread_id: threadId, message_id: id }),
      );
      return { threadId, messageId };
    }
    if (chosenMachine || !supportsOptimisticCreate()) {
      // Another machine (or an older daemon) names the thread itself: wait for it, read that machine's list, then open the thread.
      const thread = await rpc("threads.create", { ...params, message });
      await refresh(chosenMachine?.machineId).catch(() => {});
      await ensureThread(thread.id).catch(() => {});
      return { threadId: thread.id };
    }
    // Optimistic: the thread id is ours, so the receipt is immediate and the thread opens with the
    // message in flight while the daemon makes it. A failure shows on the thread with Retry.
    const threadId = newThreadId();
    const messageId = newThreadId();
    startNewChat(
      {
        threadId,
        messageId,
        message,
        worktree,
        thread: optimisticThread({
          id: threadId,
          projectId: project.id,
          provider,
          model: draft.model || null,
          effort: draft.effort || null,
          permissionMode: draft.permission,
          message,
        }),
      },
      (first, id) => rpc("threads.create", { ...params, message: first, thread_id: threadId, message_id: id }),
    );
    return { threadId, messageId };
  }
  const open = (thread: Thread) => {
    markThreadTap(thread.id, isThreadCached(thread.id));
    router.push({ pathname: "/thread/[id]", params: { id: thread.id } });
  };
  return (
    <KeyboardAvoidingView
      behavior="padding"
      // The only keyboard mechanism here: the column shrinks by the keyboard
      // less the home-indicator gap, so the dock sits 8 pt above the keyboard
      // and the content above it ends flush on the dock.
      keyboardVerticalOffset={keyboardOffset}
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <View style={{ flex: 1 }}>
      <Animated.ScrollView
        onScroll={onScroll}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        scrollIndicatorInsets={{ top: headerHeight }}
        contentContainerStyle={{
          flexGrow: 1,
          // The outgoing bubble sits where the thread's transcript puts its
          // first message, so the flight lands on the rect the thread screen
          // then draws, with no step at the switch.
          paddingHorizontal: outgoing ? TRANSCRIPT_INSET.horizontal : 28,
          paddingTop: headerHeight + (outgoing ? TRANSCRIPT_INSET.top : 24),
          paddingBottom: 20,
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
        }}
      >
        {outgoing ? (
          <UserMessageBubble
            block={outgoingBlock(outgoing)}
            threadId={outgoing.threadId}
          />
        ) : (
          <Animated.View
            entering={FadeIn.duration(280).reduceMotion(ReduceMotion.System)}
            style={{ flex: 1, justifyContent: "center", paddingBottom: pickUp ? 4 : 16 }}
          >
            {!typing && (
              <View style={{ marginBottom: pickUp ? 16 : 24 }}>
                <Brand size={pickUp ? 44 : 52} />
              </View>
            )}
            <T variant="display">What are we{`\n`}building?</T>
            {!typing && (
              <>
              <T tone="secondary" style={{ marginTop: pickUp ? 12 : 18, maxWidth: 300 }}>
                {reachable
                  ? "Choose a project and start a conversation."
                  : app.activeId
                    ? `${activeEnvironment()?.name ?? "Your computer"} is offline. Your threads are safe; Kybern reconnects when it's back.`
                    : "Work with your coding agents from anywhere."}
              </T>
              {reachable && <SpaceLine />}
              {!reachable ? (
                <View style={{ marginTop: 30, alignSelf: "flex-start" }}>
                  <Button
                    onPress={() =>
                      app.activeId
                        ? router.push("/settings")
                        : router.push("/connect")
                    }
                    icon="arrow.right"
                  >
                    {app.activeId ? "Check connection" : "Connect your computer"}
                  </Button>
                </View>
              ) : pickUp ? (
                // Threads to pick up take the suggestions' place, so the heading
                // always arrives with its rows above the dock at rest.
                <View style={{ marginTop: 28, gap: 4 }}>
                  <View style={styles.spread}>
                    <T variant="caption" tone="muted">
                      Pick up a thread
                    </T>
                    <Tap
                      label="View all threads"
                      onPress={() => router.push("/library")}
                    >
                      <T variant="caption" tone="secondary">
                        View all
                      </T>
                    </Tap>
                  </View>
                  {recent.map((t) => {
                    const working = threadHasActivity(t, lists.activity);
                    const waiting = t.status === "awaiting-approval";
                    const home = lists.machineOfThread(t.id);
                    return (
                      <Tap
                        key={t.id}
                        label={[
                          t.title || "Untitled thread",
                          waiting ? "Needs you" : working ? "Working" : "",
                          home?.showGlyph ? `On ${home.name}` : "",
                          home?.offline ? "Offline" : "",
                        ]
                          .filter(Boolean)
                          .join(", ")}
                        onPress={() => open(t)}
                        style={[styles.spread, { paddingVertical: 4 }, home?.offline ? { opacity: 0.55 } : null]}
                      >
                        <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
                          {t.title || "Untitled thread"}
                        </T>
                        {home?.showGlyph ? <MachineGlyph glyph={home.glyph} size={14} /> : null}
                        <Icon
                          name={
                            waiting
                              ? "exclamationmark.circle"
                              : working
                                ? "circle.dotted"
                                : "arrow.up.right"
                          }
                          size={14}
                          color={waiting ? colors.accent : colors.secondary}
                        />
                      </Tap>
                    );
                  })}
                </View>
              ) : (
                <View style={{ marginTop: 28, alignItems: "flex-start", gap: 2 }}>
                  {(
                    [
                      {
                        icon: "hammer",
                        title: "Build something new",
                        prompt: "Help me build ",
                      },
                      {
                        icon: "viewfinder",
                        title: "Explore this project",
                        prompt:
                          "Explore this project and explain how it is organized.",
                      },
                      {
                        icon: "arrow.triangle.branch",
                        title: "Review recent changes",
                        prompt:
                          "Review the recent changes in this project. Look for bugs and improvements.",
                      },
                    ] as const
                  ).map((item) => (
                    <Tap
                      key={item.title}
                      label={item.title}
                      onPress={() => setPrompt(item.prompt)}
                      style={[styles.line, { paddingVertical: 4, gap: 13 }]}
                    >
                      <Icon name={item.icon} size={18} color={colors.secondary} />
                      <T variant="label" tone="secondary">
                        {item.title}
                      </T>
                      <Icon name="arrow.up.left" size={11} color={colors.muted} />
                    </Tap>
                  ))}
                </View>
              )}
              </>
            )}
          </Animated.View>
        )}
      </Animated.ScrollView>
      {/* Content dissolves into the dock instead of being cut where the
          scroll area ends (most visible with the keyboard up). */}
      <ProgressiveEdge edge="bottom" height={BOTTOM_EDGE} />
      </View>
      <HomeHeader scrollY={scrollY} onHeight={setHeaderHeight} />
      {/* The dock: where the new thread runs, as one row of small chips
          directly above the composer card (scrolling sideways when they don't
          fit), riding the keyboard with the whole column. */}
      <View style={{ paddingTop: 8 }}>
      <View
        style={{
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
          paddingEnd: active > 0 || app.approvals.length > 0 ? 20 : 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={{ flex: 1, flexGrow: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 8, alignItems: "center", minHeight: 44 }}
        >
          {reachable ? <MachineChip target={target} layout="row" /> : null}
          <ChoiceChip
            icon="folder"
            label={project ? `Change project, ${project.name}` : reachable ? "Choose a project" : "Connect your computer"}
            value={project?.name ?? (reachable ? "Choose a project" : "No computer connected")}
            onPress={() => router.push(reachable ? "/project-picker" : "/connect")}
          />
          {reachable && supportsWorktree(project) && (
            <>
              <ChoiceChip
                icon={draft.worktree ? "doc.on.doc" : "laptopcomputer"}
                label={`Thread setup, ${workspaceLabel}`}
                value={workspaceLabel}
                onPress={() => router.push("/configure")}
              />
              {!isGroupProject(project!) && (
                <ChoiceChip
                  icon="arrow.triangle.branch"
                  label={`Base branch, ${draft.baseBranch || "current branch"}`}
                  value={draft.baseBranch || "Current branch"}
                  onPress={() => router.push("/configure")}
                />
              )}
            </>
          )}
        </ScrollView>
        {(active > 0 || app.approvals.length > 0) && (
          <Tap
            label="View agent activity"
            onPress={() => router.push("/activity")}
          >
            <T variant="caption" tone="accent">
              {app.approvals.length
                ? plural(app.approvals.length, { one: "{n} needs you", other: "{n} need you" })
                : `${active} working`}
            </T>
          </Tap>
        )}
      </View>
      <Composer
        onSend={send}
        disabled={!reachable || !project}
        prompt={prompt}
        onPromptConsumed={() => setPrompt("")}
      />
      </View>
      <ComposerBottomSpace />
    </KeyboardAvoidingView>
  );
}
