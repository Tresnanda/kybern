// The Threads inbox (phone), after T3 Code's thread list and the owner's
// reference (Synara's Activity):
//
//   (‹)        ( ▦ All spaces ⌄ )          (⌕) (…)     space picker in the title
//   All projects ⌄
//   📌 Pinned 1
//   ⚡ Running 2
//   [mark] Title ………………………………………… ⑂ ●
//          Two lines of the latest reply…
//          📁 project   💻 machine               ⑂ #2212
//   ✋ Needs you 3                                       approval, input, failed, done
//   🕘 Recent 40                                         rows with a reply preview, "Show 25 more"
//
// Shelf rules live in `inboxModel.ts`. The other places (Projects, Pull
// requests, Activity, Resume a session) sit in "…" after Start a thread; Home's
// capsule has Tasks, Notes and Settings.
//
// Every linked machine's threads, merged; the machine is a word on the row, not
// a filter. Search and the archive are one flat list. Switching space or
// project swaps the list without motion.
import { keepRestoredPlaces } from "../src/features/restoredPlaces";
import { attentionItems } from "../../../packages/kybern-client/src/threadAttention";
import { inSpace } from "../../../packages/kybern-client/src/spaces";
import { DEFAULT_FILTER, filterThreads, orderProjects, threadAgents, type ThreadFilter } from "../src/state/threadList";
import { useLayout } from "../src/state/layout";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, RefreshControl, useWindowDimensions, View } from "react-native";
import { usePageSettled } from "../src/navigation/PageSettled";
import { firstScreenRows, listWindow } from "../src/navigation/pageSettle";
import { isFreeChatProject, providerDisplayName, type Thread } from "../src/state/protocol";
import { errorText, loadMoreThreads, omittedThreads, prefetchThreads, refreshAll, threadHasActivity, useApp } from "../src/state/runtime";
import { attentionSignals, dismissAttention, useListState } from "../src/state/listState";
import { useLists } from "../src/state/useLists";
import { currentSpaceId, useSpaces } from "../src/state/spaces";
import { SpaceTitle, useNewSpaceItems, ValueCapsule } from "../src/features/Spaces";
import { inboxEmpty, inboxItems, type InboxItem } from "../src/features/inboxModel";
import { homeBucket, type HomeBucket } from "../src/features/homeModel";
import { ShelfHeader, ShowMoreRow, ThreadListRow, type ThreadRowContext } from "../src/features/ThreadRows";
import { ChromeList, PageChrome } from "../src/ui/glass/PageChrome";
import { MenuButton } from "../src/ui/ActionMenu";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Icon, styles, T, Tap } from "../src/ui/primitives";
import { destinationItems } from "../src/features/threadActions";
import { radius, space, type, useTheme } from "../src/ui/theme";
import { TextInput } from "../src/ui/Text";

/** Home's bento opens the inbox narrowed to a tile's threads (`?show=needs`); the chip under the title clears it. */
const SHOWN: Record<HomeBucket, string> = { running: "Running", needs: "Needs you", review: "To review" };
const isBucket = (value: string | undefined): value is HomeBucket => !!value && value in SHOWN;

/** The inbox's chrome above its first row (status bar, header, large title, project capsule), and its shortest full row. */
const INBOX_CHROME = 190;
const INBOX_ROW = 60;

/** What the reader chose, kept while the app runs: the project filter. */
const kept = { project: "all" as string };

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

/**
 * What narrows the list, as a filled chip on the filter line ("To review ×"): a control with its own shape, so it
 * never reads as one more heading beside the bold shelves. The whole chip clears it.
 */
function FilterChip({ title, label, onClear }: { title: string; label: string; onClear: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      feedback="none"
      pressScale={0.96}
      onPress={onClear}
      hitSlop={{ top: 6, bottom: 6 }}
      style={[styles.line, { gap: 6, minHeight: 32, paddingStart: 12, paddingEnd: 10, borderRadius: radius.full, backgroundColor: colors.raised }]}
    >
      <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
        {title}
      </T>
      <Icon name="xmark" size={11} color={colors.secondary} />
    </Tap>
  );
}

