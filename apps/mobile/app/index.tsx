import { keepRestoredPlaces } from "../src/features/restoredPlaces";
import { prefetchThreads, threadHasActivity } from "../src/state/runtime";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedScrollHandler,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Composer, ComposerBottomSpace, useComposerKeyboardOffset } from "../src/features/Composer";
import { MachineChip } from "../src/features/MachineChip";
import { shortMachineName } from "../../../packages/kybern-client/src/forkMachine";
import { ComposerContextLine } from "../src/features/ComposerContext";
import { composerContextParts } from "../src/features/composerContextModel";
import { ThreadListRow, type ThreadRowContext } from "../src/features/ThreadRows";
import { inboxOrder } from "../src/features/inboxModel";
import { dateSentence, greeting, greetingCount, homeBucket, homeCounts, homeTasks, tasksToDo, todayRecap, type HomeBucket } from "../src/features/homeModel";
import { HomeProjectRows, HomeTiles, TodayRecap, type HomeProject } from "../src/features/HomeDashboard";
import { TaskRow, useMinuteClock } from "../src/features/TaskRow";
import { useTasks } from "../src/state/tasks";
import { SectionHeader } from "../src/ui/List";
import { attentionSignals, useListState } from "../src/state/listState";
import type { AttentionSignals } from "../../../packages/kybern-client/src/threadAttention";
import { SpaceTitle } from "../src/features/Spaces";
import { setDraft, useDraft } from "../src/state/draft";
import { plural } from "../src/state/format";
import { isFreeChatProject, providerDisplayName, type Project, type Thread, type UserMessage } from "../src/state/protocol";
import { activeEnvironment, ensureThread, refresh, rpc, startNewChat, supportsOptimisticCreate, useApp, useMachineView, usePrimaryPhase } from "../src/state/runtime";
import { homeReach } from "../src/state/homeReach";
import { useLists } from "../src/state/useLists";
import { pickMachine, useMachineTarget } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { queueNewChat } from "../src/state/outbox";
import { newThreadId } from "../src/state/ids";
import { groupCreateFields, supportsWorktree } from "../src/state/groups";
import { loadSpacesThroughNetwork, useCurrentSpace, useSpaceProjects } from "../src/state/spaces";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { optimisticThread } from "../../../packages/kybern-client/src/newChat";
import { isSubagentThread } from "../../../packages/kybern-client/src/subagents";
import { useLayout } from "../src/state/layout";
import { Brand } from "../src/ui/Brand";
import { Button, Icon, T, Tap, styles } from "../src/ui/primitives";
import { FloatingHeader, GlassButtonGroup, GlassCircleButton, HEADER_ROW, ProgressiveEdge } from "../src/ui/glass";
import { useTheme } from "../src/ui/theme";
import { useSendTransition } from "../src/components/liquid/SendTransition";
import { TRANSCRIPT_INSET } from "../src/components/liquid/sendGeometry";
import { DRAFT_SEND_THREAD, outgoingBlock } from "../src/state/sendTransition";
import { UserMessageBubble } from "../src/features/UserMessageBubble";

/**
 * The active space's live top-level threads, newest first: no subagents,
 * delegated children or archived ones. Home's tiles, recap and "Pick up a
 * thread" all count from these.
 */
