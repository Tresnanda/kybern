import { keepRestoredPlaces } from "./restoredPlaces";
import { attentionItems } from "../../../../packages/kybern-client/src/threadAttention";
import { BlurView } from "expo-blur";
import { router, useGlobalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Platform, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Brand } from "../ui/Brand";
import { useLayout } from "../state/layout";
import { attentionSignals, dismissAttention, useListState } from "../state/listState";
import { isFreeChatProject, providerDisplayName, type Thread } from "../state/protocol";
import { errorText, loadMoreThreads, omittedThreads, threadHasActivity, useApp } from "../state/runtime";
import { useLists } from "../state/useLists";
import { currentSpaceId, useSpaces } from "../state/spaces";
import { inSpace } from "../../../../packages/kybern-client/src/spaces";
import { DEFAULT_FILTER, emptyText, filterThreads, orderProjects, threadAgents, type ThreadFilter } from "../state/threadList";
import { MenuButton } from "../ui/ActionMenu";
import { useReduceTransparency, useWindowControlsInset } from "../ui/ChromeBar";
import type { MenuItem } from "../ui/menuModel";
import { Button, Empty, ErrorBanner, Icon, styles, T, Tap } from "../ui/primitives";
import { GlassButtonGroup } from "../ui/glass";
import { radius, type, useTheme } from "../ui/theme";
import { SpaceTitle, useNewSpaceItems } from "./Spaces";
import { inboxItems, type InboxItem } from "./inboxModel";
import { ShelfHeader, ShowMoreRow, ThreadListRow, type ThreadRowContext } from "./ThreadRows";
import { ValueCapsule } from "./Spaces";
import { destinationItems } from "./threadActions";
import { GlassMenuButton } from "../ui/glass/PageChrome";
import { TextInput } from "../ui/Text";

/** The sidebar's title: the space picker with two or more spaces, else the mark and the wordmark. */
function SidebarTitle() {
  return (
    <SpaceTitle
      fallback={
        <View accessibilityRole="header" accessibilityLabel="Kybern" style={[styles.line, { gap: 9, minHeight: 44, flexShrink: 1 }]}>
          <Brand size={20} />
          <T variant="heading" numberOfLines={1} style={{ fontSize: 18, flexShrink: 1 }}>
            kybern
          </T>
        </View>
      }
    />
  );
}

/**
 * What the sidebar sits on: the system chrome material on iOS (opaque with Reduce Transparency), the plain page
 * elsewhere. Its own layer, so a later glass treatment changes this and nothing in the rows.
 */
function SidebarMaterial() {
  const { colors } = useTheme();
  const reduced = useReduceTransparency();
  if (Platform.OS === "ios" && !reduced)
    return <BlurView tint="systemChromeMaterial" intensity={100} style={StyleSheet.absoluteFill} />;
  return <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} />;
}

/**
 * The sidebar's header: the title menu, New thread and Hide sidebar, then "…" (the thread options and every other
 * place: Tasks, Notes, Projects, Pull requests, Activity, Resume a session, Settings). A separate piece so its chrome
 * can change alone.
 */
function SidebarHeader({ menu }: { menu: readonly MenuItem[] }) {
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
      <View style={[styles.line, { gap: 8 }]}>
        <GlassButtonGroup
          items={[
            { name: "square.and.pencil", label: "Start a thread", onPress: () => router.navigate("/") },
            { name: "sidebar.left", label: "Hide sidebar", onPress: toggleSidebar },
          ]}
        />
        <GlassMenuButton items={menu} title="Threads" label="More" />
      </View>
    </View>
  );
}

/** What the reader chose, kept while the app runs: the project filter. */
const kept = { project: "all" as string };