export default function Library() {
  const app = useApp();
  const lists = useLists();
  const list = useListState();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const newSpace = useNewSpaceItems();
  const { colors } = useTheme();
  const { regular } = useLayout();
  const params = useLocalSearchParams<{ show?: string }>();
  // The push draws the chrome and the first screenful; the rest mounts once the slide has landed.
  const settled = usePageSettled();
  const { height } = useWindowDimensions();
  const firstRows = firstScreenRows({ viewportHeight: height, chromeHeight: INBOX_CHROME, rowHeight: INBOX_ROW });
  const [show, setShow] = useState<HomeBucket | null>(isBucket(params.show) ? params.show : null);
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [searching, setSearching] = useState(false);
  const [projectChoice, setProjectChoice] = useState(kept.project);
  const [pages, setPages] = useState({ recent: 0, flat: 0 });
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
    setPages({ recent: 0, flat: 0 });
  };

  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const inProject = useCallback((t: Thread) => !project || t.project_id === project.id, [project]);
  const inBucket = useCallback((t: Thread) => !show || homeBucket(t, attentionSignals(list), isWorking(t)) === show, [show, list, isWorking]);
  const rows = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter, isWorking }).filter(inProject).filter(inBucket),
    [lists.threads, lists.projects, spaceId, filter, isWorking, inProject, inBucket],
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
        pages,
        omitted,
        now: Date.now(),
      }),
    [rows, list, expanded, isWorking, flat, pages, omitted],
  );
  const showMore = (item: Pick<Extract<InboxItem, { kind: "more" }>, "load">) => {
    setPages((old) => (flat ? { ...old, flat: old.flat + 1 } : { ...old, recent: old.recent + 1 }));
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
    { title: "Go to", inline: true, children: destinationItems({ approvals: app.approvals.length }) },
    {
      title: "Agent",
      icon: "brain.head.profile",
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
  const empty = inboxEmpty({ show, project: project?.name, agent: agentName, query: filter.query, archived: filter.archived, omitted });
  const clearFilters = () => {
    setFilter((f) => ({ ...f, agent: null, query: "" }));
    setShow(null);
    chooseProject("all");
  };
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
        contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 12, paddingBottom: 40, maxWidth: 760, width: "100%", alignSelf: "center" }}
        refreshControl={
          Platform.OS === "ios" ? <RefreshControl refreshing={refreshing} onRefresh={() => void reload()} tintColor={colors.ink} /> : undefined
        }
        // Five screens of rows stay rendered on each side (was three): a hard fling on a phone covers more than three
        // before the list can mount new rows, which is the blank space. Rows skip renders they do not need
        // (`threadRowMemo.ts`), so the larger window costs memory, not work per change. While the push slides in, only
        // the first screen is drawn: rows mounted during the slide delayed its first frame (perf/tap-to-screen-2026-12.md).
        initialNumToRender={firstRows}
        maxToRenderPerBatch={10}
        windowSize={listWindow(settled, 11)}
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
            {/* The filter line: controls, set 12 pt apart from the first bold shelf header under them. */}
            <View style={[styles.spread, { marginStart: -4, gap: space.md, marginBottom: space.md }]}>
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
              ) : show ? (
                <FilterChip title={SHOWN[show]} label={`Showing ${SHOWN[show]} only. Show every thread`} onClear={() => setShow(null)} />
              ) : agentName ? (
                <FilterChip title={agentName} label={`Showing ${agentName} only. Show every agent`} onClear={() => setFilter((f) => ({ ...f, agent: null }))} />
              ) : null}
            </View>
            {filter.archived ? (
              <T variant="sectionHeader" accessibilityRole="header" style={{ paddingTop: 12, paddingBottom: 4 }}>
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
            <ShelfHeader title={item.title} icon={item.icon} count={item.count} first={item.first} />
          ) : (
            <ThreadListRow row={item.row} ctx={ctx} />
          )
        }
        ListEmptyComponent={
          // One centred state naming the filter, with the way out; never a pager on its own.
          <Empty
            icon={empty.icon}
            title={empty.title}
            detail={empty.detail}
            action={
              empty.action
                ? {
                    title: empty.action.title,
                    onPress:
                      empty.action.kind === "search"
                        ? () => setFilter((f) => ({ ...f, query: "" }))
                        : empty.action.kind === "older"
                          ? () => showMore({ load: true })
                          : clearFilters,
                  }
                : undefined
            }
          />
        }
      />
    </PageChrome>
  );
}
