// The Threads inbox (phone), after T3 Code's thread list and the owner's
// reference (Synara's Activity):
//
//   (‹)            ( ■ Work ⌄ )            (⌕) (…)     space picker in the title
//   All projects ⌄
//   Pinned
//   [mark] Title ……………………………………………… ●
//          📁 project   💻 machine
//   …                                                    the active list, newest first
//   Working 3 ›                                          folds (T3's working shelf)
//   Older 24 ⌄                                           slim rows, then "Show 25 more"
//
// Every linked machine's threads, merged; the machine is a word on the row, not
// a filter. Search and the archive are one flat list. Switching space or
// project swaps the list without motion.
import { keepRestoredPlaces } from "../src/features/restoredPlaces";
import { attentionItems } from "../../../packages/kybern-client/src/threadAttention";
import { inSpace } from "../../../packages/kybern-client/src/spaces";
import { DEFAULT_FILTER, emptyText, filterThreads, orderProjects, threadAgents, type ThreadFilter } from "../src/state/threadList";
import { useLayout } from "../src/state/layout";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, RefreshControl, TextInput, View } from "react-native";
import { isFreeChatProject, providerDisplayName, type Thread } from "../src/state/protocol";
import { errorText, loadMoreThreads, omittedThreads, prefetchThreads, refreshAll, threadHasActivity, useApp } from "../src/state/runtime";
import { attentionSignals, dismissAttention, useListState } from "../src/state/listState";
import { useLists } from "../src/state/useLists";
import { currentSpaceId, useSpaces } from "../src/state/spaces";
import { useTasks } from "../src/state/tasks";
import { activitySummary } from "../src/state/tasksModel";
import { SpaceTitle, useNewSpaceItems, ValueCapsule } from "../src/features/Spaces";
import { inboxItems, type InboxItem } from "../src/features/inboxModel";
import { ShelfHeader, ShowMoreRow, ThreadListRow, type ThreadRowContext } from "../src/features/ThreadRows";
import { ChromeList, PageChrome } from "../src/ui/glass/PageChrome";
import { MenuButton } from "../src/ui/ActionMenu";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Icon, Row, styles, T, Tap } from "../src/ui/primitives";
import { radius, type, useTheme } from "../src/ui/theme";

/** What the reader chose, kept while the app runs: the project filter and which shelves are open. */
const kept = { project: "all" as string, working: false, older: true };

/** "All projects ⌄": the project filter, the space's projects in the reader's order. */
function projectMenu(projects: readonly { id: string; name: string }[], chosen: string, onChange: (id: string) => void): MenuItem[] {
  return [
    { title: "All", inline: true, children: [{ title: "All projects", icon: "square.grid.2x2", checked: chosen === "all", onPress: () => onChange("all") }] },
    {
      title: "Projects",
      inline: true,
      children: projects.map<MenuItem>((p) => ({ title: p.name, icon: "folder", checked: chosen === p.id, onPress: () => onChange(p.id) })),
    },
  ];
}

