// One thread row for the Threads inbox, the iPad sidebar and Home's "Pick up a thread", after the owner's reference
// (Synara's Activity) and T3 Code's thread list:
//
//   [mark] Title, one line, label weight ………………………  ● Working     full row, 60 pt
//          📁 project   💻 machine (two or more machines)
//
//   [mark] Older title ………………………………………………………  3d          slim row (Recent's tail), 44 pt, full ink
//
// Only an offline machine dims a row (`threadRowInk.ts`), and the row then says "Offline".
//
// The trailing slot is the status, a dot and a short label (`STATUS_LABEL`, in T3 Code's order: Approval, Needs
// input, Working, Failed, Done): accent for a request or an unseen finish, red for a failure, a breathing accent dot
// while the agent works; without a status, the time. The iPad sidebar's narrow column keeps the dot on the right and
// puts the label under the title. No cards, no hairlines; the long-press lifts the row and opens the thread menu
// (pin, read state, archive with undo); the phone list keeps its swipes.
import { threadAttention } from "../../../../packages/kybern-client/src/threadAttention";
import { childState, delegationRoleLabel } from "../../../../packages/kybern-client/src/delegations";
import { router } from "expo-router";
import { memo, useEffect, useState, type ReactNode } from "react";
import { AppState, Platform, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { attentionSignals, dismissAttention, markRead, markUnread, useListState } from "../state/listState";
import { count } from "../state/format";
import { providerDisplayName, type Thread, type ThreadActivitySummary } from "../state/protocol";
import type { ThreadMachine } from "../state/machineLists";
import { errorText, isThreadCached, mutateThread, refresh, threadHasActivity, useAppActivity, warmThread } from "../state/runtime";
import { sameThreadRow } from "./threadRowMemo";
import { rowInk } from "./threadRowInk";
import { markThreadTap } from "../state/devTiming";
import { relativeTime, type ThreadRow } from "../state/threadList";
import { MASS } from "../components/liquid/motion";
import { ContextMenu } from "../ui/ActionMenu";
import { Swipeable, type SwipeAction } from "../ui/List";
import type { MenuItem } from "../ui/menuModel";
import { Icon, styles, T, Tap } from "../ui/primitives";
import type { IconName } from "../ui/icons";
import { ProviderMark } from "../ui/ProviderMark";
import { radius, useTheme } from "../ui/theme";
import { useSettings } from "../state/settings";
import { originLabel } from "../../../../packages/kybern-client/src/forkMachine";
import { archiveThread, threadMenuItems } from "./threadActions";
import { rowStatus, STATUS_LABEL, STATUS_SPOKEN, type RowStatus } from "./inboxModel";
import { SectionHeader } from "../ui/List";

const untitled = (thread: Thread) => thread.title.trim() || "Untitled thread";

type RowState = RowStatus | null;

const DOT = 8;

function Dot({ color }: { color: string }) {
  return <View accessible={false} style={{ width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: color }} />;
}

const pulse = {
  "0%": { opacity: 1, transform: [{ scale: 1 }] },
  "50%": { opacity: 0.35, transform: [{ scale: 0.7 }] },
  "100%": { opacity: 1, transform: [{ scale: 1 }] },
};

/** The working dot: a slow breath, still with Reduce Motion and while the app is in the background. */
function PulseDot({ color }: { color: string }) {
  const reduced = useReducedMotion();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setForeground(s === "active"));
    return () => sub.remove();
  }, []);
  return (
    <Animated.View
      accessible={false}
      style={{
        width: DOT,
        height: DOT,
        borderRadius: DOT / 2,
        backgroundColor: color,
        animationName: pulse,
        animationDuration: 1600,
        animationIterationCount: "infinite",
        animationTimingFunction: "ease-in-out",
        animationPlayState: reduced || !foreground ? "paused" : "running",
      }}
    />
  );
}

/** The status dot: breathing while the agent works, red for a failure, accent otherwise. */
function StatusDot({ state }: { state: RowStatus }) {
  const { colors } = useTheme();
  if (state === "working") return <PulseDot color={colors.accent} />;
  return <Dot color={state === "failed" ? colors.negative : colors.accent} />;
}

/** The status label's tone: what asks for the reader is tinted, the rest stays quiet. */
const labelTone = (state: RowStatus) => (state === "failed" ? "negative" : state === "approval" || state === "input" ? "accent" : "secondary");

/** The status as a dot and its short label. */
function StatusLabel({ state, dot = true }: { state: RowStatus; dot?: boolean }) {
  return (
    <View style={[styles.line, { gap: 6, flexShrink: 0 }]}>
      {dot ? <StatusDot state={state} /> : null}
      <T variant="caption" tone={labelTone(state)} numberOfLines={1}>
        {STATUS_LABEL[state]}
      </T>
    </View>
  );
}

