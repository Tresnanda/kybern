import { prefetchThreads } from "../src/state/runtime";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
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
import { useSpaceLive } from "../src/features/useSpaceLive";
import { greeting, homeBento, homeBucket, homeCaption, homeCounts, tasksToDo, type HomeTileKey } from "../src/features/homeModel";
import { HomeBento } from "../src/features/HomeDashboard";
import { useMinuteClock } from "../src/features/TaskRow";
import { useTasks } from "../src/state/tasks";
import { SectionHeader } from "../src/ui/List";
import { attentionSignals, useListState } from "../src/state/listState";
import type { AttentionSignals } from "../../../packages/kybern-client/src/threadAttention";
import { SpaceTitle } from "../src/features/Spaces";
import { setDraft, useDraft } from "../src/state/draft";
import { isFreeChatProject, type Thread, type UserMessage } from "../src/state/protocol";
import { activeEnvironment, ensureThread, refresh, rpc, startNewChat, supportsOptimisticCreate, useApp, useMachineView, usePrimaryPhase } from "../src/state/runtime";
import { homeReach } from "../src/state/homeReach";
import { pickMachine, useMachineTarget } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { queueNewChat } from "../src/state/outbox";
import { newThreadId } from "../src/state/ids";
import { groupCreateFields, supportsWorktree } from "../src/state/groups";
import { loadSpacesThroughNetwork } from "../src/state/spaces";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { optimisticThread } from "../../../packages/kybern-client/src/newChat";
import { useLayout } from "../src/state/layout";
import { Brand } from "../src/ui/Brand";
import { AppFileCard } from "../src/features/AppFile";
import { ConnectCards } from "../src/features/connect/ConnectCards";
import { firstScreen } from "../src/features/connect/firstScreenModel";
import { FirstScreenView, tryAgain } from "../src/features/connect/FirstScreen";
import { useConnectDirectory, useConnectKnown, useConnectRemoved } from "../src/state/connectAccount";
import { useAnyConnectBlock } from "../src/state/connectBlock";
import type { ProblemModel } from "../src/state/problems";
import { useLists } from "../src/state/useLists";
import { Button, ErrorBanner, Icon, T, Tap, styles } from "../src/ui/primitives";
import { FloatingHeader, GlassButtonGroup, GlassCircleButton, HEADER_ROW, ProgressiveEdge } from "../src/ui/glass";
import { useTheme } from "../src/ui/theme";
import { useSendTransition } from "../src/components/liquid/SendTransition";
import { TRANSCRIPT_INSET } from "../src/components/liquid/sendGeometry";
import { DRAFT_SEND_THREAD, outgoingBlock } from "../src/state/sendTransition";
import { UserMessageBubble } from "../src/features/UserMessageBubble";

/**
 * The threads Home offers to pick up: the first six in the inbox's order
 * (pinned, running, needs you, recent; `inboxOrder`). Six full rows fill a
 * phone between the bento and the composer; the rest is "View all".
 */
const HOME_THREADS = 6;
function recentThreads(live: readonly Thread[], signals: AttentionSignals, isWorking: (t: Thread) => boolean) {
  return inboxOrder(live, signals, isWorking).slice(0, HOME_THREADS);
}

/** Home's side padding: the September page edge. */
const PAGE_EDGE = 24;

/**
 * Home's header, floating glass chrome. Phone: a Threads circle, the space
 * picker (with two or more spaces; the Kybern mark heads the page itself), and Tasks · Notes · Settings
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
      center={<SpaceTitle fallback={null} />}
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

/** The bottom edge clears this far up the composer card, as on the thread screen. */
const EDGE_CLEAR_AT = 0.5;
/** Room between Home's last content and the composer card once scrolled to the end. */
const DOCK_CLEARANCE = 16;

