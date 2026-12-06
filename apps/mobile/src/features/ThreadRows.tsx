// One thread row for the phone Threads screen and the iPad sidebar, in the September look: the title in `label` (body
// on the phone) with its time or pin, and below it the agent's mark with "project · agent" in a caption. What came
// later rides on that row: a waiting request or failure in the caption's state word, an unread dot, where the thread
// lives on the machine network, the long-press menu (pin, archive with undo, read state) and nested helper threads.
import { threadAttention } from "../../../../packages/kybern-client/src/threadAttention";
import { childState, delegationRoleLabel } from "../../../../packages/kybern-client/src/delegations";
import { router } from "expo-router";
import { memo } from "react";
import { View } from "react-native";
import { attentionSignals, dismissAttention, markRead, markUnread, useListState } from "../state/listState";
import { count } from "../state/format";
import { providerDisplayName, type Thread, type ThreadActivitySummary } from "../state/protocol";
import type { ThreadMachine } from "../state/machineLists";
import { errorText, isThreadCached, mutate, refresh, threadHasActivity, useApp } from "../state/runtime";
import { markThreadTap } from "../state/devTiming";
import { relativeTime, type ThreadRow } from "../state/threadList";
import { ContextMenu } from "../ui/ActionMenu";
import { Swipeable, type SwipeAction } from "../ui/List";
import type { MenuItem } from "../ui/menuModel";
import { Icon, styles, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { useTheme } from "../ui/theme";
import { useSettings } from "../state/settings";
import { originLabel } from "../../../../packages/kybern-client/src/forkMachine";
import { archiveThread, threadMenuItems } from "./threadActions";
import { threadMachineWord } from "../state/threadMachineModel";

const untitled = (thread: Thread) => thread.title.trim() || "Untitled thread";

/** The unread dot after a title: a turn finished that hasn't been seen. */
function UnreadDot() {
  const { colors } = useTheme();
  return <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent }} />;
}

/** The row's state word ("Needs input", "Working", "Failed") in the caption line, coloured like September's "◌ Working". */
type StateWord = { text: string; tone: "accent" | "negative" } | null;

/**
 * The iPad sidebar's thread row (September): 12 pt in, 9 pt above and below, a raised 11 pt pill when selected. The
 * title with its time (a pin when pinned, a dotted ring while working), and the agent's 12 pt mark with the caption.
 */
