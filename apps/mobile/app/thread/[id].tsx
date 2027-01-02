import { tryAgain } from "../../src/features/connect/FirstScreen";
import { useConnectBlock } from "../../src/state/connectBlock";
import { createHistoryPagingGate, HISTORY_PREFETCH_SCREENS } from "../../../../packages/kybern-client/src/historyPaging";
import { isCoordinatorThread } from "../../../../packages/kybern-client/src/coordinator";
import { canSteer } from "../../../../packages/kybern-client/src/steering";
import { isChildThread, isSubagentThread, subagentThreadPhase } from "../../../../packages/kybern-client/src/subagents";
import { ChatFileContext } from "../../src/state/chatFileContext";
import { QueuedPrompts } from "../../src/features/QueuedPrompts";
import { FloatingHeader, GlassCircleButton, GlassPill, GlassSurface, HEADER_ROW, ProgressiveEdge } from "../../src/ui/glass";
import { ProviderMark } from "../../src/ui/ProviderMark";
import { ServiceTile } from "../../src/ui/ServiceTile";
import { useSandboxWaiting } from "../../src/features/Sandbox";
import { SandboxPanelLine, useSandboxPanel } from "../../src/features/SandboxPanel";
import { NotStarted } from "../../src/features/UserMessageBubble";
import { isSandboxQuestion, sandboxSpoken } from "../../src/state/sandbox";
import { sandboxPlaceholder } from "../../../../packages/kybern-client/src/sandboxes";
import { randomUUID } from "expo-crypto";
import {
  LegendList,
  type LegendListRef,
} from "@legendapp/list/react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { usePageSettled } from "../../src/navigation/PageSettled";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { KeyboardAvoidingView, KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ApprovalPanel, AsyncQuestions } from "../../src/features/Approvals";
import { SummonedCard } from "../../src/features/SummonedCard";
import { useSurfacedRequests } from "../../src/state/surfaced";
import { Composer, ComposerBottomSpace, useKeyboardSettle } from "../../src/features/Composer";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { ArchivedBar } from "../../src/features/ArchivedBar";
import { InboundBanner } from "../../src/features/InboundBanner";
import { InspectorColumn } from "../../src/features/Inspector";
import { TranscriptRow } from "../../src/features/Transcript";
import { LaunchChildren } from "../../src/features/WorkRow";
import { ThreadPanels } from "../../src/features/ThreadPanels";
import { QuestionAway, QuestionWatch, useBlockQuestions, useQuestionAway } from "../../src/features/WaitingQuestion";
import { replyToQuestion, touchQuestion } from "../../src/kui/questions";
import { QUESTION_COPY } from "../../../../packages/kybern-client/src/ui/question.ts";
import { glassEntering } from "../../src/ui/glass/motion";
import { useToastClearance } from "../../src/ui/Toast";
import { SubagentDivider, SubagentEndRow } from "../../src/features/SubagentDividers";
import { onEditPending, sendWithPending, settlePending, usePendingSends, withPending } from "../../src/state/pendingSends";
import { WorkspaceMenu, WorkspacePill } from "../../src/features/WorkspaceMenu";
import { BackToMain } from "../../src/features/BackToMain";
import { openAgents, useAgents } from "../../src/features/AgentsSheet";
import { SandboxAgentsRow } from "../../src/features/SandboxAgents";
import { HeldBubbles, useHeldMessages, useSenderName } from "../../src/features/HeldMessages";
import { ChildThreadBar } from "../../src/features/ChildThreadBar";
import { MachineGlyph } from "../../src/features/MachineGlyph";
import { MoveBanner } from "../../src/features/MoveBanner";
import { machineParity } from "../../src/state/machineActions";
import { threadMachineLine } from "../../src/state/threadMachineModel";
import { useLayout } from "../../src/state/layout";
import {
  connect,
  problemFor,
  loadThread,
  ensureThread,
  loadEarlier,
  machineHub,
  newChats,
  refresh,
  rpc,
  taskActive,
  threadMachine,
  useApp,
  useMachineView,
  useNewChat,
  useThread,
  useThreadConnection,
} from "../../src/state/runtime";
import type { ProblemModel } from "../../src/state/problems";
import { useLists } from "../../src/state/useLists";
import { markThreadContent } from "../../src/state/devTiming";
import { useSyncIndicator } from "../../src/state/useSyncIndicator";
import { NEW_CHAT_FAILED, PREPARING_WORKTREE, type NewChat } from "../../../../packages/kybern-client/src/newChat";
import { partToken } from "../../../../packages/kybern-client/src/composerTokens";
import { waitingLabel } from "../../../../packages/kybern-client/src/pendingSends";
import { moveBanner } from "../../../../packages/kybern-client/src/continueOn";
import { newThreadId } from "../../src/state/ids";
import { createTurnRows, type TurnRow } from "../../src/state/turnRows";
import { createWorkTree, type ThreadRow } from "../../src/features/workTreeModel";
import type { ContentPart, QueuedMessage, Thread, UserMessage } from "../../src/state/protocol";
import { isInlinePart } from "../../src/state/inlineMessage";
import {
  Empty,
  ErrorBanner,
  T,
  Tap,
  styles,
} from "../../src/ui/primitives";
import { ReconnectingLine } from "../../src/ui/Problem";
import { radius, useTheme } from "../../src/ui/theme";
import { Working, WorkingSlot } from "../../src/ui/Working";
import { useSendTransition } from "../../src/components/liquid/SendTransition";
import { TRANSCRIPT_INSET } from "../../src/components/liquid/sendGeometry";
import { createOutgoingProjection, type OutgoingSend } from "../../src/state/sendTransition";
import { jumpsToNewRows, keepsWorkingSlot, listFollows, SEND_HOLD_LIMIT_MS, sendHoldDone, startSendHold, stepSendHold, type SendHold } from "../../src/state/sendFollow";

