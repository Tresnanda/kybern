// One thread row for the Threads inbox, the iPad sidebar and Home's "Pick up a thread", after the owner's reference
// (Synara's list) and T3 Code's thread list:
//
//   [mark] Title, one line ……………………………………………………  ⑂  ● Approval
//          Two lines of the latest reply, in secondary text, cut
//          with an ellipsis when it runs longer than this…
//          📁 project   💻 machine (two or more machines)      ⑂ #2212
//
// The reply comes from the daemon's `latest_reply_preview`, else from a transcript the phone holds (`rowFacts.ts`);
// without either the row keeps its title and meta line only. The pull request mark (green, "#2212" for one, "2" for
// several) comes from the transcript's linked pull requests. Only an offline machine dims a row (`threadRowInk.ts`),
// and the meta line then says "Offline".
//
// The title line's trailing marks: a branch glyph for a worktree or a fork, then the status. Requests and failures
// keep their dot and short label (`STATUS_LABEL`: Approval, Needs input, Failed); a working agent is a breathing
// accent dot and an unseen finish an accent dot, as in Synara; without a status, the time. The iPad sidebar's narrow
// column keeps the dot on the right and puts the label under the title. No cards, no hairlines; the long-press lifts
// the row and opens the thread menu (pin, read state, archive with undo); the phone list keeps its swipes.
import { threadAttention } from "../../../../packages/kybern-client/src/threadAttention";
import { childState, delegationRoleLabel } from "../../../../packages/kybern-client/src/delegations";
import { router } from "expo-router";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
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
import { useRowFacts } from "../state/rowFacts";
import { cutText, hasBranchMark, pickPreview, prMarkSpoken, prMarkText, SPOKEN_PREVIEW_MAX } from "../state/rowPreview";
import { MASS } from "../components/liquid/motion";
import { ContextMenu } from "../ui/ActionMenu";
import { Swipeable, type SwipeAction } from "../ui/List";
import type { MenuItem } from "../ui/menuModel";
import { Icon, styles, T, Tap } from "../ui/primitives";
import { AttentionDot } from "../ui/TaskGlyphs";
import type { IconName } from "../ui/icons";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { radius, useTheme } from "../ui/theme";
import { sandboxFailed, sandboxFailedWord, sandboxRowPlace, sandboxSpoken } from "../state/sandbox";
import { useSettings } from "../state/settings";
import { originLabel } from "../../../../packages/kybern-client/src/forkMachine";
import { threadPlace } from "../../../../packages/kybern-client/src/threadPlace";
import { sandboxMenuItems } from "./Sandbox";
import { archiveThread, threadMenuItems } from "./threadActions";
import { rowStatus, sandboxFailedNow, STATUS_LABEL, STATUS_SPOKEN, type RowStatus } from "./inboxModel";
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

/** The status dot: breathing while the agent works, red for a failure, accent otherwise. `way`: amber, there is a way out. */
function StatusDot({ state, way }: { state: RowStatus; way?: string }) {
  const { colors } = useTheme();
  if (state === "working") return <PulseDot color={colors.accent} />;
  if (way) return <Dot color={colors.warning} />;
  return <Dot color={state === "failed" ? colors.negative : colors.accent} />;
}

/** The status label's tone: what asks for the reader is tinted, the rest stays quiet. */
const labelTone = (state: RowStatus) => (state === "failed" ? "negative" : state === "approval" || state === "input" ? "accent" : "secondary");

/** Requests and failures say what they are; working and an unseen finish are a dot alone, as in Synara. */
const labelled = (state: RowStatus) => state === "approval" || state === "input" || state === "failed";

/** The status as a dot and its short label, or the one word that gets the thread's sandbox going again. */
function StatusLabel({ state, way, dot = true }: { state: RowStatus; way?: string; dot?: boolean }) {
  return (
    <View style={[styles.line, { gap: 6, flexShrink: 0 }]}>
      {dot && !way ? <StatusDot state={state} /> : null}
      <T variant="caption" tone={way ? "warning" : labelTone(state)} numberOfLines={1}>
        {way ?? STATUS_LABEL[state]}
      </T>
    </View>
  );
}

function Status({ state, way, thread, child, compact }: { state: RowState; way?: string; thread: Thread; child: boolean; compact: boolean }) {
  const { colors } = useTheme();
  // The narrow sidebar puts the label under the title; the dot stays in the column.
  if (state) return compact || !labelled(state) ? <StatusDot state={state} way={way} /> : <StatusLabel state={state} way={way} />;
  if (child) return null;
  if (thread.pinned) return <Icon name="pin.fill" size={12} color={colors.muted} />;
  return (
    <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
      {relativeTime(thread.updated_at)}
    </T>
  );
}