function Trailing({ state, thread, slim, child, compact, offline }: { state: RowState; thread: Thread; slim: boolean; child: boolean; compact: boolean; offline: boolean }) {
  const { colors } = useTheme();
  // The narrow sidebar puts the label under the title; the dot stays in the column.
  if (state) return compact && !slim ? <StatusDot state={state} /> : <StatusLabel state={state} />;
  if (child) return null;
  if (thread.pinned && !slim) return <Icon name="pin.fill" size={12} color={colors.muted} />;
  if (offline)
    return (
      <T variant="caption" tone="secondary">
        Offline
      </T>
    );
  return (
    <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
      {relativeTime(thread.updated_at)}
    </T>
  );
}

/** One piece of the meta line: a 13 pt icon and a word. */
function Meta({ icon, text }: { icon: "folder" | "laptopcomputer"; text: string }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.line, { gap: 5, flexShrink: 1, minWidth: 0 }]}>
      <Icon name={icon} size={13} color={colors.muted} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {text}
      </T>
    </View>
  );
}

type LongPress = Parameters<Parameters<typeof ContextMenu>[0]["children"]>[0]["onLongPress"];

/**
 * While its menu is open the row lifts off the list as a raised card (the reference's pressed row): a little larger,
 * on the surface colour with a soft shadow, on the liquid mass spring. Reduce Motion: no scale, the card alone.
 */
function Lift({ active, children }: { active: boolean; children: ReactNode }) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const lift = useSharedValue(0);
  useEffect(() => {
    // A row mounts at rest: no spring to start for every row of a new list.
    if (!active && lift.get() === 0) return;
    lift.set(withSpring(active ? 1 : 0, MASS));
  }, [active, lift]);
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: reduced ? 1 : 1 + lift.get() * 0.025 }],
    shadowOpacity: lift.get() * (dark ? 0.4 : 0.14),
  }));
  return (
    <Animated.View
      style={[
        {
          borderRadius: radius.lg,
          backgroundColor: active ? (dark ? colors.raised : colors.surface) : "transparent",
          shadowColor: "#000",
          shadowRadius: 18,
          shadowOffset: { width: 0, height: 8 },
          elevation: active && Platform.OS === "android" ? 8 : 0,
          zIndex: active ? 1 : 0,
        },
        style,
      ]}
    >
      {children}
    </Animated.View>
  );
}

type RowViewProps = {
  thread: Thread;
  title: string;
  project?: string;
  machine?: string;
  /** A helper's "Subagent · Claude Code" in place of project and machine. */
  detail?: string;
  state: RowState;
  child: boolean;
  slim: boolean;
  compact: boolean;
  selected: boolean;
  dimmed?: boolean;
  label: string;
  menu: readonly MenuItem[];
  swipe?: { leading?: SwipeAction[]; trailing?: SwipeAction[] };
  onPress: () => void;
  onPressIn?: () => void;
};

/** The row itself. `compact` is the iPad sidebar's narrower column: label-sized title, 10 pt sides. */
function InboxRow({ thread, title, project, machine, detail, state, child, slim, compact, selected, dimmed, label, menu, swipe, onPress, onPressIn }: RowViewProps) {
  const { colors } = useTheme();
  const ink = rowInk({ slim, offline: !!dimmed });
  const body = (onLongPress?: LongPress, active = false) => (
    <Lift active={active}>
      <Tap
        label={label}
        selected={selected}
        feedback="highlight"
        onPress={onPress}
        onPressIn={onPressIn}
        onLongPress={onLongPress}
        style={{
          flexDirection: "row",
          alignItems: slim ? "center" : "flex-start",
          gap: compact ? 10 : 12,
          minHeight: slim ? 44 : compact ? 56 : 60,
          paddingHorizontal: compact ? 10 : 12,
          paddingVertical: slim ? 8 : compact ? 9 : 11,
          borderRadius: radius.lg,
          backgroundColor: selected && !active ? colors.raised : undefined,
          ...(ink.opacity < 1 ? { opacity: ink.opacity } : null),
        }}
      >
        {/* The agent's mark sits on the title's line. */}
        <View style={{ height: slim ? 20 : compact ? 20 : 22, justifyContent: "center", opacity: ink.markOpacity }}>
          <ProviderMark kind={thread.provider.kind} size={slim ? 16 : 18} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={[styles.line, { gap: 10 }]}>
            <T
              variant={slim ? "subhead" : compact ? "label" : "rowTitle"}
              tone={ink.titleTone}
              numberOfLines={1}
              style={{ flex: 1 }}
            >
              {title}
            </T>
            <Trailing state={state} thread={thread} slim={slim} child={child} compact={compact} offline={ink.offlineTrailing} />
          </View>
          {!slim && (project || machine || detail || (compact && state)) ? (
            <View style={[styles.line, { gap: 12 }]}>
              {compact && state ? <StatusLabel state={state} dot={false} /> : null}
              {detail ? (
                <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {detail}
                </T>
              ) : null}
              {project ? <Meta icon="folder" text={project} /> : null}
              {machine ? <Meta icon="laptopcomputer" text={machine} /> : null}
            </View>
          ) : null}
        </View>
      </Tap>
    </Lift>
  );
  const row = menu.length ? (
    <ContextMenu items={menu} title={title} radius={radius.lg}>
      {({ onLongPress, active }) => body(onLongPress, active)}
    </ContextMenu>
  ) : (
    body()
  );
  if (!swipe) return row;
  return (
    <Swipeable leading={swipe.leading} trailing={swipe.trailing} background={colors.background}>
      {row}
    </Swipeable>
  );
}