export default function Library() {
  const app = useApp();
  const lists = useLists();
  const list = useListState();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const newSpace = useNewSpaceItems();
  const taskActivity = activitySummary(useTasks().tasks);
  const { colors } = useTheme();
  const { regular } = useLayout();
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [searching, setSearching] = useState(false);
  const [projectChoice, setProjectChoice] = useState(kept.project);
  const [shelves, setShelves] = useState({ working: kept.working, older: kept.older });
  const [pages, setPages] = useState({ older: 0, flat: 0 });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  // On a wide layout the persistent sidebar is the inbox; this route is
  // redundant, so bounce back to the detail instead of showing a duplicate.
  useEffect(() => {
    if (regular) router.replace("/");
  }, [regular]);

  // The space's projects for the filter; a project of another space falls back to all.
  const projects = useMemo(
    () => orderProjects(lists.projects.filter((p) => !isFreeChatProject(p.id) && inSpace(p.id, lists.projects, spaceId)), list.projectOrder),
    [lists.projects, spaceId, list.projectOrder],
  );
  const project = projects.find((p) => p.id === projectChoice);
  const chooseProject = (id: string) => {
    kept.project = id;
    setProjectChoice(id);
    setPages({ older: 0, flat: 0 });
  };
  const toggleShelf = (shelf: "working" | "older") =>
    setShelves((old) => {
      const next = { ...old, [shelf]: !old[shelf] };
      kept[shelf] = next[shelf];
      return next;
    });

  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const inProject = useCallback((t: Thread) => !project || t.project_id === project.id, [project]);
  const rows = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter, isWorking }).filter(inProject),
    [lists.threads, lists.projects, spaceId, filter, isWorking, inProject],
  );
  const flat = filter.archived || filter.query.trim() !== "";
  // Threads the computers have not listed yet: the oldest, paged in under Older.
  const omittedIds = (project ? [project] : projects).map((p) => p.id).filter((id) => omittedThreads(id) > 0);
  const omitted = flat ? 0 : omittedIds.reduce((sum, id) => sum + omittedThreads(id), 0);
  const items = useMemo(
    () =>
      inboxItems({
        threads: rows,
        children: Object.values(list.children),
        expanded,
        signals: attentionSignals(list),
        isWorking,
        flat,
        open: shelves,
        pages,
        omitted,
        now: Date.now(),
      }),
    [rows, list, expanded, isWorking, flat, shelves, pages, omitted],
  );
  const showMore = (item: Extract<InboxItem, { kind: "more" }>) => {
    setPages((old) => (flat ? { ...old, flat: old.flat + 1 } : { ...old, older: old.older + 1 }));
    if (!item.load) return;
    // One project's next page at a time: the runtime pages one request at once.
    void omittedIds
      .reduce((chain, id) => chain.then(() => loadMoreThreads(id)), Promise.resolve())
      .catch((e) => setError(errorText(e, "load more threads")));
  };
  // The first rows' transcripts load ahead of a tap (#248).
  useEffect(() => {
    prefetchThreads(items.flatMap((item) => (item.kind === "row" ? [item.row.thread] : [])));
  }, [items]);

  const live = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking }),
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

  const closeSearch = () => {
    setSearching(false);
    setFilter((f) => ({ ...f, query: "" }));
  };
  const menu: MenuItem[] = [
    { title: "Start a thread", icon: "square.and.pencil", onPress: () => router.dismissTo("/") },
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
    filter.archived
      ? { title: "Back to threads", icon: "tray.and.arrow.up", onPress: () => setFilter((f) => ({ ...f, archived: false })) }
      : { title: "Archived threads", icon: "archivebox", onPress: () => setFilter((f) => ({ ...f, archived: true })) },
    ...(attention.length
      ? [{ title: "Mark all as read", icon: "checkmark.circle" as const, onPress: () => dismissAttention(attention.map((i) => i.thread)) }]
      : []),
    ...(newSpace.length ? [{ title: "Spaces", inline: true, children: newSpace }] : []),
  ];
  const empty = emptyText(filter, agentName);
  const title = filter.archived ? "Archived" : "Threads";

  return (
    <PageChrome
      title={title}
      center={
        <SpaceTitle
          fallback={
            <T variant="label" accessibilityRole="header" numberOfLines={1} style={{ fontSize: 17, lineHeight: 22 }}>
              {title}
            </T>
          }
        />
      }
      actions={[
        {
          icon: "magnifyingglass",
          label: "Search threads",
          selected: searching,
          onPress: () => (searching ? closeSearch() : setSearching(true)),
        },
        { menu, title: "Threads", label: "Thread options" },
      ]}
    >
      <ChromeList
        pull={{ refreshing, onRefresh: reload, label: "Refreshing threads" }}
        data={items}
        keyExtractor={(item) => item.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        // The rows pad 12 inside, so their text sits on the 24 pt page edge and a lifted row has room around it.
        contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 40, maxWidth: 760, width: "100%", alignSelf: "center" }}
        refreshControl={
          Platform.OS === "ios" ? <RefreshControl refreshing={refreshing} onRefresh={() => void reload()} tintColor={colors.ink} /> : undefined
        }
        // Five screens of rows stay rendered on each side (was three): a hard fling on a phone covers more than three
        // before the list can mount new rows, which is the blank space. Rows skip renders they do not need
        // (`threadRowMemo.ts`), so the larger window costs memory, not work per change.
        initialNumToRender={14}
        maxToRenderPerBatch={10}
        windowSize={11}
        ListHeaderComponent={
          <View style={{ paddingHorizontal: 12 }}>
            {searching || filter.query ? (
              <View style={[styles.line, { gap: 12, marginBottom: 8 }]}>
                <View style={[styles.line, { flex: 1, gap: 8, backgroundColor: colors.raised, borderRadius: radius.sm, paddingHorizontal: 12 }]}>
                  <Icon name="magnifyingglass" size={17} color={colors.secondary} />
                  <TextInput
                    autoFocus={searching}
                    underlineColorAndroid="transparent"
                    accessibilityLabel="Search threads"
                    placeholder="Search threads"
                    value={filter.query}
                    onChangeText={(query) => {
                      setFilter((f) => ({ ...f, query }));
                      setPages((old) => ({ ...old, flat: 0 }));
                    }}
                    placeholderTextColor={colors.muted}
                    selectionColor={colors.accent}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="search"
                    style={[type.body, { color: colors.ink, flex: 1, minHeight: 44, letterSpacing: 0 }]}
                  />
                  {filter.query ? (
                    <Tap label="Clear search" feedback="none" onPress={() => setFilter((f) => ({ ...f, query: "" }))} style={{ alignItems: "center" }}>
                      <Icon name="xmark.circle" size={17} color={colors.muted} />
                    </Tap>
                  ) : null}
                </View>
                <Tap label="Cancel search" feedback="none" onPress={closeSearch}>
                  <T variant="label" tone="accent">
                    Cancel
                  </T>
                </Tap>
              </View>
            ) : null}
            <View style={[styles.spread, { marginStart: -4 }]}>
              <MenuButton
                items={projectMenu(projects, project?.id ?? "all", chooseProject)}
                title="Show"
                label={`Showing ${project?.name ?? "all projects"}. Change project`}
                radius={radius.full}
                style={{ flexShrink: 1 }}
              >
                <ValueCapsule label={project?.name ?? "All projects"} />
              </MenuButton>
              {filter.archived ? (
                <Button role="plain" size="small" onPress={() => setFilter((f) => ({ ...f, archived: false }))}>
                  Done
                </Button>
              ) : agentName ? (
                <Tap label={`${agentName} only. Show every agent`} feedback="none" onPress={() => setFilter((f) => ({ ...f, agent: null }))} style={[styles.line, { gap: 6 }]}>
                  <T variant="caption" tone="secondary">
                    {agentName} only
                  </T>
                  <Icon name="xmark.circle" size={14} color={colors.muted} />
                </Tap>
              ) : null}
            </View>
            {filter.archived ? (
              <T variant="sectionHeader" tone="secondary" accessibilityRole="header" style={{ paddingTop: 12, paddingBottom: 4 }}>
                Archived
              </T>
            ) : null}
            <ErrorBanner error={error} onRetry={() => void reload()} />
          </View>
        }
        renderItem={({ item }) =>
          item.kind === "more" ? (
            <ShowMoreRow next={item.next} onPress={() => showMore(item)} />
          ) : item.kind === "header" ? (
            <ShelfHeader
              title={item.title}
              count={item.count}
              open={item.open}
              onToggle={item.shelf === "working" || item.shelf === "older" ? () => toggleShelf(item.shelf as "working" | "older") : undefined}
            />
          ) : (
            <ThreadListRow row={item.row} ctx={ctx} slim={item.slim} />
          )
        }
        ListEmptyComponent={
          <Empty
            icon={filter.query ? "magnifyingglass" : filter.archived ? "archivebox" : "text.bubble"}
            title={project && !filter.query ? `No threads in ${project.name}` : empty.title}
            detail={project && !filter.query ? "Choose another project or show all projects." : empty.detail}
            action={
              filter.agent || project ? (
                <Button
                  role="plain"
                  size="medium"
                  onPress={() => {
                    setFilter((f) => ({ ...f, agent: null }));
                    chooseProject("all");
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        }
        ListFooterComponent={
          <View style={{ paddingTop: 24, marginTop: 20, paddingHorizontal: 12 }}>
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
    </PageChrome>
  );
}
