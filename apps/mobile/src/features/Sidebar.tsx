import { keepRestoredPlaces } from "./restoredPlaces";
import { attentionItems } from "../../../../packages/kybern-client/src/threadAttention";
import { BlurView } from "expo-blur";
import { router, useGlobalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { I18nManager, Platform, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Brand } from "../ui/Brand";
import { useLayout } from "../state/layout";
import { attentionSignals, dismissAttention, setOlderOpen, useListState } from "../state/listState";
import { providerDisplayName, type Thread } from "../state/protocol";
import { threadHasActivity, useApp } from "../state/runtime";
import { useLists } from "../state/useLists";
import { currentSpaceId, useSpaces } from "../state/spaces";
import {
  DEFAULT_FILTER,
  emptyText,
  filterThreads,
  groupByProject,
  isFiltering,
  projectSection,
  threadAgents,
  threadRows,
  THREAD_SCOPES,
  type ThreadFilter,
  type ThreadRow,
} from "../state/threadList";
import { MenuButton } from "../ui/ActionMenu";
import { useReduceTransparency, useWindowControlsInset } from "../ui/ChromeBar";
import type { MenuItem } from "../ui/menuModel";
import { Empty, Icon, Row, styles, T, Tap } from "../ui/primitives";
import { GlassButtonGroup } from "../ui/glass";
import { haptics } from "../ui/haptics";
import { type, useTheme } from "../ui/theme";
import { useTasks } from "../state/tasks";
import { activitySummary } from "../state/tasksModel";
import { useMachineMenuItems } from "./MachineFilter";
import { useSpaceMenuItems } from "./Spaces";
import { OlderDisclosure, ThreadListRow, type ThreadRowContext } from "./ThreadRows";

const MAX_PROJECT_THREADS = 8;

/** The first `MAX_PROJECT_THREADS` top-level rows with their children, unless `all`; `hidden` counts the top-level rest. */
function capRows(rows: readonly ThreadRow[], all: boolean): { shown: readonly ThreadRow[]; hidden: number } {
  if (all) return { shown: rows, hidden: 0 };
  let counted = 0;
  const shown = rows.filter((row) => (row.depth === 0 ? ++counted <= MAX_PROJECT_THREADS : counted <= MAX_PROJECT_THREADS));
  return { shown, hidden: rows.filter((row) => row.depth === 0).length - shown.filter((row) => row.depth === 0).length };
}

function ShowMore({ hidden, onPress }: { hidden: number; onPress: () => void }) {
  return (
    <Tap label={`Show ${hidden} more threads`} onPress={onPress} style={{ paddingStart: 12, paddingVertical: 7 }}>
      <T variant="caption" tone="accent">
        Show {hidden} more
      </T>
    </Tap>
  );
}

/**
 * The sidebar's title: the mark and the wordmark (the active space's name when there are two or more). With more than
 * one machine or any spaces it opens a menu that filters by machine and switches spaces.
 */
function SidebarTitle() {
  const { colors } = useTheme();
  const s = useSpaces();
  const computers = useMachineMenuItems();
  const spaces = useSpaceMenuItems();
  const items = [...computers, ...spaces];
  const active = s.spaces.find((x) => x.id === currentSpaceId(s));
  const name = active && s.spaces.length > 1 ? active.name : "kybern";
  const content = (
    <View style={[styles.line, { gap: 9, minHeight: 44 }]}>
      <Brand size={20} />
      <T variant="heading" numberOfLines={1} style={{ fontSize: 18, flexShrink: 1 }}>
        {name}
      </T>
      {items.length ? <Icon name="chevron.down" size={10} color={colors.muted} /> : null}
    </View>
  );
  if (!items.length) return content;
  return (
    <MenuButton
      items={items}
      label={active ? `Space: ${active.name}. Filter by machine or switch space` : "Filter by machine or switch space"}
      style={{ flexShrink: 1 }}
    >
      {content}
    </MenuButton>
  );
}

/**
 * What the sidebar sits on: the system chrome material on iOS (opaque with Reduce Transparency), the plain page
 * elsewhere. Its own layer, so a later glass treatment changes this and nothing in the rows.
 */
/** Where the chip row's trailing fade starts (fraction of its width). */
const CHIP_FADE_FROM = 0.88;

function SidebarMaterial() {
  const { colors } = useTheme();
  const reduced = useReduceTransparency();
  if (Platform.OS === "ios" && !reduced)
    return <BlurView tint="systemChromeMaterial" intensity={100} style={StyleSheet.absoluteFill} />;
  return <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} />;
}

/** The sidebar's header: the title menu, New thread and Hide sidebar. A separate piece so its chrome can change alone. */
function SidebarHeader() {
  const insets = useSafeAreaInsets();
  const { toggleSidebar } = useLayout();
  // iPadOS windowing puts the window controls over the sidebar's top-left corner.
  const controls = useWindowControlsInset();
  return (
    <View
      style={{
        paddingTop: insets.top + 8,
        paddingBottom: 6,
        paddingStart: Math.max(18, controls),
        paddingEnd: 8,
        ...styles.spread,
      }}
    >
      <SidebarTitle />
      <GlassButtonGroup
        items={[
          { name: "square.and.pencil", label: "Start a thread", onPress: () => router.navigate("/") },
          { name: "sidebar.left", label: "Hide sidebar", onPress: toggleSidebar },
        ]}
      />
    </View>
  );
}