/** "3 helpers" under a row: a chevron and a caption that fold the helper threads below it. */
function Disclosure({ title, open, onToggle, compact }: { title: string; open: boolean; onToggle: () => void; compact: boolean }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${title}, ${open ? "expanded" : "collapsed"}`}
      expanded={open}
      feedback="highlight"
      onPress={onToggle}
      style={[styles.line, { minHeight: 44, gap: 8, paddingStart: compact ? 38 : 42, borderRadius: radius.md }]}
    >
      <Icon name={open ? "chevron.down" : "chevron.right"} size={12} color={colors.secondary} />
      <T variant="caption" tone="secondary">
        {title}
      </T>
    </Tap>
  );
}

/**
 * A shelf's heading in the inbox, a `SectionHeader`: a 15 pt ink glyph, the bold name and its muted count
 * ("⚡ Running 3"). Shelves don't fold: a thread that needs the reader is never hidden.
 */
export function ShelfHeader({
  title,
  icon,
  count: n,
  first = false,
  compact = false,
}: {
  title: string;
  icon: IconName;
  count: number;
  first?: boolean;
  compact?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ paddingHorizontal: compact ? 10 : 12 }}>
      <SectionHeader title={title} count={n} first={first} leading={<Icon name={icon} size={15} color={colors.ink} />} />
    </View>
  );
}

/** "Show 25 more" at the end of a shelf. */
export function ShowMoreRow({ next, onPress, compact = false }: { next: number; onPress: () => void; compact?: boolean }) {
  return (
    <Tap label={`Show ${next} more threads`} feedback="none" onPress={onPress} style={{ minHeight: 44, justifyContent: "center", paddingStart: compact ? 38 : 42 }}>
      <T variant="caption" tone="accent">
        Show {next} more
      </T>
    </Tap>
  );
}

export type ThreadRowContext = {
  /** `list`: the phone inbox (swipes). `sidebar`: the iPad column (selection, compact). `home`: Home's two rows. */
  variant: "list" | "sidebar" | "home";
  activeId?: string;
  projectName: (projectId: string) => string;
  /** Where a thread lives; defined with two or more machines, when the meta line names the machine. */
  machine?: (threadId: string) => ThreadMachine | undefined;
  /** Live work of every machine's threads. Without it the computer's own activity is used. */
  activity?: readonly ThreadActivitySummary[];
  onToggleChildren: (threadId: string, open: boolean) => void;
  onError?: (message: string) => void;
};

function open(thread: Thread, variant: ThreadRowContext["variant"]) {
  markThreadTap(thread.id, isThreadCached(thread.id));
  const target = { pathname: "/thread/[id]" as const, params: { id: thread.id } };
  if (variant === "sidebar") router.navigate(target);
  else router.push(target);
}

/** A row of `threadRows()`: a top-level thread or a nested child, then its disclosure. `slim` is an Older row. */
export const ThreadListRow = memo(ThreadListRowView, sameRow);

type RowProps = { row: ThreadRow; ctx: ThreadRowContext; slim?: boolean };

/**
 * `threadRows()` makes fresh row objects on every recompute and the screens make a fresh context on every list change,
 * so a plain memo never hit. Compare what the row shows instead (`threadRowMemo.ts`).
 */
function sameRow(a: RowProps, b: RowProps) {
  return sameThreadRow(a, b, threadHasActivity);
}

function ThreadListRowView({ row, ctx, slim = false }: RowProps) {
  // Only the activity, not the whole app state: any other change (a status, an approval, the queue) used to re-render
  // every mounted row.
  const appActivity = useAppActivity();
  const list = useListState();
  // A computer that groups inactive threads (0.25) reports `older_after`.
  const older = useSettings().settings?.older_after !== undefined;
  const { thread, depth, childCount, open: childrenOpen, child } = row;
  const indent = Math.min(depth, 2) * 16;
  const home = ctx.machine?.(thread.id);
  const agent = providerDisplayName(thread.provider.kind) ?? thread.provider.kind;
  const fail = (e: unknown) => ctx.onError?.(errorText(e, "change the thread"));
  const compact = ctx.variant === "sidebar";

  let state: RowState = null;
  let stateWord = "";
  let project: string | undefined;
  let machine: string | undefined;
  let detail: string | undefined;
  let label: string;
  const menu: MenuItem[] = [];
  let swipe: { leading?: SwipeAction[]; trailing?: SwipeAction[] } | undefined;

  if (child) {
    const pending = list.pending[thread.id]?.own ?? null;
    const phase = childState(thread, pending);
    const kind = thread.delegation ? delegationRoleLabel(thread.delegation.role) : "Subagent";
    detail = `${kind} · ${agent}`;
    state =
      phase.phase === "working" ? "working" : phase.phase === "waiting" ? (pending === "question" ? "input" : "approval") : phase.phase === "failed" ? "failed" : null;
    label = `${untitled(thread)}, ${kind}, ${phase.word}`;
  } else {
    const attention = threadAttention(thread, attentionSignals(list));
    const running = threadHasActivity(thread, ctx.activity ?? appActivity);
    state = rowStatus(thread, attentionSignals(list), running);
    stateWord = state ? STATUS_SPOKEN[state] : "";
    project = ctx.projectName(thread.project_id);
    // With two or more machines every row names its machine; a fork or delegation from another one says so too.
    const from = originLabel(thread);
    machine = home ? [home.name, from, home.offline ? "Offline" : ""].filter(Boolean).join(" · ") : from || undefined;
    label = [
      untitled(thread),
      agent,
      project,
      home ? `On ${home.name}` : "",
      from,
      home?.offline ? "Offline" : "",
      stateWord,
      thread.pinned ? "Pinned" : "",
      state ? "" : relativeTime(thread.updated_at) === "Now" ? "Updated now" : `Updated ${relativeTime(thread.updated_at)} ago`,
    ]
      .filter(Boolean)
      .join(", ");

    menu.push(...threadMenuItems(thread, { refresh: () => refresh(home?.machineId), onError: ctx.onError, older }));
    if (thread.status !== "archived")
      menu.splice(1, 0, attention.unread
        ? { title: "Mark as read", icon: "checkmark.circle", onPress: () => markRead(thread.id) }
        : { title: "Mark as unread", icon: "circle", onPress: () => markUnread(thread.id) });
    if (attention.kind === "blocked" || attention.kind === "failed")
      menu.splice(2, 0, { title: "Dismiss", icon: "xmark.circle", onPress: () => dismissAttention([thread]) });

    if (ctx.variant === "list" && thread.status !== "archived")
      swipe = {
        leading: [
          {
            title: thread.pinned ? "Unpin" : "Pin",
            icon: "pin",
            tone: "accent",
            full: true,
            onPress: () => {
              void mutateThread("threads.update", { thread_id: thread.id, pinned: !thread.pinned }, { pinned: !thread.pinned }).catch(fail);
            },
          },
        ],
        trailing: [
          {
            title: "Archive",
            icon: "archivebox",
            tone: "neutral",
            full: true,
            onPress: () => {
              void archiveThread(thread.id, thread.updated_at).catch(fail);
            },
          },
        ],
      };
  }

  return (
    <View style={{ paddingStart: indent }}>
      <InboxRow
        thread={thread}
        title={untitled(thread)}
        project={project}
        machine={machine}
        detail={detail}
        state={state}
        child={child}
        slim={slim}
        compact={compact}
        selected={ctx.activeId === thread.id}
        dimmed={home?.offline}
        label={label}
        menu={menu}
        swipe={swipe}
        onPress={() => open(thread, ctx.variant)}
        onPressIn={() => warmThread(thread.id)}
      />
      {childCount > 0 ? (
        <Disclosure
          compact={compact}
          title={count(childCount, "helper")}
          open={childrenOpen}
          onToggle={() => ctx.onToggleChildren(thread.id, !childrenOpen)}
        />
      ) : null}
    </View>
  );
}
