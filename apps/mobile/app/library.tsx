import { attentionItems } from "../../../packages/kybern-client/src/threadAttention";
import Animated, {
  useSharedValue,
  useAnimatedScrollHandler,
} from "react-native-reanimated";
import { PullRefresh } from "../src/ui/PullRefresh";
import {
  DEFAULT_FILTER,
  emptyText,
  filterThreads,
  FILTERED_FIRST_PAGE,
  groupByProject,
  isFiltering,
  projectSection,
  SECTION_PAGE,
  sectionWindow,
  threadAgents,
  threadRows,
  THREAD_SCOPES,
  type ThreadFilter,
  type ThreadRow,
} from "../src/state/threadList";
import { useLayout } from "../src/state/layout";
import { router, Stack } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, RefreshControl, TextInput, View } from "react-native";
import { providerDisplayName, type Thread } from "../src/state/protocol";
import { errorText, loadMoreThreads, omittedThreads, prefetchThreads, refreshAll, threadHasActivity, useApp } from "../src/state/runtime";
import { attentionSignals, dismissAttention, setOlderOpen, useListState } from "../src/state/listState";
import { useLists } from "../src/state/useLists";
import { currentSpaceId, useSpaces } from "../src/state/spaces";
import { useTasks } from "../src/state/tasks";
import { activitySummary } from "../src/state/tasksModel";
import { useMachineMenuItems } from "../src/features/MachineFilter";
import { useSpaceMenuItems } from "../src/features/Spaces";
import { OlderDisclosure, ThreadListRow, type ThreadRowContext } from "../src/features/ThreadRows";
import { MenuButton } from "../src/ui/ActionMenu";
import { SectionHeader } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { haptics } from "../src/ui/haptics";
import {
  Button,
  Empty,
  ErrorBanner,
  Icon,
  IconButton,
  Row,
  styles,
  T,
  Tap,
} from "../src/ui/primitives";
import { type, useTheme } from "../src/ui/theme";

type Item =
  | { kind: "header"; key: string; title: string; count?: number; projectId?: string; open?: boolean }
  | { kind: "row"; key: string; row: ThreadRow; first: boolean }
  | { kind: "more"; key: string; projectId: string; remaining: number; older?: boolean }
  | { kind: "older"; key: string; projectId: string; open: boolean };

/** Which project groups the reader folded, kept while the app runs. */
const foldedProjects: Record<string, boolean> = {};
/** How many "Show more" pages each project section (`id`) and its Older group (`older:id`) revealed, kept the same way. */
const shownPages: Record<string, number> = {};

/** "Show 20 more" under a project's threads: the next page, or what is left. */
const ShowMore = memo(function ShowMore({ remaining, onPress }: { remaining: number; onPress: () => void }) {
  const next = Math.min(remaining, SECTION_PAGE);
  return (
    <Tap label={`Show ${next} more threads`} static onPress={onPress} style={{ paddingVertical: 7 }}>
      <T variant="caption" tone="accent">
        Show {next} more
      </T>
    </Tap>
  );
});

/** The header's buttons: refresh (Android), the filter menu and New thread. A separate piece so its chrome can change alone. */
function LibraryHeaderButtons({ menu, refreshing, onRefresh }: { menu: readonly MenuItem[]; refreshing: boolean; onRefresh: () => void }) {
  return (
    <View style={styles.line}>
      {Platform.OS === "android" && (
        <IconButton name="arrow.clockwise" label="Refresh threads" disabled={refreshing} onPress={onRefresh} />
      )}
      <MenuButton items={menu} title="Threads" label="Thread filters" />
      <IconButton name="square.and.pencil" label="Start a thread" onPress={() => router.dismissTo("/")} />
    </View>
  );
}