// Threads grouped under a collapsible project header, mirroring the desktop
// sidebar. The project heading is the group; its threads sit indented beneath.
function ProjectGroup({
  projectId,
  name,
  threads,
  activeId,
  filtering,
  archived,
  ctx,
}: {
  projectId: string;
  name: string;
  threads: Thread[];
  activeId?: string;
  filtering: boolean;
  archived: boolean;
  ctx: ThreadRowContext & { expanded: Record<string, boolean> };
}) {
  const { colors } = useTheme();
  const list = useListState();
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [showAllOlder, setShowAllOlder] = useState(false);
  const open = filtering || !collapsed || threads.some((t) => t.id === activeId);
  const children = useMemo(() => (archived ? [] : Object.values(list.children)), [archived, list.children]);
  // Inactive threads wait in a folded Older group at the bottom; a filter lists them with the rest.
  const { recent, older } = projectSection(threads, filtering, attentionSignals(list));
  const { shown, hidden } = capRows(threadRows(recent, children, ctx.expanded, { now: Date.now(), activeId }), showAll || filtering);
  const olderOpen = older.length > 0 && (!!list.olderOpen[projectId] || older.some((t) => t.id === activeId));
  const olderRows = olderOpen ? capRows(threadRows(older, children, ctx.expanded, { now: Date.now(), activeId }), showAllOlder) : null;
  return (
    <View style={{ marginBottom: 6 }}>
      <Tap
        label={`${name}, ${threads.length} threads`}
        expanded={open}
        static
        disabled={filtering}
        onPress={() => setCollapsed(open)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingStart: 8,
          paddingEnd: 8,
          paddingVertical: 7,
          borderRadius: 9,
        }}
      >
        <Icon name={open ? "folder.fill" : "folder"} size={14} color={colors.secondary} />
        <T variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }} accessibilityRole="header">
          {name}
        </T>
        {!filtering && <Icon name={open ? "chevron.down" : "chevron.right"} size={10} color={colors.muted} />}
      </Tap>
      {open && (
        <View>
          {shown.map((row) => (
            <ThreadListRow key={row.thread.id} row={row} ctx={ctx} />
          ))}
          {hidden > 0 && <ShowMore hidden={hidden} onPress={() => setShowAll(true)} />}
          {older.length > 0 && <OlderDisclosure variant="sidebar" open={olderOpen} onToggle={() => setOlderOpen(projectId, !olderOpen)} />}
          {olderRows?.shown.map((row) => (
            <ThreadListRow key={row.thread.id} row={row} ctx={ctx} />
          ))}
          {olderRows && olderRows.hidden > 0 && <ShowMore hidden={olderRows.hidden} onPress={() => setShowAllOlder(true)} />}
        </View>
      )}
    </View>
  );
}