// The persistent inbox shown beside the detail on wide layouts: the phone's
// Threads inbox in a column (same shelves, rows and filters), with the search
// field always open. No link list under the threads: the header's "…" has them. The shell owns the collapse/resize animation; this always
// fills its column.
export function Sidebar() {
  const app = useApp();
  const lists = useLists();
  const list = useListState();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const newSpace = useNewSpaceItems();
  const { colors } = useTheme();
  const activeId = useGlobalSearchParams<{ id?: string }>().id;
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [projectChoice, setProjectChoice] = useState(kept.project);
  const [pages, setPages] = useState({ recent: 0, flat: 0 });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");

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
  const rows = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter, isWorking }).filter(inProject),
    [lists.threads, lists.projects, spaceId, filter, isWorking, inProject],
  );
  const flat = filter.archived || filter.query.trim() !== "";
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
        activeId,
      }),
    [rows, list, expanded, isWorking, flat, pages, omitted, activeId],
  );
  const showMore = (item: Extract<InboxItem, { kind: "more" }>) => {
    setPages((old) => (flat ? { ...old, flat: old.flat + 1 } : { ...old, recent: old.recent + 1 }));
    if (!item.load) return;
    void omittedIds
      .reduce((chain, id) => chain.then(() => loadMoreThreads(id)), Promise.resolve())
      .catch((e) => setError(errorText(e, "load more threads")));
  };
  const live = useMemo(
    () => filterThreads({ threads: keepRestoredPlaces(lists.threads), projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking }),
    [lists.threads, lists.projects, spaceId, isWorking],
  );
  const attention = useMemo(() => attentionItems(live, attentionSignals(list)), [live, list]);
  const agents = useMemo(() => threadAgents(live, filter.agent), [live, filter.agent]);
  const agentName = filter.agent ? (providerDisplayName(filter.agent) ?? filter.agent) : undefined;

  const ctx = useMemo<ThreadRowContext>(
    () => ({
      variant: "sidebar",
      activeId,
      projectName: (id: string) => lists.projects.find((p) => p.id === id)?.name ?? "Free chat",
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: (id: string, open: boolean) => setExpanded((value) => ({ ...value, [id]: open })),
      onError: setError,
    }),
    [activeId, lists],
  );

  const menu: MenuItem[] = [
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
    { title: "Go to", inline: true, children: destinationItems({ approvals: app.approvals.length, everything: true }) },
    ...(newSpace.length ? [{ title: "Spaces", inline: true, children: newSpace }] : []),
  ];
  const projectItems: MenuItem[] = [
    { title: "All", inline: true, children: [{ title: "All projects", icon: "square.grid.2x2", checked: !project, onPress: () => chooseProject("all") }] },
    { title: "Projects", inline: true, children: projects.map<MenuItem>((p) => ({ title: p.name, icon: "folder", checked: project?.id === p.id, onPress: () => chooseProject(p.id) })) },
  ];
  const empty = emptyText(filter, agentName);

  return (
    <View style={{ flex: 1, width: "100%" }}>
      <SidebarMaterial />
      <SidebarHeader menu={menu} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 16 }}
      >
        <View
          style={{
            ...styles.line,
            gap: 8,
            backgroundColor: colors.raised,
            borderRadius: radius.sm,
            paddingHorizontal: 11,
            marginHorizontal: 2,
            marginTop: 6,
            marginBottom: 4,
          }}
        >
          <Icon name="magnifyingglass" size={16} color={colors.secondary} />
          <TextInput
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
            style={[type.subhead, { color: colors.ink, flex: 1, minHeight: 40, letterSpacing: 0 }]}
          />
          {filter.query ? (
            <Tap label="Clear search" feedback="none" onPress={() => setFilter((f) => ({ ...f, query: "" }))} style={{ alignItems: "center", minHeight: 40 }}>
              <Icon name="xmark.circle" size={15} color={colors.muted} />
            </Tap>
          ) : null}
        </View>
        <View style={[styles.spread, { paddingStart: 6 }]}>
          <MenuButton items={projectItems} title="Show" label={`Showing ${project?.name ?? "all projects"}. Change project`} radius={radius.full} style={{ flexShrink: 1 }}>
            <ValueCapsule label={project?.name ?? "All projects"} />
          </MenuButton>
          <View style={[styles.line, { gap: 2 }]}>
            {filter.archived ? (
              <Button role="plain" size="small" onPress={() => setFilter((f) => ({ ...f, archived: false }))}>
                Done
              </Button>
            ) : agentName ? (
              <Tap label={`${agentName} only. Show every agent`} feedback="none" onPress={() => setFilter((f) => ({ ...f, agent: null }))} style={[styles.line, { gap: 6 }]}>
                <T variant="caption" tone="secondary" numberOfLines={1}>
                  {agentName} only
                </T>
                <Icon name="xmark.circle" size={14} color={colors.muted} />
              </Tap>
            ) : null}
          </View>
        </View>
        {filter.archived ? (
          <View style={{ paddingHorizontal: 10 }}>
            <T variant="sectionHeader" tone="secondary" accessibilityRole="header" style={{ paddingTop: 8, paddingBottom: 4 }}>
              Archived
            </T>
          </View>
        ) : null}
        <ErrorBanner error={error} />
        {items.map((item) =>
          item.kind === "more" ? (
            <ShowMoreRow key={item.key} compact next={item.next} onPress={() => showMore(item)} />
          ) : item.kind === "header" ? (
            <ShelfHeader key={item.key} compact title={item.title} icon={item.icon} count={item.count} first={item.first} />
          ) : (
            <ThreadListRow key={item.key} row={item.row} ctx={ctx} slim={item.slim} />
          ),
        )}
        {items.length === 0 && (
          <View style={{ paddingHorizontal: 4 }}>
            <Empty
              title={project && !filter.query ? `No threads in ${project.name}` : empty.title}
              detail={project && !filter.query ? "Choose another project or show all projects." : empty.detail}
            />
          </View>
        )}
      </ScrollView>
    </View>
  );
}