function spaceThreads(threads: readonly Thread[], projects: readonly Project[]) {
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
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/**
 * The threads Home offers to pick up: the first two in the inbox's order
 * (pinned, running, needs you, recent; `inboxOrder`).
 */
function recentThreads(live: readonly Thread[], signals: AttentionSignals, isWorking: (t: Thread) => boolean) {
  return inboxOrder(live, signals, isWorking).slice(0, 2);
}

/** Projects Home lists before "See all". */
const HOME_PROJECTS = 4;

/** Home's title with a single space: the mark and the wordmark, as in September. */
function Wordmark() {
  return (
    <View accessibilityRole="header" accessibilityLabel="Kybern" style={[styles.line, { gap: 9, minHeight: 44 }]}>
      <Brand size={21} />
      <T variant="heading" numberOfLines={1} style={{ fontSize: 19, flexShrink: 1 }}>
        kybern
      </T>
    </View>
  );
}

/**
 * Home's header, floating glass chrome. Phone: a Threads circle, the title
 * (the space picker with two or more spaces, else the wordmark), and Tasks · Notes · Settings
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
      center={<SpaceTitle fallback={<Wordmark />} />}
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
  const { connected, reachable, reconnecting } = homeReach(app.status, view.machines, usePrimaryPhase());
  useEffect(() => {
    if (!connected && reachable) loadSpacesThroughNetwork();
  }, [connected, reachable, view.version]);
  // Home works in the active space: a draft project from another space gives way to this one's first.
  const spaceProjects = useSpaceProjects();
  const project =
    spaceProjects.find((p) => p.id === draft.projectId) ??
    spaceProjects.find((p) => !isFreeChatProject(p.id)) ??
    spaceProjects[0];
  // Where the thread runs (`state/machineTarget.ts`): the last machine used for the project, else the one the phone is at.
  const target = useMachineTarget(project);
  // Another machine, or the computer the phone is at while it is away: a send there goes through the network (and waits
  // in the outbox when that machine cannot take it now).
  const chosenMachine = target.remote || !target.reachable ? target.chosen : undefined;
  // The agents follow the machine: another machine's come from that machine.
  const providers = useProviders(chosenMachine ? { machineId: chosenMachine.machineId, reachable: target.reachable } : undefined);
  const listState = useListState();
  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const live = useMemo(() => spaceThreads(keepRestoredPlaces(lists.threads), spaceProjects), [lists.threads, spaceProjects]);
  const signals = useMemo(() => attentionSignals(listState), [listState]);
  const recent = useMemo(() => recentThreads(live, signals, isWorking), [live, signals, isWorking]);
  // The dashboard (`homeModel.ts`): every number counted from the space's threads and tasks.
  const now = useMinuteClock();
  const { tasks: allTasks } = useTasks();
  const spaceTasks = useMemo(() => {
    const ids = new Set(spaceProjects.map((p) => p.id));
    return allTasks.filter((t) => t.scope === "global" || (!!t.project_id && ids.has(t.project_id)));
  }, [allTasks, spaceProjects]);
  const counts = useMemo(() => homeCounts(live, signals, isWorking), [live, signals, isWorking]);
  const recap = useMemo(
    () =>
      todayRecap({
        threads: live,
        tasks: spaceTasks,
        signals,
        isWorking,
        projectName: (id) => lists.projects.find((p) => p.id === id)?.name,
        agentName: (kind) => providerDisplayName(kind) ?? kind,
        now: new Date(now),
      }),
    [live, spaceTasks, signals, isWorking, lists.projects, now],
  );
  const shortTasks = useMemo(() => homeTasks(spaceTasks, new Date(now)), [spaceTasks, now]);
  const projectRows = useMemo<HomeProject[]>(() => {
    const latest = new Map<string, { count: number; at: string }>();
    for (const t of live) {
      const seen = latest.get(t.project_id);
      latest.set(t.project_id, { count: (seen?.count ?? 0) + 1, at: seen && seen.at > t.updated_at ? seen.at : t.updated_at });
    }
    return spaceProjects
      .filter((p) => !isFreeChatProject(p.id))
      .map((p) => ({ id: p.id, name: p.name, group: isGroupProject(p), threads: latest.get(p.id)?.count ?? 0, lastAt: latest.get(p.id)?.at ?? null }))
      .sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "") || a.name.localeCompare(b.name));
  }, [live, spaceProjects]);
  const space = useCurrentSpace();
  const openTile = (key: HomeBucket | "activity") => {
    if (key === "activity") return router.push("/activity");
    // The wide layout's sidebar is the inbox; there a tile opens its most urgent thread.
    if (regular) {
      const first = inboxOrder(live, signals, isWorking).find((t) => homeBucket(t, signals, isWorking(t)) === key);
      if (first) router.navigate({ pathname: "/thread/[id]", params: { id: first.id } });
      return;
    }
    router.push({ pathname: "/library", params: { show: key } });
  };
  // The threads Home offers to pick up load ahead of a tap (#248).
  useEffect(() => {
    if (focused) prefetchThreads(recent);
  }, [recent, focused]);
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
  const canWorktree = reachable && supportsWorktree(project) && !isGroupProject(project!);
  const contextParts = composerContextParts({
    project: project?.name,
    reachable,
    // The machine is named only when there is a choice: one machine needs no capsule.
    machine: shortMachineName(target.chosen?.name ?? view.machines[0]?.name) || null,
    machines: view.machines.length,
    canWorktree,
    worktree: draft.worktree,
    branch: canWorktree ? draft.baseBranch : "",
  });
  const busyCount = app.approvals.length;
  const context = useMemo(
    () => (
      <ComposerContextLine
        parts={contextParts}
        machine={reachable && target.chosen ? <MachineChip target={target} layout="inline" always /> : null}
        onProject={() => router.push(reachable ? "/project-picker" : "/connect")}
        workspace={
          canWorktree && project
            ? { projectId: project.id, worktree: draft.worktree, baseBranch: draft.baseBranch, onChange: setDraft }
            : undefined
        }
        trailing={
          active > 0 || busyCount > 0 ? (
            <Tap label="View agent activity" hitSlop={{ top: 10, bottom: 10 }} style={{ minHeight: 24 }} onPress={() => router.push("/activity")}>
              <T variant="footnote" tone="accent">
                {busyCount
                  ? plural(busyCount, { one: "{n} needs you", other: "{n} need you" })
                  : `${active} working`}
              </T>
            </Tap>
          ) : null
        }
      />
    ),
    // The parts are rebuilt each render; their text is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contextParts.map((part) => `${part.kind}:${part.text}`).join("|"), reachable, project?.id, canWorktree, draft.worktree, draft.baseBranch, target, active, busyCount],
  );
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
  const rowContext = useMemo<ThreadRowContext>(
    () => ({
      variant: "home",
      projectName: (id) => lists.projects.find((p) => p.id === id)?.name ?? "Free chat",
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: () => {},
    }),
    [lists],
  );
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
          paddingHorizontal: outgoing ? TRANSCRIPT_INSET.horizontal : 24,
          paddingTop: headerHeight + (outgoing ? TRANSCRIPT_INSET.top : 12),
          paddingBottom: 28,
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
        ) : !app.activeId ? (
          // Never paired: the welcome, and the one way forward.
          <View style={{ flex: 1, justifyContent: "center", paddingBottom: 16 }}>
            <View style={{ marginBottom: 24 }}>
              <Brand size={52} />
            </View>
            <T variant="display">What are we{`\n`}building?</T>
            <T tone="secondary" style={{ marginTop: 18, maxWidth: 300 }}>
              Work with your coding agents from anywhere.
            </T>
            <View style={{ marginTop: 30, alignSelf: "flex-start" }}>
              <Button onPress={() => router.push("/connect")} icon="arrow.right">
                Connect your computer
              </Button>
            </View>
          </View>
        ) : (
          <View>
            {/* The title and the greeting: Synara's "Inbox" line in September type. */}
            <T variant="largeTitle" accessibilityRole="header" numberOfLines={1}>
              {space?.name ?? "Kybern"}
            </T>
            <T tone="secondary" style={{ marginTop: 4 }}>
              {reachable
                ? [greeting(new Date(now)), dateSentence(new Date(now)), greetingCount(counts, tasksToDo(spaceTasks))].filter(Boolean).join(" ")
                : reconnecting
                  ? `Reconnecting to ${activeEnvironment()?.name ?? "your computer"}…`
                  : `${activeEnvironment()?.name ?? "Your computer"} is offline. Your threads are safe; Kybern reconnects when it's back.`}
            </T>
            {!reachable && !reconnecting ? (
              <View style={{ marginTop: 16, alignSelf: "flex-start" }}>
                <Button size="medium" onPress={() => router.push("/settings")} icon="arrow.right">
                  Check connection
                </Button>
              </View>
            ) : null}
            <View style={{ marginTop: 20 }}>
              <HomeTiles counts={counts} onOpen={openTile} />
            </View>
            {recap.runs.length ? (
              <>
                <SectionHeader title="Today" />
                <TodayRecap recap={recap} />
              </>
            ) : null}
            <SectionHeader
              title="Pick up a thread"
              action={recent.length ? { title: "View all", label: "View all threads", onPress: () => router.push("/library") } : undefined}
            />
            {recent.length ? (
              // The inbox's rows, their mark on the page edge.
              <View style={{ marginHorizontal: -12 }}>
                {recent.map((t) => (
                  <ThreadListRow key={t.id} row={{ thread: t, depth: 0, childCount: 0, open: false, child: false }} ctx={rowContext} />
                ))}
              </View>
            ) : (
              // No threads yet: a few ways to start, each filling the composer.
              <View style={{ alignItems: "flex-start", gap: 2 }}>
                {(
                  [
                    { icon: "hammer", title: "Build something new", prompt: "Help me build " },
                    { icon: "viewfinder", title: "Explore this project", prompt: "Explore this project and explain how it is organized." },
                    {
                      icon: "arrow.triangle.branch",
                      title: "Review recent changes",
                      prompt: "Review the recent changes in this project. Look for bugs and improvements.",
                    },
                  ] as const
                ).map((item) => (
                  <Tap
                    key={item.title}
                    label={item.title}
                    disabled={!reachable}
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
            {shortTasks.length ? (
              <>
                <SectionHeader
                  title="Tasks"
                  count={tasksToDo(spaceTasks) || undefined}
                  action={{ title: "See all", label: "See all tasks", onPress: () => router.push("/todo") }}
                />
                {/* Task rows draw their status glyph on the page edge, as on Tasks. */}
                <View>
                  {shortTasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      now={now}
                      showProject
                      projectName={lists.projects.find((p) => p.id === task.project_id)?.name}
                      swipeable={false}
                    />
                  ))}
                </View>
              </>
            ) : null}
            {projectRows.length ? (
              <>
                <SectionHeader
                  title="Projects"
                  count={projectRows.length}
                  action={
                    projectRows.length > HOME_PROJECTS
                      ? { title: "See all", label: "See all projects", onPress: () => router.push("/projects") }
                      : undefined
                  }
                />
                <HomeProjectRows
                  projects={projectRows.slice(0, HOME_PROJECTS)}
                  now={now}
                  onOpen={(id) => router.push({ pathname: "/project", params: { id } })}
                />
              </>
            ) : null}
          </View>
        )}
      </Animated.ScrollView>
      {/* Content dissolves into the dock instead of being cut where the
          scroll area ends (most visible with the keyboard up). */}
      <ProgressiveEdge edge="bottom" height={BOTTOM_EDGE} />
      </View>
      <HomeHeader scrollY={scrollY} onHeight={setHeaderHeight} />
      {/* The dock: the composer card, with where the new thread runs as one
          quiet line inside it, riding the keyboard with the whole column. */}
      <View style={{ paddingTop: 8 }}>
      <Composer
        onSend={send}
        context={context}
        disabled={!reachable || !project}
        prompt={prompt}
        onPromptConsumed={() => setPrompt("")}
      />
      </View>
      <ComposerBottomSpace />
    </KeyboardAvoidingView>
  );
}