/** The title line's trailing marks: the branch glyph, then the status. */
function Trailing({ state, way, thread, child, compact, branch }: { state: RowState; way?: string; thread: Thread; child: boolean; compact: boolean; branch: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.line, { gap: 8, flexShrink: 0 }]}>
      {branch ? <Icon name="arrow.triangle.branch" size={13} color={colors.muted} /> : null}
      <Status state={state} way={way} thread={thread} child={child} compact={compact} />
    </View>
  );
}

/** The meta line's pull request mark, in the positive colour: "#2212" for one, "2" for several. */
function PrMark({ text }: { text: string }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.line, { gap: 4, flexShrink: 0, marginStart: "auto" }]}>
      <Icon name="arrow.triangle.pull" size={13} color={colors.positive} />
      <T variant="footnote" tone="positive" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
        {text}
      </T>
    </View>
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

/** Where a sandbox thread runs, in the machine's place: the service's tile, the sandbox's name, and that it sleeps. */
function SandboxMeta({ service, name, asleep }: { service: string; name: string; asleep: boolean }) {
  return (
    <View style={[styles.line, { gap: 5, flexShrink: 1, minWidth: 0 }]}>
      <ServiceTile service={service} size={14} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {name}
      </T>
      {asleep ? (
        <T variant="footnote" tone="muted" numberOfLines={1}>
          Asleep
        </T>
      ) : null}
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
  /** It runs in its sandbox, and not on `machine` (which then says that the computer keeping it is away). */
  boxed: boolean;
  /** The word that gets a failed sandbox going again, in place of "Failed". */
  way?: string;
  /** A helper's "Subagent · Claude Code" in place of project and machine. */
  detail?: string;
  /** Two lines of the latest reply; none keeps the row to its title and meta line. */
  preview?: string;
  /** "#2212" or "2": the thread's pull requests. */
  prs?: string | null;
  branch: boolean;
  state: RowState;
  child: boolean;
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
function InboxRow({ thread, title, project, machine, boxed, way, detail, preview, prs, branch, state, child, compact, selected, dimmed, label, menu, swipe, onPress, onPressIn }: RowViewProps) {
  const { colors } = useTheme();
  const ink = rowInk({ offline: !!dimmed });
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
          alignItems: "flex-start",
          gap: compact ? 10 : 12,
          minHeight: compact ? 56 : 60,
          paddingHorizontal: compact ? 10 : 12,
          // A row with a reply breathes more, so three lines of text stay one row and not a column of text.
          paddingVertical: preview ? (compact ? 11 : 14) : compact ? 9 : 11,
          borderRadius: radius.lg,
          backgroundColor: selected && !active ? colors.raised : undefined,
          ...(ink.opacity < 1 ? { opacity: ink.opacity } : null),
        }}
      >
        {/* The agent's mark sits on the title's line. */}
        <View style={{ height: compact ? 20 : 22, justifyContent: "center", opacity: ink.markOpacity }}>
          <ProviderMark kind={thread.provider.kind} size={18} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={[styles.line, { gap: 10 }]}>
            <T variant={compact ? "label" : "rowTitle"} tone={ink.titleTone} numberOfLines={1} style={{ flex: 1 }}>
              {title}
            </T>
            <Trailing state={state} way={way} thread={thread} child={child} compact={compact} branch={branch} />
          </View>
          {preview ? (
            <T variant={compact ? "footnote" : "subhead"} tone="secondary" numberOfLines={2} style={{ marginBottom: 3 }}>
              {preview}
            </T>
          ) : null}
          {project || machine || boxed || detail || prs || (compact && state) ? (
            <View style={[styles.line, { gap: 12 }]}>
              {compact && state ? <StatusLabel state={state} way={way} dot={false} /> : null}
              {detail ? (
                <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {detail}
                </T>
              ) : null}
              {project ? <Meta icon="folder" text={project} /> : null}
              {boxed ? <SandboxMeta service={thread.sandbox!.service} {...sandboxRowPlace(thread.sandbox!)} /> : null}
              {machine ? <Meta icon="laptopcomputer" text={machine} /> : null}
              {prs ? <PrMark text={prs} /> : null}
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
  /** `dot`: the amber dot approval cards ask with ("Needs you"). */
  icon: IconName | "dot";
  count: number;
  first?: boolean;
  compact?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ paddingHorizontal: compact ? 10 : 12 }}>
      <SectionHeader title={title} count={n} first={first} leading={icon === "dot" ? <AttentionDot box={15} /> : <Icon name={icon} size={15} color={colors.ink} />} />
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

/** A row of `threadRows()`: a top-level thread or a nested child, then its disclosure. */
export const ThreadListRow = memo(ThreadListRowView, sameRow);

type RowProps = { row: ThreadRow; ctx: ThreadRowContext };

/**
 * `threadRows()` makes fresh row objects on every recompute and the screens make a fresh context on every list change,
 * so a plain memo never hit. Compare what the row shows instead (`threadRowMemo.ts`).
 */
function sameRow(a: RowProps, b: RowProps) {
  return sameThreadRow(a, b, threadHasActivity);
}

function ThreadListRowView({ row, ctx }: RowProps) {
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
  // Ready-made: the transcript's facts were stripped when they arrived, and this row hears of its own thread only.
  const facts = useRowFacts(thread.id);
  const preview = pickPreview(thread, facts)?.text;
  const prs = prMarkText(facts?.prs);
  const branch = hasBranchMark(thread);
  // The spoken label carries a shorter cut of the reply.
  const spoken = useMemo(() => {
    const reply = preview ? `Latest reply: ${cutText(preview, SPOKEN_PREVIEW_MAX)}` : "";
    return [prMarkSpoken(facts?.prs) ?? "", thread.worktree && !thread.sandbox ? "In a worktree" : "", reply].filter(Boolean).join(", ");
  }, [preview, facts?.prs, thread.worktree, thread.sandbox]);

  let state: RowState = null;
  let stateWord = "";
  let project: string | undefined;
  let machine: string | undefined;
  let boxed = false;
  let way: string | undefined;
  let named = false;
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
    label = [untitled(thread), kind, phase.word, spoken].filter(Boolean).join(", ");
  } else {
    const attention = threadAttention(thread, attentionSignals(list));
    const running = threadHasActivity(thread, ctx.activity ?? appActivity);
    state = rowStatus(thread, attentionSignals(list), running);
    way = state === "failed" && sandboxFailed(thread) ? sandboxFailedWord(thread) : undefined;
    stateWord = way ?? (state ? STATUS_SPOKEN[state] : "");
    project = ctx.projectName(thread.project_id);
    // With two or more machines every row names where it runs (`threadPlace`); a fork or delegation from another one says so too.
    // A sandbox runs at its service: the computer that keeps it is named only while it is away, since the thread can't be
    // reached then.
    const from = originLabel(thread);
    const place = threadPlace({ sandbox: thread.sandbox, machineId: home?.machineId });
    boxed = place.kind === "sandbox";
    named = !!home && (place.kind === "machine" || home.offline);
    machine = [named ? home!.name : "", from, home?.offline ? "Offline" : ""].filter(Boolean).join(" · ") || undefined;
    label = [
      untitled(thread),
      agent,
      project,
      thread.sandbox ? sandboxSpoken(thread.sandbox) : "",
      named ? `On ${home!.name}` : "",
      from,
      home?.offline ? "Offline" : "",
      stateWord,
      thread.pinned ? "Pinned" : "",
      state ? "" : relativeTime(thread.updated_at) === "Now" ? "Updated now" : `Updated ${relativeTime(thread.updated_at)} ago`,
      spoken,
    ]
      .filter(Boolean)
      .join(", ");

    menu.push(...threadMenuItems(thread, { refresh: () => refresh(home?.machineId), onError: ctx.onError, older }));
    if (thread.status !== "archived")
      menu.splice(1, 0, attention.unread
        ? { title: "Mark as read", icon: "checkmark.circle", onPress: () => markRead(thread.id) }
        : { title: "Mark as unread", icon: "circle", onPress: () => markUnread(thread.id) });
    if (attention.kind === "blocked" || attention.kind === "failed" || sandboxFailedNow(thread, attentionSignals(list)))
      menu.splice(2, 0, { title: "Dismiss", icon: "xmark.circle", onPress: () => dismissAttention([thread]) });

    menu.push(...sandboxMenuItems(thread));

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
        boxed={boxed}
        way={way}
        detail={detail}
        preview={preview}
        prs={prs}
        branch={branch}
        state={state}
        child={child}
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