export default function Library() {
  const app = useApp();
  const lists = useLists();
  const list = useListState();
  const machineMenu = useMachineMenuItems();
  const spaceMenu = useSpaceMenuItems();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const taskActivity = activitySummary(useTasks().tasks);
  const { colors } = useTheme();
  const { regular } = useLayout();
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [folded, setFolded] = useState<Record<string, boolean>>(() => ({ ...foldedProjects }));
  const fold = useCallback((projectId: string, value: boolean) => {
    foldedProjects[projectId] = value;
    setFolded((old) => ({ ...old, [projectId]: value }));
  }, []);
  const [pages, setPages] = useState<Record<string, number>>(() => ({ ...shownPages }));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const showMore = useCallback((projectId: string, older?: boolean) => {
    const key = older ? `older:${projectId}` : projectId;
    shownPages[key] = (shownPages[key] ?? 0) + 1;
    setPages((old) => ({ ...old, [key]: shownPages[key] }));
    // Past the threads the computer listed: its next page of older ones (#248).
    if (omittedThreads(projectId)) void loadMoreThreads(projectId).catch((e) => setError(errorText(e, "load more threads")));
  }, []);
  // On a wide layout the persistent sidebar is the thread list; this route is
  // redundant, so bounce back to the detail instead of showing a duplicate.
  useEffect(() => {
    if (regular) router.replace("/");
  }, [regular]);

  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const rows = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter, isWorking }),
    [lists.threads, lists.projects, spaceId, filter, isWorking],
  );
  const children = useMemo(() => Object.values(list.children), [list.children]);
  // Pinned first, then one foldable section per project in the user's project order (as the iPad sidebar and the
  // desktop do). A search or filter opens every section so no match hides behind a fold.
  const items = useMemo<Item[]>(() => {
    const filtering = isFiltering(filter);
    const signals = attentionSignals(list);
    const rowItems = (threads: readonly Thread[], firstInSection: boolean) =>
      threadRows(threads, filter.archived ? [] : children, expanded, { now: Date.now() }).map((row, index) => ({
        kind: "row" as const,
        key: row.thread.id,
        row,
        first: firstInSection && index === 0,
      }));
    const pinned = filtering ? [] : rows.filter((t) => t.pinned);
    const out: Item[] = pinned.length ? [{ kind: "header", key: "h:pinned", title: "Pinned" }, ...rowItems(pinned, true)] : [];
    const rest = pinned.length ? rows.filter((t) => !t.pinned) : rows;
    for (const group of groupByProject(rest, lists.projects, list.projectOrder)) {
      const open = filtering || !folded[group.projectId];
      out.push({ kind: "header", key: `p:${group.projectId}`, title: group.name, count: group.threads.length, projectId: group.projectId, open });
      if (!open) continue;
      // Inactive threads wait in a folded Older group at the bottom; a filter lists them with the rest.
      const { recent, older } = projectSection(group.threads, filtering, signals);
      // Ten per section, then pages; a search still reaches every match.
      const { shown, remaining } = sectionWindow(recent.length, pages[group.projectId] ?? 0, filtering ? FILTERED_FIRST_PAGE : undefined);
      out.push(...rowItems(recent.slice(0, shown), true));
      // Settled threads the computer has not listed yet count too; "Show more" pages them in, under Older when the
      // project has one (they are its oldest).
      const omitted = filtering ? 0 : omittedThreads(group.projectId);
      const hidden = remaining + (older.length ? 0 : omitted);
      if (hidden > 0) out.push({ kind: "more", key: `m:${group.projectId}`, projectId: group.projectId, remaining: hidden });
      if (older.length) {
        const olderOpen = !!list.olderOpen[group.projectId];
        out.push({ kind: "older", key: `o:${group.projectId}`, projectId: group.projectId, open: olderOpen });
        if (olderOpen) {
          const page = sectionWindow(older.length, pages[`older:${group.projectId}`] ?? 0);
          out.push(...rowItems(older.slice(0, page.shown), true));
          if (page.remaining + omitted > 0)
            out.push({ kind: "more", key: `mo:${group.projectId}`, projectId: group.projectId, remaining: page.remaining + omitted, older: true });
        }
      }
    }
    return out;
    // `app.omitted` changes with every page the computer lists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, children, expanded, filter, folded, pages, lists.projects, list, app.omitted]);
  // The first rows' transcripts load ahead of a tap (#248).
  useEffect(() => {
    prefetchThreads(items.flatMap((item) => (item.kind === "row" ? [item.row.thread] : [])));
  }, [items]);

  const live = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking }),
    [lists.threads, lists.projects, spaceId, isWorking],
  );
  const attention = useMemo(() => attentionItems(live, attentionSignals(list)), [live, list]);
  const agents = useMemo(() => threadAgents(live, filter.agent), [live, filter.agent]);
  const agentName = filter.agent ? (providerDisplayName(filter.agent) ?? filter.agent) : undefined;

  const ctx = useMemo<ThreadRowContext>(
    () => ({
      variant: "list",
      projectName: (id) => lists.projects.find((p) => p.id === id)?.name ?? "Free chat",
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: (id, open) => setExpanded((value) => ({ ...value, [id]: open })),
      onError: setError,
    }),
    [lists],
  );

  const offset = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      offset.set(event.contentOffset.y);
    },
  });
  const refreshingRef = useRef(false);
  const reload = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await refreshAll();
      setError("");
    } catch (e) {
      setError(errorText(e, "refresh your threads"));
    } finally {
      setRefreshing(false);
      refreshingRef.current = false;
    }
  }, []);

  // What the chips don't cover: machines, spaces, the agent filter and marking everything read.
  const menu: MenuItem[] = [
    ...machineMenu,
    ...spaceMenu,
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
  const clear = () => setFilter((f) => ({ ...DEFAULT_FILTER, query: f.query }));

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen
        options={{
          headerRight: () => <LibraryHeaderButtons menu={menu} refreshing={refreshing} onRefresh={() => void reload()} />,
        }}
      />
      <PullRefresh offset={offset} refreshing={refreshing} onRefresh={reload} label="Refreshing threads">
        <Animated.FlatList
          onScroll={onScroll}
          scrollEventThrottle={16}
          data={items}
          keyExtractor={(item) => item.key}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingHorizontal: 24,
            paddingBottom: 40,
            maxWidth: 760,
            width: "100%",
            alignSelf: "center",
          }}
          refreshControl={
            Platform.OS === "ios" ? (
              <RefreshControl refreshing={refreshing} onRefresh={() => void reload()} tintColor={colors.ink} />
            ) : undefined
          }
          initialNumToRender={14}
          maxToRenderPerBatch={10}
          windowSize={7}
          ListHeaderComponent={
            <>
              <View
                style={{
                  ...styles.line,
                  backgroundColor: colors.raised,
                  borderRadius: 15,
                  paddingHorizontal: 13,
                  marginVertical: 16,
                }}
              >
                <Icon name="magnifyingglass" size={18} color={colors.secondary} />
                <TextInput
                  underlineColorAndroid="transparent"
                  accessibilityLabel="Search threads"
                  placeholder="Search your threads"
                  value={filter.query}
                  onChangeText={(query) => setFilter((f) => ({ ...f, query }))}
                  placeholderTextColor={colors.muted}
                  selectionColor={colors.accent}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[type.body, { color: colors.ink, flex: 1, minHeight: 48 }]}
                />
                {filter.query ? (
                  <Tap label="Clear search" static onPress={() => setFilter((f) => ({ ...f, query: "" }))} style={{ alignItems: "center" }}>
                    <Icon name="xmark.circle" size={17} color={colors.muted} />
                  </Tap>
                ) : null}
              </View>
              <View
                accessibilityRole="tablist"
                accessibilityLabel="Show threads"
                style={{
                  flexDirection: "row",
                  gap: 7,
                  marginBottom: 18,
                  flexWrap: "wrap",
                }}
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
                      backgroundColor: chip.selected ? colors.ink : undefined,
                      paddingHorizontal: 14,
                      borderRadius: 22,
                    }}
                  >
                    <T variant="caption" tone={chip.selected ? "inverse" : "secondary"}>
                      {chip.title}
                    </T>
                  </Tap>
                ))}
              </View>
              {agentName && !filter.archived ? (
                <View style={[styles.spread, { marginBottom: 8 }]}>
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
              <ErrorBanner error={error} onRetry={() => void reload()} />
            </>
          }
          renderItem={({ item, index }) =>
            item.kind === "more" ? (
              <ShowMore remaining={item.remaining} onPress={() => showMore(item.projectId, item.older)} />
            ) : item.kind === "older" ? (
              <OlderDisclosure variant="list" open={item.open} onToggle={() => setOlderOpen(item.projectId, !item.open)} />
            ) : item.kind === "header" ? (
              <SectionHeader
                title={item.title}
                first={index === 0}
                count={item.count}
                open={item.projectId ? item.open : undefined}
                onToggle={item.projectId && !isFiltering(filter) ? () => fold(item.projectId!, !!item.open) : undefined}
              />
            ) : (
              <ThreadListRow row={item.row} ctx={ctx} first={item.first} />
            )
          }
          ListEmptyComponent={
            <Empty
              icon={filter.query ? "magnifyingglass" : filter.archived ? "archivebox" : "text.bubble"}
              title={empty.title}
              detail={empty.detail}
              action={
                isFiltering({ ...filter, query: "" }) ? (
                  <Button role="plain" size="medium" onPress={clear}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          }
          ListFooterComponent={
            <View
              style={{
                paddingTop: 24,
                marginTop: 20,
                borderTopWidth: 0.5,
                borderColor: colors.line,
              }}
            >
              <Row title="Tasks" icon="checklist" detail={taskActivity || undefined} onPress={() => router.push("/todo")} />
              <Row title="Notes" icon="doc.text" onPress={() => router.push("/notes")} />
              <Row title="Projects" icon="folder" onPress={() => router.push("/projects")} />
              <Row title="Pull requests" icon="arrow.triangle.pull" onPress={() => router.push("/pulls")} />
              <Row
                title="Activity"
                icon="waveform.path"
                detail={app.approvals.length ? `${app.approvals.length} waiting for you` : undefined}
                onPress={() => router.push("/activity")}
              />
              <Row title="Resume a session" icon="clock.arrow.circlepath" onPress={() => router.push("/sessions")} />
              <Row title="Settings" icon="gearshape" onPress={() => router.push("/settings")} />
            </View>
          }
        />
      </PullRefresh>
    </View>
  );
}