const followOptions = { animated: false };
const anchorOptions = { data: true, size: true };
const viewabilityConfig = { id: "transcript", itemVisiblePercentThreshold: 1 };
const rowKey = (row: ThreadRow) => row.key;
const rowType = (row: ThreadRow) =>
  row.kind === "block" ? row.block.kind : row.kind === "member" ? `member:${row.block.kind}` : row.kind;

const messageText = (message: UserMessage) =>
  message.parts.filter((part) => part.type === "text" || isInlinePart(part)).map((part) => (part.type === "text" ? part.text : partToken(part) ?? "")).join("");
/** A message's images and files, which go back to the composer's tray rather than its text. */
const messageAttachments = (message: UserMessage) => message.parts.filter((part) => part.type !== "text" && !isInlinePart(part));
/** What a sent message says, for matching it with the copy the daemon recorded. */
const sentWords = (message: UserMessage) =>
  `${message.parts.filter((part) => part.type === "text").map((part) => part.text).join("").trim()}|${message.parts.filter((part) => part.type !== "text").length}`;

/**
 * The message the composer just sent appears once: its local bubble settles in place
 * when the daemon's copy arrives. The receipt names that copy by id; when it does not
 * (a create on another machine, an older daemon) or the id never shows up, the first
 * later user message with the same words is the one, so the local bubble cannot stay
 * as a second copy under the real one.
 */
function useSettledOutgoing(rows: readonly TurnRow[], outgoing: OutgoingSend | null): OutgoingSend | null {
  const userRows = useMemo(
    () => rows.flatMap((row) => (row.kind === "block" && row.block.kind === "user" ? [row.block] : [])),
    [rows],
  );
  const matchId = useMemo(() => {
    if (!outgoing?.receipt) return undefined;
    const named = outgoing.receipt.messageId;
    if (named && userRows.some((block) => block.id === named)) return undefined;
    const words = sentWords(outgoing.message);
    return userRows.find((block) => block.seq > outgoing.afterSeq && block.id !== outgoing.key && sentWords(block.message) === words)?.id;
  }, [userRows, outgoing]);
  return useMemo(
    () => (outgoing && matchId ? { ...outgoing, receipt: { ...outgoing.receipt!, messageId: matchId } } : outgoing),
    [outgoing, matchId],
  );
}

/** The thread's queued messages, the same array until they change. */
function useQueued(queue: readonly QueuedMessage[], threadId: string) {
  return useMemo(() => queue.filter((item) => item.thread_id === threadId), [queue, threadId]);
}

/** A new chat whose create failed: the message stays above, with Try again (same thread id) and Edit. */
function NewChatFailed({ chat, onEdit }: { chat: NewChat; onEdit: () => void }) {
  return (
    <View>
      <ErrorBanner
        error={chat.error || NEW_CHAT_FAILED}
        onRetry={() => void newChats.retry(chat.threadId)}
      />
      <Tap label="Edit message" onPress={onEdit} style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 16 }}>
        <T variant="label" tone="secondary">Edit message</T>
      </Tap>
    </View>
  );
}

/**
 * The thread's header, Synara-style floating chrome: a back circle (the sidebar
 * on a tablet), a glass title pill with the agent's mark and the title (tap: the
 * thread's details), and the trailing glass circles. Project, branch and machine
 * are in the pill's spoken label; with two or more machines the pill also shows
 * the machine's glyph. A thread in a sandbox shows the service's tile there
 * instead. Banners passed as children float under the row.
 */
function ThreadHeader({
  thread,
  threadId,
  onHeight,
  children,
}: {
  thread?: Thread | null;
  threadId: string;
  onHeight: (height: number) => void;
  children?: React.ReactNode;
}) {
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { regular, sidebarOpen, toggleSidebar, inspectorOpen, inspectorTab, toggleInspector } = useLayout();
  const project = thread ? lists.projectOf(thread) : undefined;
  // With two or more machines the pill also says where the thread runs (ADE-99 §2.2).
  const view = useMachineView();
  const hostId = thread ? machineHub().machineOfThread(thread.id) : undefined;
  const host = hostId && machineParity(hostId) ? view.machines.find((m) => m.machineId === hostId) : undefined;
  const hostLine = threadMachineLine(view.machines.length, host);
  const title = thread?.title || "New thread";
  const sandbox = thread?.sandbox;
  const where = [project?.name ?? "Workspace", thread?.worktree?.branch, sandbox ? sandboxSpoken(sandbox) : hostLine && host ? `runs ${hostLine}` : ""]
    .filter(Boolean)
    .join(", ");
  return (
    <FloatingHeader
      onHeight={onHeight}
      left={
        regular ? (
          !sidebarOpen ? (
            <GlassCircleButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} />
          ) : null
        ) : (
          <GlassCircleButton
            name="chevron.left"
            label="Back"
            onPress={() =>
              router.canGoBack()
                ? router.back()
                : thread?.parent_thread_id
                  ? // Opened straight into a delegated agent (a link, a notification): back is its main conversation.
                    router.replace({ pathname: "/thread/[id]", params: { id: thread.parent_thread_id } })
                  : router.replace("/")
            }
          />
        )
      }
      center={
        <GlassPill
          label={`${title}. ${where}`}
          hint="Opens thread details"
          onPress={() =>
            router.push({ pathname: "/thread-details", params: { threadId } })
          }
          style={{ maxWidth: "100%", paddingHorizontal: 14 }}
        >
          {thread && <ProviderMark kind={thread.provider.kind} size={16} />}
          <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
            {title}
          </T>
          {sandbox ? <ServiceTile service={sandbox.service} size={16} /> : hostLine && host ? <MachineGlyph glyph={host.glyph} size={13} /> : null}
        </GlassPill>
      }
      right={
        <View style={[styles.line, { gap: 8 }]}>
          {isCoordinatorThread(thread) && thread && (
            <GlassPill
              label="Project brief, setup and memory"
              onPress={() =>
                router.push({
                  pathname: "/project-space",
                  params: { projectId: thread.coordinator_project_id! },
                })
              }
              style={{ paddingHorizontal: 14 }}
            >
              <T variant="caption" style={{ fontWeight: "500" }}>
                Project
              </T>
            </GlassPill>
          )}
          {regular && (
            <GlassCircleButton
              name="sidebar.right"
              label={inspectorOpen ? "Hide inspector" : "Show inspector"}
              selected={inspectorOpen}
              onPress={() => toggleInspector(inspectorTab)}
            />
          )}
          <WorkspaceMenu thread={thread} />
        </View>
      }
    >
      {children}
    </FloatingHeader>
  );
}