function SidebarThreadRow({
  thread,
  title,
  subtitle,
  state,
  unread,
  child,
  selected,
  dimmed,
  label,
  menu,
  onPress,
}: {
  thread: Thread;
  title: string;
  subtitle: string;
  state: StateWord;
  unread: boolean;
  child: boolean;
  selected: boolean;
  dimmed?: boolean;
  label: string;
  menu: readonly MenuItem[];
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const fill = selected ? colors.raised : "transparent";
  const trailing = thread.pinned ? (
    <Icon name="pin.fill" size={11} color={colors.secondary} />
  ) : state?.text === "Working" ? (
    <Icon name="circle.dotted" size={12} color={colors.accent} />
  ) : child ? null : (
    <T variant="caption" tone="muted">
      {relativeTime(thread.updated_at)}
    </T>
  );
  const body = (onLongPress?: Parameters<Parameters<typeof ContextMenu>[0]["children"]>[0]["onLongPress"], active = false) => (
    <Tap
      label={label}
      selected={selected}
      onPress={onPress}
      onLongPress={onLongPress}
      style={{
        paddingStart: 12,
        paddingEnd: 10,
        paddingVertical: 9,
        borderRadius: 11,
        gap: 4,
        backgroundColor: active ? colors.raised : fill,
        ...(dimmed ? { opacity: 0.55 } : null),
      }}
    >
      <View style={styles.spread}>
        <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
          {title}
        </T>
        {unread ? <UnreadDot /> : null}
        {trailing}
      </View>
      <View style={[styles.line, { gap: 7 }]}>
        <ProviderMark kind={thread.provider.kind} size={12} />
        <T variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
          {subtitle}
        </T>
        {state && state.text !== "Working" ? (
          <T variant="caption" tone={state.tone} numberOfLines={1}>
            {state.text}
          </T>
        ) : null}
      </View>
    </Tap>
  );
  if (!menu.length) return body();
  return (
    <ContextMenu items={menu} title={title} surface={fill} radius={11}>
      {({ onLongPress, active }) => body(onLongPress, active)}
    </ContextMenu>
  );
}

/**
 * The phone Threads row (September): 18 pt above and below, a hairline above every row but the first. The title in
 * body 500 over two lines with its time (or a pin), then the agent's 16 pt mark, "project · agent" and the state word.
 */
function ListThreadRow({
  thread,
  title,
  subtitle,
  state,
  unread,
  child,
  first,
  selected,
  dimmed,
  label,
  menu,
  swipe,
  onPress,
}: {
  thread: Thread;
  title: string;
  subtitle: string;
  state: StateWord;
  unread: boolean;
  child: boolean;
  first: boolean;
  selected: boolean;
  dimmed?: boolean;
  label: string;
  menu: readonly MenuItem[];
  swipe?: { leading?: SwipeAction[]; trailing?: SwipeAction[] };
  onPress: () => void;
}) {
  const { colors } = useTheme();
  // While its menu is open the row keeps the pressed highlight, as iOS keeps a cell selected under its menu.
  const body = (onLongPress?: Parameters<Parameters<typeof ContextMenu>[0]["children"]>[0]["onLongPress"], active = false) => (
    <Tap
      label={label}
      selected={selected}
      onPress={onPress}
      onLongPress={onLongPress}
      style={{
        paddingVertical: 18,
        borderTopWidth: first ? 0 : 0.5,
        borderColor: colors.line,
        gap: 8,
        backgroundColor: active ? colors.raised : colors.background,
        ...(dimmed ? { opacity: 0.55 } : null),
      }}
    >
      <View style={styles.spread}>
        <T variant="body" style={{ flex: 1, fontWeight: "500" }} numberOfLines={2}>
          {title}
        </T>
        {unread ? <UnreadDot /> : null}
        {thread.pinned ? (
          <Icon name="pin.fill" size={12} color={colors.secondary} />
        ) : child ? null : (
          <T variant="caption" tone="muted">
            {relativeTime(thread.updated_at)}
          </T>
        )}
      </View>
      <View style={styles.spread}>
        <ProviderMark kind={thread.provider.kind} size={16} />
        <T variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
          {subtitle}
        </T>
        {state ? (
          <T variant="caption" tone={state.tone} numberOfLines={1}>
            {state.text === "Working" ? "◌ Working" : state.text}
          </T>
        ) : null}
      </View>
    </Tap>
  );
  const row = menu.length ? (
    <ContextMenu items={menu} title={title} surface={colors.background}>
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

/** "3 helpers" or "Older" under a row (September): a chevron and a caption that fold what sits below. */
function Disclosure({ title, open, onToggle, variant }: { title: string; open: boolean; onToggle: () => void; variant: ThreadRowContext["variant"] }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${title}, ${open ? "expanded" : "collapsed"}`}
      expanded={open}
      static
      onPress={onToggle}
      style={[styles.line, { minHeight: 48, gap: 8 }, variant === "sidebar" ? { paddingStart: 12 } : { paddingBottom: 8 }]}
    >
      <Icon name={open ? "chevron.down" : "chevron.right"} size={12} color={colors.secondary} />
      <T variant="caption" tone="secondary">
        {title}
      </T>
    </Tap>
  );
}

/** A project's "Older" fold under its main threads: one tap opens or folds it. */
export function OlderDisclosure({ variant, open, onToggle }: { variant: ThreadRowContext["variant"]; open: boolean; onToggle: () => void }) {
  return <Disclosure title="Older" open={open} onToggle={onToggle} variant={variant} />;
}

export type ThreadRowContext = {
  /** Phone list: project shown in the subtitle, swipe actions. Sidebar: grouped by project already. */
  variant: "list" | "sidebar";
  activeId?: string;
  projectName: (projectId: string) => string;
  /** Where a thread lives, with more than one machine; its glyph and greyed state follow. */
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

/** A row of `threadRows()`: a top-level thread or a nested child, then its disclosure. `first` drops the list row's hairline. */
export const ThreadListRow = memo(ThreadListRowView, sameRow);

type RowProps = { row: ThreadRow; ctx: ThreadRowContext; first?: boolean };

/**
 * `threadRows()` makes fresh row objects on every recompute, so a plain memo never
 * hit and a fold or "Show more" re-rendered every visible row. Compare what the
 * row shows instead.
 */
function sameRow(a: RowProps, b: RowProps) {
  return (
    a.ctx === b.ctx &&
    a.first === b.first &&
    a.row.thread === b.row.thread &&
    a.row.depth === b.row.depth &&
    a.row.childCount === b.row.childCount &&
    a.row.open === b.row.open &&
    a.row.child === b.row.child
  );
}

function ThreadListRowView({ row, ctx, first = false }: RowProps) {
  const app = useApp();
  const list = useListState();
  // A computer that groups inactive threads (0.25) reports `older_after`.
  const older = useSettings().settings?.older_after !== undefined;
  const { thread, depth, childCount, open: childrenOpen, child } = row;
  const indent = Math.min(depth, 2) * 16;
  const home = ctx.machine?.(thread.id);
  const agent = providerDisplayName(thread.provider.kind) ?? thread.provider.kind;
  const fail = (e: unknown) => ctx.onError?.(errorText(e, "change the thread"));

  let unread = false;
  let subtitle: string;
  let state: StateWord = null;
  let label: string;
  const menu: MenuItem[] = [];
  let swipe: { leading?: SwipeAction[]; trailing?: SwipeAction[] } | undefined;

  if (child) {
    const pending = list.pending[thread.id]?.own ?? null;
    const phase = childState(thread, pending);
    const kind = thread.delegation ? delegationRoleLabel(thread.delegation.role) : "Subagent";
    subtitle = `${kind} · ${agent}`;
    state =
      phase.phase === "working"
        ? { text: "Working", tone: "accent" }
        : phase.phase === "waiting"
          ? { text: phase.word, tone: "accent" }
          : phase.phase === "failed"
            ? { text: phase.word, tone: "negative" }
            : null;
    label = `${untitled(thread)}, ${kind}, ${phase.word}`;
  } else {
    const attention = threadAttention(thread, attentionSignals(list));
    const running = threadHasActivity(thread, ctx.activity ?? app.activity);
    const waiting = attention.kind === "blocked" || thread.status === "awaiting-approval";
    const failed = attention.kind === "failed";
    state = attention.badge
      ? { text: attention.badge, tone: "accent" }
      : waiting
        ? { text: "Needs you", tone: "accent" }
        : running
          ? { text: "Working", tone: "accent" }
          : failed
            ? { text: "Failed", tone: "negative" }
            : null;
    unread = attention.unread;
    const parts = ctx.variant === "list" ? [ctx.projectName(thread.project_id), agent] : [agent];
    // Where the thread lives, after the agent ("Claude Code · SatyaMas"), only for a machine other than the one the
    // phone is paired with. VoiceOver hears it as "On SatyaMas".
    const where = threadMachineWord(home);
    if (where) parts.push(where);
    // A thread another machine started by a fork or a delegation says where it came from.
    const from = originLabel(thread);
    if (from) parts.push(from);
    if (home?.offline) parts.push("Offline");
    subtitle = parts.join(" · ");
    label = [
      untitled(thread),
      parts.filter((part) => part !== where).join(" · "),
      where ? `On ${home!.name}` : "",
      state?.text,
      attention.unread ? "Unread" : "",
      thread.pinned ? "Pinned" : "",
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
              void mutate("threads.update", { thread_id: thread.id, pinned: !thread.pinned }).catch(fail);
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

  const shared = {
    thread,
    title: untitled(thread),
    subtitle,
    state,
    unread,
    child,
    selected: ctx.activeId === thread.id,
    dimmed: home?.offline,
    label,
    menu,
    onPress: () => open(thread, ctx.variant),
  };
  return (
    <View style={{ paddingStart: indent }}>
      {ctx.variant === "sidebar" ? <SidebarThreadRow {...shared} /> : <ListThreadRow {...shared} first={first} swipe={swipe} />}
      {childCount > 0 ? (
        <Disclosure
          variant={ctx.variant}
          title={count(childCount, "helper")}
          open={childrenOpen}
          onToggle={() => ctx.onToggleChildren(thread.id, !childrenOpen)}
        />
      ) : null}
    </View>
  );
}