/** Home, or the page that gets a computer while there is none that lets this phone in. */
export default function Home() {
  const app = useApp();
  const view = useMachineView();
  const { projects, threads } = useLists(null);
  const { reachable } = homeReach(app.status, view.machines, usePrimaryPhase());
  const known = useConnectKnown() && app.ready;
  const block = useAnyConnectBlock(app.activeId);
  const screen = firstScreen({
    known,
    hasComputer: !!app.activeId || app.environments.length > 0,
    signedIn: !!useConnectDirectory(),
    removed: useConnectRemoved(),
    // A computer that answers, or one that is on its way: only a real refusal takes Home's place.
    reachable: app.status === "open" || (reachable && !block),
    hasCopies: projects.length > 0 || threads.length > 0,
    ...(block ? { problem: block.problem } : {}),
  });
  return screen === "home" ? <HomePage block={block?.problem} /> : <FirstScreenView screen={screen} problem={block?.problem} machine={block?.name} code={block?.code} />;
}

function HomePage({ block }: { block?: ProblemModel }) {
  const app = useApp();
  // Every linked machine's threads in the active space: the bento counts these, and Activity lists the same (`useSpaceLive`).
  const { lists, spaceProjects, live, isWorking } = useSpaceLive();
  const draft = useDraft();
  const { colors } = useTheme();
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(insets.top + HEADER_ROW);
  // The dock (card and the space under it) floats over the page; content scrolls under it.
  const [dockHeight, setDockHeight] = useState(0);
  const [cardHeight, setCardHeight] = useState(0);
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    scrollY.set(event.contentOffset.y);
  });
  const keyboardOffset = useComposerKeyboardOffset();
  const sendMotion = useSendTransition();
  // Focus is a ref, not state: leaving Home (a row pressed, a page pushed) must not re-render the whole of Home
  // while the next page slides in. What depends on focus runs again from the focus callback instead.
  const focused = useRef(true);
  const outgoing =
    sendMotion.outgoing?.sourceThreadId === DRAFT_SEND_THREAD
      ? sendMotion.outgoing
      : null;
  // The thread opens as soon as it exists, under the message still in the
  // air: the flight lands on the thread's own bubble (`SendTransition.tsx`),
  // so the page change and the flight never take turns.
  const openSent = useRef<() => void>(() => {});
  openSent.current = () => {
    if (focused.current && outgoing?.receipt)
      // On a wide layout the home screen is the detail pane, so swap it in place
      // rather than pushing another entry onto the detail stack.
      (regular ? router.navigate : router.push)({
        pathname: "/thread/[id]",
        params: { id: outgoing.receipt.threadId, created: "1" },
      });
  };
  useEffect(() => {
    openSent.current();
  }, [
    regular,
    outgoing?.receipt?.threadId,
    outgoing?.id,
  ]);
  const warmRecent = useRef<() => void>(() => {});
  useFocusEffect(
    useCallback(() => {
      // The first focus is the mount, which the effects below already cover; a return to Home runs them again.
      if (!focused.current) {
        focused.current = true;
        openSent.current();
        warmRecent.current();
      }
      return () => {
        focused.current = false;
      };
    }, []),
  );
  const [prompt, setPrompt] = useState("");
  // The computer the phone is at answers (`connected`), or another machine of the network does (`reachable`): Home
  // works either way, and only shows the way to Connections when nothing answers.
  const view = useMachineView();
  const { connected, reachable, reconnecting } = homeReach(app.status, view.machines, usePrimaryPhase());
  useEffect(() => {
    if (!connected && reachable) loadSpacesThroughNetwork();
  }, [connected, reachable, view.version]);
  // Home works in the active space: a draft project from another space gives way to this one's first.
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
  const bento = useMemo(() => homeBento(live, signals, isWorking, lists.activity), [live, signals, isWorking, lists.activity]);
  const openColumn = (key: HomeTileKey) => {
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
  warmRecent.current = () => prefetchThreads(recent);
  useEffect(() => {
    if (focused.current) prefetchThreads(recent);
  }, [recent]);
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
      />
    ),
    // The parts are rebuilt each render; their text is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contextParts.map((part) => `${part.kind}:${part.text}`).join("|"), reachable, project?.id, canWorktree, draft.worktree, draft.baseBranch, target],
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
    // A machine chosen only because the paired computer is away is not remembered for the project.
    if (target.show && target.chosen && !target.viaHome) pickMachine(target.key, target.chosen.machineId);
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
        scrollIndicatorInsets={{ top: headerHeight, bottom: dockHeight }}
        contentContainerStyle={{
          flexGrow: 1,
          // The outgoing bubble sits where the thread's transcript puts its
          // first message, so the flight lands on the rect the thread screen
          // then draws, with no step at the switch.
          paddingHorizontal: outgoing ? TRANSCRIPT_INSET.horizontal : PAGE_EDGE,
          paddingTop: headerHeight + (outgoing ? TRANSCRIPT_INSET.top : 12),
          // The last content scrolls clear of the composer card.
          paddingBottom: dockHeight + DOCK_CLEARANCE,
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
        }}
      >
        {outgoing ? (
          <UserMessageBubble
            block={outgoingBlock(outgoing)}
            threadId={outgoing.threadId}
            provisional
          />
        ) : (
          <View>
            {/* The mark, the bold greeting and one caption line. */}
            <View accessible={false} style={{ marginBottom: 18 }}>
              <Brand size={30} />
            </View>
            <T variant="largeTitle" accessibilityRole="header" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
              {greeting(new Date(now))}
            </T>
            {!reachable && !reconnecting && block ? (
              <View style={{ marginTop: 8 }}>
                <ErrorBanner error={block} onRetry={tryAgain} />
              </View>
            ) : (
            <T variant="footnote" tone="secondary" style={{ marginTop: 6 }}>
              {reachable
                ? homeCaption(new Date(now), counts, tasksToDo(spaceTasks))
                : reconnecting
                  ? `Reconnecting to ${activeEnvironment()?.name ?? "your computer"}…`
                  : `${activeEnvironment()?.name ?? "Your computer"} is offline. Your threads are safe; Kybern reconnects when it's back.`}
            </T>
            )}
            {!reachable && !reconnecting && !block ? (
              <View style={{ marginTop: 16, alignSelf: "flex-start" }}>
                <Button size="medium" onPress={() => router.push("/settings")} icon="arrow.right">
                  Check connection
                </Button>
              </View>
            ) : null}
            <View style={{ marginTop: 24 }}>
              <ConnectCards />
              <AppFileCard />
              <HomeBento bento={bento} onOpen={openColumn} />
            </View>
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
          </View>
        )}
      </Animated.ScrollView>
      {/* The dock floats over the page, as on the thread screen: the composer
          card, with where the new thread runs inside it, riding the keyboard
          with the column. The bottom edge lives behind the card only: solid
          at the screen edge and under the card's lower part, clear by the
          card's middle, never above it. iOS blurs under the ramp; Android
          fades without blur, same geometry. */}
      <View
        pointerEvents="box-none"
        onLayout={(e) => setDockHeight(Math.round(e.nativeEvent.layout.height))}
        style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
      >
        {dockHeight > 0 && cardHeight > 0 && (
          <ProgressiveEdge
            edge="bottom"
            blur={Platform.OS === "ios"}
            height={dockHeight - cardHeight + Math.round(cardHeight * EDGE_CLEAR_AT)}
            solid={dockHeight - cardHeight}
          />
        )}
        <View onLayout={(e) => setCardHeight(Math.round(e.nativeEvent.layout.height))}>
          <Composer
            onSend={send}
            context={context}
            disabled={!reachable || !project}
            prompt={prompt}
            onPromptConsumed={() => setPrompt("")}
          />
        </View>
        <ComposerBottomSpace />
      </View>
      </View>
      <HomeHeader scrollY={scrollY} onHeight={setHeaderHeight} />
    </KeyboardAvoidingView>
  );
}