/**
 * A strip of the footer that is not a control of its own (the way back to the
 * main conversation, a child's status, queued follow-ups, a move notice): it
 * floats on its own card like the capsule does, because no band of page colour
 * stands behind the footer above the composer.
 */
function FooterCard({ children }: { children: React.ReactNode }) {
  return (
    <View pointerEvents="box-none" style={{ width: "100%", maxWidth: 760, alignSelf: "center", paddingHorizontal: 16, paddingBottom: 6 }}>
      <GlassSurface radius={radius.lg} lift="small" clip style={{ paddingVertical: 2 }}>
        {children}
      </GlassSurface>
    </View>
  );
}

/** Where the bottom edge turns clear, as a share of the composer card's height from its bottom. */
const EDGE_CLEAR_AT = 0.5;

export default function ThreadScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const app = useApp();
  const snapshot = useThread(id);
  const sendMotion = useSendTransition();
  const sent =
    sendMotion.outgoing?.threadId === id ? sendMotion.outgoing : null;
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardSettle = useKeyboardSettle();
  const [footerHeight, setFooterHeight] = useState(230);
  const [dockHeight, setDockHeight] = useState(0);
  const [cardHeight, setCardHeight] = useState(0);
  // The floating header's own first guess (Home uses the same), so a thread opened
  // from a send lays out its first message where the flight landed it.
  const [headerHeight, setHeaderHeight] = useState(insets.top + HEADER_ROW);
  const [error, setError] = useState<ProblemModel | "">("");
  const [away, setAway] = useState(false);
  const [focused, setFocused] = useState(true);
  const [following, setFollowing] = useState(true);
  const [historyError, setHistoryError] = useState<ProblemModel | "">("");
  const expansions = useRef(new Map<string, boolean>()).current;
  const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // The computer is away: it reconnects by itself, and Try again asks it to now.
  const disconnected = useMemo(
    () => problemFor(Object.assign(new Error(app.error ?? "Disconnected"), { name: "ConnectionClosedError" }), "reach your computer", { machineId: app.activeId ?? undefined }),
    [app.error, app.activeId],
  );
  const projectRows = useMemo(() => createTurnRows(id), [id]);
  // Failed follow-ups stay as bubbles with Retry and Edit until the real message arrives.
  const pendingSent = usePendingSends(id);
  const lists = useLists(null);
  const thread = app.threads.find((t) => t.id === id) ?? snapshot.thread ?? lists.ownerOf(id)?.thread;
  // What waits for the thread's sandbox stands in the conversation too, not among the queued follow-ups.
  const sandboxed = useSandboxWaiting(thread, useQueued(app.queue, id), pendingSent);
  const shownSends = sandboxed.pending;
  const transcriptBlocks = useMemo(() => withPending(snapshot.blocks, shownSends), [snapshot.blocks, shownSends]);
  useEffect(() => settlePending(id, snapshot.blocks), [id, snapshot.blocks]);
  const baseRows = useMemo(
    () => projectRows(transcriptBlocks, expandedTurns),
    [projectRows, transcriptBlocks, expandedTurns],
  );
  const outgoing = useSettledOutgoing(baseRows, sent);
  const projectOutgoing = useMemo(() => createOutgoingProjection(), [id]);
  const outgoingRows = useMemo(
    () => projectOutgoing(baseRows, outgoing),
    [projectOutgoing, baseRows, outgoing],
  );
  // The folded work as the desktop's tree: "Worked for", runs, steps (`workTreeModel.ts`).
  const workTree = useMemo(() => createWorkTree(), [id]);
  const rows = useMemo(() => workTree(outgoingRows.rows, expandedTurns), [workTree, outgoingRows.rows, expandedTurns]);
  useEffect(() => {
    if (outgoing && outgoingRows.received) sendMotion.received(outgoing.id);
  }, [outgoing?.id, outgoingRows.received, sendMotion.received]);
  const list = useRef<LegendListRef>(null);
  // Questions asked with a block: they wait in the transcript, and the composer answers the first in words.
  const { asked, waiting: waitingInBlock, inBlock } = useBlockQuestions(snapshot.pendingApprovals, rows);
  const question = waitingInBlock[0]?.approval ?? null;
  const questionNow = useRef(question);
  questionNow.current = question;
  const listEnds = useRef({ header: 0, footer: 0 });
  const { away: questionAway, look, reveal } = useQuestionAway({
    list,
    waiting: waitingInBlock,
    header: headerHeight,
    footer: footerHeight,
    lead: () => headerHeight + TRANSCRIPT_INSET.top + listEnds.current.header,
    tail: () => listEnds.current.footer,
  });
  const touchDeadline = useCallback(() => {
    if (questionNow.current) touchQuestion(questionNow.current);
  }, []);
  const reducedMotion = useReducedMotion();
  // The footer's pills fade in when they come back, not with the page.
  const footerSeen = useRef(false);
  useEffect(() => {
    footerSeen.current = true;
  }, []);
  // Notices stand clear of the composer and what is stacked on it.
  useToastClearance(footerHeight, focused);
  const userScrolled = useRef(false);
  const historyGate = useMemo(() => createHistoryPagingGate(), [id]);
  const scrollGeometry = useRef({ distance: Infinity, height: 0 });
  const nearEnd = useRef(true);
  // Another thread in the same screen (a replace): start it fresh. Not on mount, where the state is already fresh: a
  // new empty set there rebuilt every row and re-rendered the transcript under the push's first frames.
  const shownId = useRef(id);
  useEffect(() => {
    if (shownId.current === id) return;
    shownId.current = id;
    setFollowing(true);
    setAway(false);
    userScrolled.current = false;
    expansions.clear();
    setExpandedTurns(new Set());
  }, [id, expansions]);
  const toggleWork = useCallback((turnId: string) => {
    userScrolled.current = true;
    setFollowing(false);
    setExpandedTurns((previous) => {
      const next = new Set(previous);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);
  const settled = usePageSettled();
  const { regular: layoutRegular } = useLayout();
  // The thread's own machine: its connection drives loading, paging, the banner and the composer (#245).
  const connection = useThreadConnection(id);
  const blocked = useConnectBlock(connection.machineId)?.problem;
  // Only a thread with no copy on the phone waits on screen, and only a load slower than 400 ms shows it (#248).
  const syncing = useSyncIndicator(!snapshot.loaded && connection.open);
  // Development builds time a tap on a thread row to the first transcript content (`state/devTiming.ts`).
  useEffect(() => {
    if (snapshot.loaded && snapshot.blocks.length) markThreadContent(id, snapshot.blocks.length);
  }, [id, snapshot.loaded, snapshot.blocks.length]);
  const chat = useNewChat(id);
  const [editPrompt, setEditPrompt] = useState("");
  const [editAttachments, setEditAttachments] = useState<ContentPart[] | undefined>(undefined);
  // The daemon made this chat under its own id (an older daemon ignores ours): follow it.
  // `swap`: the replacement is the same conversation, so it appears in place (no push).
  useEffect(() => {
    if (chat?.adoptedId)
      router.replace({ pathname: "/thread/[id]", params: { id: chat.adoptedId, swap: "1" } });
  }, [chat?.adoptedId]);
  const fileContext = useMemo(() => ({ threadId: id, projectId: thread?.project_id }), [id, thread?.project_id]);
  // A sandbox takes every message through its queue: the one just sent is on screen already.
  const queued = sandboxed.queued.filter((q) => !thread?.sandbox || q.id !== outgoing?.receipt?.messageId);
  // Messages another thread could not deliver by itself wait at the transcript's end.
  const agents = useAgents(thread, snapshot.tasks, { active: focused });
  const { held, resolved: heldResolved } = useHeldMessages(thread?.id, thread?.last_seq ?? 0);
  const senderName = useSenderName(agents.children);
  // Requests of the agents this thread started, at any depth: answered here, one at a time after the thread's own.
  const surfaced = useSurfacedRequests(id, agents.children);
  // What the thread's sandbox needs before it can go on: the composer grows into it.
  const sandboxPanel = useSandboxPanel({ thread, own: snapshot.pendingApprovals, surfaced: surfaced[0], waiting: sandboxed.hasWaiting });
  const { panel } = sandboxPanel;
  const subagent = isSubagentThread(thread);
  const subagentWorking = !!thread && subagent && subagentThreadPhase(thread) === "working";
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      if (connection.open)
        void ensureThread(id).catch((e) => setError(problemFor(e, "open this conversation", { params: { thread_id: id } })));
      return () => setFocused(false);
    }, [id, connection.open]),
  );
  const stop = useCallback(() => {
    void rpc("threads.interrupt", { thread_id: id }).catch((e) =>
      setError(problemFor(e, "stop the agent", { params: { thread_id: id } })),
    );
  }, [id]);
  const renderItem = useCallback(
    ({ item }: { item: ThreadRow }) => (
      // A view of its own carries the row's place. Android folds plain views into their child, and when that child fades in
      // (a card), Reanimated 4.7.1 drops a move that comes before its first frame: the card stayed where the list had first
      // guessed it (software-mansion/react-native-reanimated#10806, fixed natively in 4.7.2).
      <View collapsable={false}>
        <TranscriptRow
          row={item}
          threadId={id}
          focused={focused}
          expansions={expansions}
          onToggleWork={toggleWork}
        />
      </View>
    ),
    [id, focused, expansions, toggleWork],
  );
  const moveList = useCallback((go: () => Promise<unknown> | undefined) => {
    touched.current = true;
    userScrolled.current = true;
    setFollowing(false);
    // The list has stopped following by the next frame.
    requestAnimationFrame(() => void Promise.resolve(go()).then(() => setFollowing(nearEnd.current)));
  }, []);
  const showQuestion = useCallback((key: string, approvalId: string) => moveList(() => reveal(key, approvalId)), [moveList, reveal]);
  const jump = useCallback(() => {
    arriving.current = true;
    setFollowing(true);
    userScrolled.current = false;
    setAway(false);
    list.current?.scrollToEnd({ animated: false });
  }, []);
  // A send settles before the list follows again (`state/sendFollow.ts`): no jump to an
  // estimated end, then one animated scroll once the row is measured and the keyboard is down.
  // `holding` is derived in render so the very render that adds the row already stops following.
  const [releasedSend, setReleasedSend] = useState<number | null>(null);
  const [workingSlotKept, setWorkingSlotKept] = useState(false);
  const holding = !!outgoing && releasedSend !== outgoing.id;
  const sendHold = useRef<SendHold | null>(null);
  const holdFlight = sendMotion.hold;
  const releaseSend = useCallback((id: number) => {
    if (sendHold.current?.id !== id) return;
    sendHold.current = null;
    // The flight over the new row may land now: the row is where it stays.
    holdFlight(id, false);
    setReleasedSend(id);
    setFollowing(true);
    userScrolled.current = false;
    setAway(false);
    requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
  }, [holdFlight]);
  const stepSend = useCallback(
    (event: Parameters<typeof stepSendHold>[1]) => {
      const hold = sendHold.current;
      if (!hold) return;
      sendHold.current = stepSendHold(hold, event);
      if (sendHoldDone(sendHold.current)) releaseSend(hold.id);
    },
    [releaseSend],
  );
  useEffect(() => {
    if (!outgoing) return;
    const { id: sendId, key } = outgoing;
    // Android's scroll view clamps its offset as the keyboard frees room, which is what settles
    // the list onto the bubble; iOS keeps the offset, so there the list follows the keyboard itself.
    sendHold.current = startSendHold(sendId, key, Platform.OS === "android" && KeyboardController.isVisible());
    holdFlight(sendId, true);
    const hidden = KeyboardEvents.addListener("keyboardDidHide", () => stepSend({ type: "keyboard-hidden" }));
    const limit = setTimeout(() => releaseSend(sendId), SEND_HOLD_LIMIT_MS);
    return () => {
      hidden.remove();
      clearTimeout(limit);
      // A list that goes away never keeps a flight in the air.
      holdFlight(sendId, false);
    };
  }, [outgoing?.id]);
  const arriveSend = sendMotion.arrive;
  const onListLoad = useCallback(() => arriveSend(id), [arriveSend, id]);
  // A thread opens at its end, and what is drawn a moment later (an interactive block, a picture) moves that end after
  // the list has settled on it. Until the first touch the end is still where the reader is.
  const touched = useRef(false);
  const settling = useRef(0);
  const secondLook = useRef<ReturnType<typeof setTimeout>>(undefined);
  const answered = useRef("");
  const opening = useRef(true);
  opening.current = following && !holding && thread?.status !== "running";
  // The same for what arrives at the end later: a question's block grows from nothing to a screenful in one step, which
  // the list's own follow loses. The end holds until the reader touches the list. Their own message has its own scroll.
  const arriving = useRef(false);
  const last = rows[rows.length - 1];
  const end = last ? rowKey(last) : "";
  const endBefore = useRef(end);
  if (endBefore.current !== end) {
    endBefore.current = end;
    arriving.current = !(last?.kind === "block" && last.block.kind === "user");
  }
  const follows = useRef(true);
  follows.current = listFollows(following, holding);
  const onItemSizeChanged = useCallback(
    ({ itemKey }: { itemKey: string }) => {
      look();
      stepSend({ type: "sized", key: itemKey });
      if (itemKey === answered.current) {
        answered.current = "";
        requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
        return;
      }
      const holds = () => (!touched.current && opening.current) || (arriving.current && follows.current);
      if (settling.current || !holds()) return;
      const pin = () => {
        if (holds()) list.current?.scrollToEnd({ animated: false });
      };
      settling.current = requestAnimationFrame(() => {
        settling.current = 0;
        pin();
        // Android may lay the grown row out after this frame: the scroll stopped at the old end, and the list can't tell.
        clearTimeout(secondLook.current);
        secondLook.current = setTimeout(pin, 120);
      });
    },
    [stepSend, look],
  );
  useEffect(() => {
    touched.current = false;
    saidBefore.current = null;
    answered.current = "";
    return () => {
      cancelAnimationFrame(settling.current);
      settling.current = 0;
      clearTimeout(secondLook.current);
    };
  }, [id]);
  // When a turn ends, completed work folds into a single row and the iOS list can
  // strand its native scroll anchor at the top. If the reader was following the
  // output, re-pin them to the end so they land on the final answer, not row one.
  const wasRunning = useRef(false);
  useEffect(() => {
    const running =
      thread?.status === "running" || thread?.status === "awaiting-approval";
    if (wasRunning.current && !running && following && jumpsToNewRows(Platform.OS)) jump();
    wasRunning.current = running;
  }, [thread?.status, following, jump]);
  // An answer given in the transcript (a choice, a question) is a message without a composer's flight: a following
  // reader is taken to it once its row has a size, as after a send.
  const lastSaid = useMemo(() => rows.findLast((row) => row.kind === "block" && row.block.kind === "user"), [rows]);
  const saidKey = lastSaid ? rowKey(lastSaid) : "";
  const saidBefore = useRef<string | null>(null);
  useEffect(() => {
    const before = saidBefore.current;
    if (!saidKey) return;
    saidBefore.current = saidKey;
    if (!before || before === saidKey || !following || outgoing || !touched.current) return;
    answered.current = saidKey;
    requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
  }, [saidKey]);
  // Rows can still arrive after that (the outside-change warning follows the turn's
  // end); keep a following reader on them instead of leaving them under the pills.
  useEffect(() => {
    if (end && following && !holding && !wasRunning.current && jumpsToNewRows(Platform.OS)) jump();
  }, [end]);
  // A held message arrived (or left) at the end: a following reader keeps seeing the end.
  useEffect(() => {
    if (following && !holding) requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
  }, [held.length]);
  const steeringAttempt = useRef<{ signature: string; id: string } | null>(
    null,
  );
  const steer = useCallback(
    async (message: UserMessage) => {
      const signature = JSON.stringify([id, message]);
      if (steeringAttempt.current?.signature !== signature)
        steeringAttempt.current = { signature, id: randomUUID() };
      const receipt = await rpc("threads.steer", {
        thread_id: id,
        id: steeringAttempt.current.id,
        message,
      });
      steeringAttempt.current = null;
      jump();
      return { threadId: id, messageId: receipt.message_id };
    },
    [id, jump],
  );
  const subagentAttempt = useRef<{ signature: string; id: string } | null>(null);
  const send = useCallback(
    async (message: UserMessage) => {
      // Words typed while a block waits are its answer; anything else is a message, as ever.
      const answer = questionNow.current && replyToQuestion(questionNow.current, message);
      if (answer) {
        await answer;
        jump();
        return;
      }
      // A provider subagent takes messages at its next tool call, not as a turn.
      if (subagent) {
        const signature = JSON.stringify([id, message]);
        if (subagentAttempt.current?.signature !== signature)
          subagentAttempt.current = { signature, id: randomUUID() };
        const result = await rpc("subagents.send", { thread_id: id, id: subagentAttempt.current.id, message });
        if (result.status === "failed")
          throw new Error(result.error ?? "Not delivered: the subagent has finished. Send it to the main conversation instead.");
        subagentAttempt.current = null;
        return;
      }
      // A new chat the daemon has not made yet: an edited first message goes through its create
      // again (same thread id), and a follow-up waits for the create to finish first.
      if (newChats.uncreated(id)) {
        if (newChats.get(id)!.state === "failed") {
          const messageId = newThreadId();
          const done = await newChats.retry(id, { message, messageId });
          if (done?.state === "failed") throw new Error(done.error);
          return { threadId: id, messageId };
        }
        // Queued for a machine that is away: there is no thread to send into until it takes the chat.
        if (newChats.get(id)!.state === "waiting") throw new Error(`${waitingLabel(newChats.get(id)!.machineName ?? "that machine")}. You can send again once it has the chat.`);
        const done = await newChats.retry(id);
        if (done?.state === "failed") throw new Error(done.error);
      }
      if (
        thread?.status === "running" ||
        thread?.status === "awaiting-approval"
      ) {
        await rpc("queue.add", { thread_id: id, id: randomUUID(), message });
        await refresh(threadMachine(id));
      } else {
        // A failed send stays in the transcript as a bubble with Try again and Edit.
        const receipt = await sendWithPending(id, message);
        return receipt ? { threadId: id, messageId: receipt.message_id } : undefined;
      }
      jump();
    },
    [id, thread?.status, jump, subagent],
  );
  useEffect(
    () =>
      onEditPending(id, (message) => {
        setEditPrompt(messageText(message));
        setEditAttachments(messageAttachments(message));
      }),
    [id],
  );
  const earlier = () => {
    setFollowing(false);
    setHistoryError("");
    void loadEarlier(id).catch((e) => setHistoryError(problemFor(e, "load earlier messages", { params: { thread_id: id } })));
  };
  const prefetchEarlier = () => {
    const geometry = scrollGeometry.current;
    if (historyGate.claim(snapshot.nextBeforeSeq, geometry.distance, geometry.height,
      focused && userScrolled.current && !snapshot.loadingEarlier && !historyError && connection.open)) earlier();
  };
  // Stable identities so a re-render from a sidebar/inspector toggle does not
  // hand the list new style objects and reset its scroll offset.
  const listContentStyle = useMemo(
    () => ({
      paddingHorizontal: TRANSCRIPT_INSET.horizontal,
      paddingBottom: footerHeight + 16,
      paddingTop: headerHeight + TRANSCRIPT_INSET.top,
      width: "100%" as const,
      maxWidth: 760,
      alignSelf: "center" as const,
    }),
    [headerHeight, footerHeight],
  );
  const listIndicatorInsets = useMemo(
    () => ({ top: headerHeight, bottom: footerHeight }),
    [headerHeight, footerHeight],
  );
  // The bottom bar grew or shrank (a status strip, queued prompts): a following
  // reader stays on the last line instead of having it slide under the bar.
  useEffect(() => {
    // A send that clears the composer is the hold's to finish: the shrinking footer and
    // the closing keyboard settle the list onto the new bubble by themselves.
    if (following && !holding) requestAnimationFrame(() => list.current?.scrollToEnd({ animated: false }));
  }, [footerHeight]);
  const starting = sandboxed.line;
  const running = !!starting || thread?.status === "running" || thread?.status === "awaiting-approval";
  // "Working on it" keeps its place at the end from the send on (`keepsWorkingSlot`): derived in render, so the
  // render that adds the outgoing bubble already holds the slot and the bubble lands where it stays.
  const workingSlot = keepsWorkingSlot(workingSlotKept, { running, sending: !!outgoing });
  if (workingSlot && !workingSlotKept) setWorkingSlotKept(true);
  return (
    <ChatFileContext value={fileContext}><KeyboardAvoidingView
      behavior="padding"
      style={{ flex: 1, flexDirection: "row", backgroundColor: colors.background }}
    >
      <View style={{ flex: 1 }}>
        <View style={{ flex: 1 }}>
          {asked.map(({ approval }) => (
            <QuestionWatch key={approval.id} approval={approval} focused={focused} />
          ))}
          {!snapshot.loaded ? (
            <View
              style={{ paddingTop: headerHeight + 50, paddingHorizontal: 24 }}
            >
              {syncing && !error && <Working label="Loading conversation" active={focused} />}
              <ErrorBanner
                error={error}
                onRetry={() => {
                  setError("");
                  void loadThread(id).catch((e) => setError(problemFor(e, "load this conversation", { params: { thread_id: id } })));
                }}
              />
            </View>
          ) : (
            // The rows of the agents this thread started find them here: the main list leaves them out.
            <NotStarted value={thread?.sandbox?.stage === "failed" ? sandboxed.first : null}>
            <LaunchChildren.Provider value={agents.children}>
            <LegendList
              key={id}
              ref={list}
              data={rows}
              keyExtractor={rowKey}
              getItemType={rowType}
              renderItem={renderItem}
              extraData={focused}
              viewabilityConfig={viewabilityConfig}
              initialScrollAtEnd
              estimatedItemSize={170}
              // The screenful at the end while the push slides in; the rows past it once it lands.
              drawDistance={settled ? 400 : 0}
              recycleItems={false}
              maintainScrollAtEnd={listFollows(following, holding) ? followOptions : false}
              onItemSizeChanged={onItemSizeChanged}
              // A send from Home lands on this thread's bubble once the list shows it.
              onLoad={onListLoad}
              maintainScrollAtEndThreshold={0.05}
              // iOS keeps a native anchor across mounting transactions. Toggling
              // it during a drag changes native child retention and can reuse a
              // stale virtual-list anchor, sending the scroll offset to the top.
              maintainVisibleContentPosition={
                Platform.OS === "ios" || !following ? anchorOptions : false
              }
              contentInsetAdjustmentBehavior="never"
              scrollIndicatorInsets={listIndicatorInsets}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={listContentStyle}
              onTouchStart={() => {
                touched.current = true;
                arriving.current = false;
              }}
              onScrollBeginDrag={() => {
                userScrolled.current = true;
                setFollowing(false);
                prefetchEarlier();
              }}
              onScrollEndDrag={() => {
                setFollowing(nearEnd.current);
              }}
              onMomentumScrollEnd={() => {
                setFollowing(nearEnd.current);
              }}
              onScroll={(e) => {
                look();
                const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                scrollGeometry.current = { distance: contentOffset.y, height: layoutMeasurement.height };
                if (!userScrolled.current) return;
                prefetchEarlier();
                const near =
                  contentSize.height -
                    contentOffset.y -
                    layoutMeasurement.height <
                  24;
                nearEnd.current = near;
                if (!near) setFollowing(false);
                setAway(!near);
              }}
              scrollEventThrottle={16}
              onLayout={(event) => { scrollGeometry.current.height = event.nativeEvent.layout.height; look(); }}
              onMetricsChange={({ headerSize, footerSize }) => { listEnds.current = { header: headerSize, footer: footerSize }; look(); }}
              onStartReached={({ distanceFromStart }) => {
                scrollGeometry.current.distance = distanceFromStart;
                prefetchEarlier();
              }}
              onStartReachedThreshold={HISTORY_PREFETCH_SCREENS}
              ListHeaderComponent={
                snapshot.nextBeforeSeq !== null ? (
                  <View style={{ paddingVertical: 12, minHeight: 44 }}>
                    {historyError ? <ErrorBanner error={historyError} onRetry={earlier} /> :
                      <T variant="caption" tone="secondary" accessibilityLiveRegion="polite">
                        {snapshot.loadingEarlier ? "Loading earlier messages…" : "Scroll up for earlier messages"}
                      </T>}
                  </View>
                ) : subagent && thread ? (
                  <SubagentDivider thread={thread} />
                ) : null
              }
              ListEmptyComponent={
                <Empty
                  icon="text.bubble"
                  title="New thread"
                  detail="Tell your agent what to work on."
                />
              }
              ListFooterComponent={
                // Moves as the rows get their sizes, and holds cards that fade in: see `renderItem`.
                <View collapsable={false} style={{ gap: 16 }}>
                  {subagent && thread && <SubagentEndRow thread={thread} />}
                  {chat?.state === "failed" && (
                    <NewChatFailed chat={chat} onEdit={() => { setEditPrompt(messageText(chat.message)); setEditAttachments(messageAttachments(chat.message)); }} />
                  )}
                  <ErrorBanner
                    error={error}
                    onRetry={() => {
                      setError("");
                      void loadThread(id).catch((e) => setError(problemFor(e, "load this conversation", { params: { thread_id: id } })));
                    }}
                  />
                  {snapshot.pendingApprovals
                    .filter(
                      (a) =>
                        !isSandboxQuestion(a) &&
                        !snapshot.blocks.some(
                          (b) =>
                            b.kind === "approval" && b.approval.id === a.id,
                        ),
                    )
                    .map((a) => (
                      <ApprovalPanel key={a.id} approval={a} />
                    ))}
                  {!subagent && surfaced[0] && !isSandboxQuestion(surfaced[0].approval) && (
                    <SummonedCard
                      key={surfaced[0].approval.id}
                      threadId={id}
                      request={surfaced[0]}
                      list={list}
                      header={headerHeight}
                      footer={footerHeight}
                      ready={focused && settled && !holding}
                      moveList={moveList}
                    />
                  )}
                  <ThreadPanels thread={thread} />
                  {snapshot.pendingQuestions?.map((q) => (
                    <AsyncQuestions key={q.id} request={q} threadId={id} />
                  ))}
                  <HeldBubbles held={held} senderName={senderName} onResolved={heldResolved} />
                  <SandboxAgentsRow threadId={id} childThreads={agents.children} active={focused} onPress={() => openAgents(id, "agents")} />
                  {workingSlot && !subagent && (
                    // A waiting block says so itself.
                    <WorkingSlot shown={running && !inBlock}>
                      <Working
                        label={
                          chat?.state === "waiting"
                            ? waitingLabel(chat.machineName ?? "that machine")
                            : chat?.worktree && chat.state === "creating"
                              ? PREPARING_WORKTREE
                              : sandboxPanel.asks
                                ? (starting ?? "Waiting for you")
                              : snapshot.pendingApprovals.length || thread?.status === "awaiting-approval"
                                ? "Waiting for your approval"
                                : snapshot.pendingQuestions?.length
                                  ? "Waiting for your answer"
                                  : starting ?? "Working on it"
                        }
                        active={focused && running}
                      />
                    </WorkingSlot>
                  )}
                </View>
              }
            />
            </LaunchChildren.Provider>
            </NotStarted>
          )}
        </View>
        <ThreadHeader thread={thread} threadId={id} onHeight={setHeaderHeight}>
          {/* A drop or a return to the app shows nothing at first, then a quiet line; offline only if it stays away. */}
          {!connection.open && connection.phase !== "settling" && (
            <View style={{ paddingHorizontal: 24, paddingTop: 4 }}>
              {connection.phase === "reconnecting" || connection.phase === "live" ? (
                <ReconnectingLine name={connection.name} />
              ) : (
                <ErrorBanner
                  error={blocked ?? (connection.remote ? `${connection.name} is offline. This conversation is read-only until it is back.` : disconnected)}
                  onRetry={() => {
                    if (blocked) tryAgain();
                    else if (connection.remote && connection.machineId) void machineHub().retry(connection.machineId).catch(() => {});
                    else connect(app.activeId);
                  }}
                />
              )}
            </View>
          )}
        </ThreadHeader>
        <Animated.View
          pointerEvents="box-none"
          onLayout={(e) => setFooterHeight(e.nativeEvent.layout.height)}
          style={[{ position: "absolute", bottom: 0, left: 0, right: 0 }, keyboardSettle]}
        >
          {((layoutRegular && thread?.parent_thread_id) || thread?.subagent || thread?.delegation) && (
            <FooterCard>
              {/* On a phone the header's back button is the way to the main conversation; iPad has no back button. */}
              {layoutRegular ? <BackToMain thread={thread} /> : null}
              {(thread?.subagent || thread?.delegation) && (
                <View style={{ paddingHorizontal: 20 }}>
                  <ChildThreadBar thread={thread} />
                </View>
              )}
            </FooterCard>
          )}
          {/* The tools and what is queued give way while the panel is up: it stands where they are, and grows over them at once. */}
          {!panel && (
            <Animated.View
              pointerEvents="box-none"
              entering={footerSeen.current ? glassEntering({ from: "below", reduced: reducedMotion }) : undefined}
            >
              <WorkspacePill
                threadId={id}
                activeTasks={snapshot.tasks.filter(taskActive).length}
                childThreads={agents.children}
                waiting={held.length}
                onJumpToLatest={away ? jump : undefined}
              />
            </Animated.View>
          )}
          {!panel && queued.length > 0 && (
            <FooterCard>
              <QueuedPrompts items={queued} />
            </FooterCard>
          )}
          {moveBanner(thread) && (
            <FooterCard>
              <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
                <MoveBanner thread={thread} />
              </View>
            </FooterCard>
          )}
          {thread?.inbound && (
            <FooterCard>
              <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
                <InboundBanner thread={thread} />
              </View>
            </FooterCard>
          )}
          {sandboxPanel.folded && (
            <FooterCard>
              <SandboxPanelLine {...sandboxPanel.folded} />
            </FooterCard>
          )}
          {!panel && questionAway && (
            <Animated.View key={questionAway.approval.id} pointerEvents="box-none" entering={glassEntering({ from: "below", reduced: reducedMotion })}>
              <FooterCard>
                <QuestionAway approval={questionAway.approval} place={questionAway.place} onShow={() => showQuestion(questionAway.key, questionAway.approval.id)} />
              </FooterCard>
            </Animated.View>
          )}
          {/* The dock: the composer card and the space under it. The bottom edge
              lives behind the card only: solid at the screen edge (and under the
              card's lower part), clear by the card's middle, so it never reaches
              the pills above. It rides the keyboard with the dock. iOS blurs
              under the ramp; Android fades without blur, same geometry. */}
          <View onLayout={(e) => setDockHeight(Math.round(e.nativeEvent.layout.height))}>
          {dockHeight > 0 && cardHeight > 0 && (
            <ProgressiveEdge
              edge="bottom"
              blur={Platform.OS === "ios"}
              height={dockHeight - cardHeight + Math.round(cardHeight * EDGE_CLEAR_AT)}
              solid={dockHeight - cardHeight}
            />
          )}
          <View onLayout={(e) => setCardHeight(Math.round(e.nativeEvent.layout.height))}>
            {thread?.status === "archived" && !isChildThread(thread) && !thread.moved ? (
              <ArchivedBar threadId={id} disabled={!connection.open} />
            ) : (
              <Composer
                thread={thread}
                onSteer={thread && !subagent && canSteer(thread.provider) ? steer : undefined}
                disabled={
                  !connection.open ||
                  !snapshot.loaded ||
                  thread?.status === "archived" ||
                  !!thread?.moved ||
                  !!thread?.inbound ||
                  (subagent && !subagentWorking && !question)
                }
                placeholder={
                  thread?.moved
                    ? "This thread is moving or has moved to another machine"
                    : thread?.inbound
                      ? "This thread takes no messages"
                      : question
                      ? QUESTION_COPY.placeholder
                      : subagent
                      ? subagentWorking
                        ? "Message this subagent…"
                        : "This subagent has finished"
                      : thread?.sandbox
                        ? sandboxPlaceholder(thread.sandbox)
                        : undefined
                }
                onStop={subagent ? undefined : stop}
                onSend={send}
                answering={!!question}
                onType={question ? touchDeadline : undefined}
                prompt={editPrompt}
                promptAttachments={editAttachments}
                onPromptConsumed={() => { setEditPrompt(""); setEditAttachments(undefined); }}
                panel={panel}
                onFoldPanel={sandboxPanel.onFold}
                focusKey={sandboxPanel.focusKey || undefined}
              />
            )}
          </View>
          <ComposerBottomSpace />
          </View>
        </Animated.View>
      </View>
      <InspectorColumn threadId={id} />
    </KeyboardAvoidingView></ChatFileContext>
  );
}