// The persistent threads rail shown beside the detail on wide layouts. The shell
// owns the collapse/resize animation; this always fills its column.
export function Sidebar() {
  const app = useApp();
  const lists = useLists();
  const list = useListState();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const taskActivity = activitySummary(useTasks().tasks);
  const { colors } = useTheme();
  const activeId = useGlobalSearchParams<{ id?: string }>().id;
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const rows = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter, isWorking }),
    [lists.threads, lists.projects, spaceId, filter, isWorking],
  );
  // One group per project, in the user's project order (as the desktop does).
  const groups = useMemo(() => groupByProject(rows, lists.projects, list.projectOrder), [rows, lists.projects, list.projectOrder]);
  const live = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking }),
    [lists.threads, lists.projects, spaceId, isWorking],
  );
  const attention = useMemo(() => attentionItems(live, attentionSignals(list)), [live, list]);
  const agents = useMemo(() => threadAgents(live, filter.agent), [live, filter.agent]);
  const agentName = filter.agent ? (providerDisplayName(filter.agent) ?? filter.agent) : undefined;
  const filtering = isFiltering(filter);

  const ctx = useMemo(
    () => ({
      variant: "sidebar" as const,
      activeId,
      expanded,
      projectName: (id: string) => lists.projects.find((p) => p.id === id)?.name ?? "Free chat",
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: (id: string, open: boolean) => setExpanded((value) => ({ ...value, [id]: open })),
    }),
    [activeId, lists, expanded],
  );

  // What the chips don't cover: the agent filter and marking everything read.
  const menu: MenuItem[] = [
    {
      title: "Agent",
      icon: "sparkles",
      subtitle: agentName ?? "All agents",
      children: [
        { title: "All agents", checked: !filter.agent, onPress: () => setFilter((f) => ({ ...f, agent: null })) },
        ...agents.map<MenuItem>((kind) => ({
          title: providerDisplayName(kind) ?? kind,
          checked: filter.agent === kind,
          onPress: () => setFilter((f) => ({ ...f, agent: kind })),
        })),
      ],
    },
    ...(attention.length
      ? [{ title: "Mark all as read", icon: "checkmark.circle" as const, onPress: () => dismissAttention(attention.map((i) => i.thread)) }]
      : []),
  ];
  const chips = [
    ...THREAD_SCOPES.map((option) => ({
      key: option.value,
      title: option.label,
      selected: !filter.archived && filter.scope === option.value,
      onPress: () => setFilter((f) => ({ ...f, archived: false, scope: option.value })),
    })),
    {
      key: "archived",
      title: "Archived",
      selected: filter.archived,
      onPress: () => setFilter((f) => ({ ...f, archived: !f.archived, scope: "all" })),
    },
  ];
  const empty = emptyText(filter, agentName);

  return (
    <View style={{ flex: 1, width: "100%" }}>
      <SidebarMaterial />
      <SidebarHeader />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 16 }}
      >
        <View
          style={{
            ...styles.line,
            gap: 8,
            backgroundColor: colors.raised,
            borderRadius: 13,
            paddingHorizontal: 11,
            marginTop: 6,
            marginBottom: 12,
          }}
        >
          <Icon name="magnifyingglass" size={16} color={colors.secondary} />
          <TextInput
            underlineColorAndroid="transparent"
            accessibilityLabel="Search threads"
            placeholder="Search threads"
            value={filter.query}
            onChangeText={(query) => setFilter((f) => ({ ...f, query }))}
            placeholderTextColor={colors.muted}
            selectionColor={colors.accent}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={[type.caption, { color: colors.ink, flex: 1, minHeight: 42 }]}
          />
          {filter.query ? (
            <Tap label="Clear search" static onPress={() => setFilter((f) => ({ ...f, query: "" }))} style={{ alignItems: "center", minHeight: 42 }}>
              <Icon name="xmark.circle" size={15} color={colors.muted} />
            </Tap>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginBottom: 14 }}>
        {/* The chips dissolve before the "…" menu instead of being cut under it. */}
        <MaskedView
          style={{ flex: 1 }}
          maskElement={
            <LinearGradient
              colors={["#000", "#000", "#0000"]}
              locations={[0, CHIP_FADE_FROM, 1]}
              start={{ x: I18nManager.isRTL ? 1 : 0, y: 0 }}
              end={{ x: I18nManager.isRTL ? 0 : 1, y: 0 }}
              style={StyleSheet.absoluteFill}
            />
          }
        >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="tablist"
          accessibilityLabel="Show threads"
          style={{ flex: 1 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingEnd: 20 }}
        >
          {chips.map((chip) => (
            <Tap
              key={chip.key}
              label={chip.title}
              selected={chip.selected}
              onPress={() => {
                chip.onPress();
                haptics.select();
              }}
              style={{
                backgroundColor: chip.selected ? colors.ink : colors.raised,
                paddingHorizontal: 12,
                borderRadius: 20,
              }}
            >
              <T variant="caption" tone={chip.selected ? "inverse" : "secondary"}>
                {chip.title}
              </T>
            </Tap>
          ))}
        </ScrollView>
        </MaskedView>
          <MenuButton items={menu} title="Threads" label="More thread filters" />
        </View>
        {agentName && !filter.archived ? (
          <View style={[styles.spread, { paddingHorizontal: 8, marginBottom: 8 }]}>
            <T variant="caption" tone="secondary">
              {agentName} only
            </T>
            <Tap label="Show every agent" static onPress={() => setFilter((f) => ({ ...f, agent: null }))}>
              <T variant="caption" tone="accent">
                Show all
              </T>
            </Tap>
          </View>
        ) : null}
        {groups.map((g) => (
          <ProjectGroup
            key={g.projectId}
            projectId={g.projectId}
            name={g.name}
            threads={g.threads}
            activeId={activeId}
            filtering={filtering}
            archived={filter.archived}
            ctx={ctx}
          />
        ))}
        {groups.length === 0 && (
          <View style={{ paddingHorizontal: 4 }}>
            <Empty title={empty.title} detail={empty.detail} />
          </View>
        )}
        <View
          style={{
            marginTop: 14,
            paddingTop: 8,
            paddingHorizontal: 4,
            borderTopWidth: 0.5,
            borderColor: colors.line,
          }}
        >
          <Row title="Tasks" icon="checklist" detail={taskActivity || undefined} onPress={() => router.navigate("/todo")} />
          <Row title="Notes" icon="doc.text" onPress={() => router.navigate("/notes")} />
          <Row title="Projects" icon="folder" onPress={() => router.navigate("/projects")} />
          <Row title="Pull requests" icon="arrow.triangle.pull" onPress={() => router.navigate("/pulls")} />
          <Row
            title="Activity"
            icon="waveform.path"
            detail={app.approvals.length ? `${app.approvals.length} waiting for you` : undefined}
            onPress={() => router.navigate("/activity")}
          />
          <Row title="Resume a session" icon="clock.arrow.circlepath" onPress={() => router.navigate("/sessions")} />
          <Row title="Settings" icon="gearshape" onPress={() => router.navigate("/settings")} />
        </View>
      </ScrollView>
    </View>
  );
}
