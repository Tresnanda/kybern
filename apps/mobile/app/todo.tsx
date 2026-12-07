import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import {
  Platform,
  RefreshControl,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScopeBar } from "../src/features/ScopeBar";
import { ChromeInset, ChromeList, PageChrome } from "../src/ui/glass/PageChrome";
import { ChromeBar } from "../src/ui/ChromeBar";
import type { MenuItem } from "../src/ui/menuModel";
import { TaskRow, useMinuteClock } from "../src/features/TaskRow";
import { TaskToast } from "../src/features/TaskToast";
import { count } from "../src/state/format";
import { isFreeChatProject, type TaskItem, type TaskStatus } from "../src/state/protocol";
import { createTask, loadTasks, useTasks } from "../src/state/tasks";
import {
  STATUS_LABEL,
  groupTasks,
  isOpenStatus,
  scopeTasks,
  startsCollapsed,
} from "../src/state/tasksModel";
import { useProjectScope } from "../src/state/projectScope";
import { problemFor, useApp, useNetworkLive } from "../src/state/runtime";
import { useInSpace, useSpaceProjects, useSpaces } from "../src/state/spaces";
import { projectsBySpace } from "../src/state/scopeModel";
import { MenuButton } from "../src/ui/ActionMenu";
import { useLists } from "../src/state/useLists";
import { Alert } from "../src/ui/Alert";
import {
  Button,
  Empty,
  ErrorBanner,
  Icon,
  IconButton,
  styles,
  T,
  Tap,
} from "../src/ui/primitives";
import { ProjectDot, StatusGlyph } from "../src/ui/TaskGlyphs";
import { useType, useTheme } from "../src/ui/theme";
import { TextInput } from "../src/ui/Text";

type Row =
  | { key: string; kind: "header"; status: TaskStatus; count: number; collapsible: boolean; open: boolean }
  | { key: string; kind: "task"; task: TaskItem };

type Layout = "list" | "board";

function GroupHeader({
  row,
  onToggle,
}: {
  row: Extract<Row, { kind: "header" }>;
  onToggle: () => void;
}) {
  const { colors } = useTheme();
  const body = (
    <View style={[styles.line, { gap: 12 }]}>
      <StatusGlyph status={row.status} size={16} />
      <T variant="sectionHeader" accessibilityRole="header">
        {STATUS_LABEL[row.status]}
      </T>
      <T variant="count" tone="muted" style={{ marginStart: -4 }}>
        {row.count}
      </T>
      {row.collapsible && !row.open && (
        <Icon name="chevron.right" size={11} color={colors.muted} />
      )}
    </View>
  );
  return row.collapsible ? (
    <Tap
      label={`${STATUS_LABEL[row.status]}, ${row.count}, ${row.open ? "expanded" : "collapsed"}`}
      expanded={row.open}
      static
      onPress={onToggle}
      style={{ marginTop: 20 }}
    >
      {body}
    </Tap>
  ) : (
    <View style={{ marginTop: 20, minHeight: 44, justifyContent: "center" }}>
      {body}
    </View>
  );
}

/**
 * One line to capture a task. Return adds it to Inbox and keeps the keyboard up
 * for the next. Under All, the line beneath says (and changes) where it goes.
 */
function QuickAdd({
  where,
  destinations,
  disabled,
  onAdd,
}: {
  where: string;
  /** Where new tasks can go, the current one checked. Only when the list shows every scope. */
  destinations?: readonly MenuItem[];
  disabled: boolean;
  onAdd: (title: string) => Promise<unknown>;
}) {
  const { colors } = useTheme();
  const type = useType();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = () => {
    const title = text.trim();
    if (!title || busy) return;
    setBusy(true);
    void onAdd(title)
      .then(() => {
        setText("");
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  return (
    <View style={{ marginTop: 12, marginBottom: 4, gap: 6 }}>
      <View
        style={{
          ...styles.line,
          backgroundColor: colors.raised,
          borderRadius: 15,
          paddingStart: 13,
          paddingEnd: 4,
        }}
      >
        <Icon name="plus" size={18} color={colors.secondary} />
        <TextInput
          underlineColorAndroid="transparent"
          accessibilityLabel={`New task in ${where}`}
          accessibilityHint="Adds the task to Inbox"
          placeholder="New task"
          value={text}
          editable={!disabled}
          onChangeText={setText}
          placeholderTextColor={colors.muted}
          selectionColor={colors.accent}
          returnKeyType="done"
          submitBehavior="submit"
          onSubmitEditing={submit}
          maxLength={300}
          style={[type.body, { color: colors.ink, flex: 1, minHeight: 48 }]}
        />
        {text.trim() ? (
          <IconButton name="arrow.up" label="Add task" onPress={submit} disabled={busy} />
        ) : null}
      </View>
      {destinations ? (
        <MenuButton
          items={destinations}
          title="Add new tasks to"
          label={`Adds to Inbox in ${where}. Change`}
          disabled={disabled}
          hitSlop={{ top: 12, bottom: 12 }}
          style={{ alignSelf: "flex-start" }}
        >
          <View style={[styles.line, { gap: 4, paddingHorizontal: 4, minHeight: 20 }]}>
            <T variant="caption" tone="muted">
              Adds to Inbox in {where}
            </T>
            <Icon name="chevron.down" size={10} color={colors.muted} />
          </View>
        </MenuButton>
      ) : (
        <T variant="caption" tone="muted" style={{ paddingStart: 4 }}>
          Adds to Inbox in {where}
        </T>
      )}
    </View>
  );
}

const BOARD_ORDER: TaskStatus[] = ["running", "needs_review", "todo", "inbox", "done", "canceled"];

/** Board: one column per status, paging sideways. Moving a task between columns is its status menu. */
function Board({
  tasks,
  now,
  showProject,
  projectName,
  selecting,
  selected,
  onToggleSelect,
}: {
  tasks: TaskItem[];
  now: number;
  showProject: boolean;
  projectName: (id?: string | null) => string | undefined;
  selecting: boolean;
  selected: Set<string>;
  onToggleSelect: (id: string) => void;
}) {
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const column = Math.min(340, Math.round(width * 0.84));
  const groups = groupTasks(tasks);
  // The columns a person moves work through stay even when empty.
  for (const status of ["todo", "inbox"] as const)
    if (!groups.some((g) => g.status === status)) groups.push({ status, tasks: [] });
  groups.sort((a, b) => BOARD_ORDER.indexOf(a.status) - BOARD_ORDER.indexOf(b.status));
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      snapToInterval={column + 20}
      decelerationRate="fast"
      contentContainerStyle={{ paddingHorizontal: 24, gap: 20 }}
      style={{ flex: 1 }}
    >
      {groups.map((group) => (
        <ScrollView
          key={group.status}
          style={{ width: column }}
          contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.line, { gap: 12, marginTop: 20, minHeight: 44 }]}>
            <StatusGlyph status={group.status} size={16} />
            <T variant="sectionHeader" accessibilityRole="header">
              {STATUS_LABEL[group.status]}
            </T>
            <T variant="count" tone="muted" style={{ marginStart: -4 }}>
              {group.tasks.length}
            </T>
          </View>
          {group.tasks.length ? (
            group.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                now={now}
                showProject={showProject}
                projectName={projectName(task.project_id)}
                selecting={selecting}
                selected={selected.has(task.id)}
                onToggleSelect={onToggleSelect}
                swipeable={false}
              />
            ))
          ) : (
            <T variant="caption" tone="muted" style={{ paddingVertical: 10 }}>
              Nothing here
            </T>
          )}
        </ScrollView>
      ))}
    </ScrollView>
  );
}

/** While selecting: what the selection holds and one way to send it. */
function SelectionBar({
  selected,
  sendable,
  connected,
  onSend,
}: {
  selected: number;
  sendable: number;
  connected: boolean;
  onSend: () => void;
}) {
  return (
    <ChromeBar edge="bottom" style={{ paddingHorizontal: 24, paddingTop: 12 }}>
      <View
        style={{
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingBottom: 12,
        }}
      >
        <T variant="caption" tone="secondary" style={{ flex: 1 }}>
          {selected && sendable < selected
            ? `${count(selected - sendable, "task")} already running or finished`
            : selected
              ? count(selected, "task")
              : "Tap tasks to send them together"}
        </T>
        <Button icon="paperplane" disabled={!sendable || !connected} onPress={onSend}>
          Send to agent
        </Button>
      </View>
    </ChromeBar>
  );
}

export default function Tasks() {
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { tasks: allTasks, loaded, unsupported, error, toast } = useTasks();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const now = useMinuteClock();
  // Tasks read and write through the network: another member answers while this computer is away.
  const connected = useNetworkLive();
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Partial<Record<TaskStatus, boolean>>>({});
  const [view, setView] = useState<Layout>("list");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // Where quick add puts a task while every scope is listed (null: Global).
  const [chosenDestination, setDestination] = useState<string | null>(null);
  // A link from a project page opens on that project; the filter can widen it.
  const [scope, setScope] = useProjectScope("tasks", projectId);
  const projectName = useCallback(
    (id?: string | null) => (id ? lists.projects.find((p) => p.id === id)?.name : undefined),
    [lists.projects],
  );
  // Global tasks show in every space; project tasks in their project's space.
  const inSpace = useInSpace();
  const spaceProjects = useSpaceProjects();
  const spaces = useSpaces();
  const tasks = useMemo(() => allTasks.filter((t) => inSpace(t.project_id)), [allTasks, inSpace]);

  const visible = useMemo(
    () => (scope === "all" ? tasks : scopeTasks(allTasks, scope)),
    [tasks, allTasks, scope],
  );
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const group of groupTasks(visible)) {
      const collapsible = startsCollapsed(group.status);
      const expanded = !collapsible || !!open[group.status];
      out.push({
        key: `h:${group.status}`,
        kind: "header",
        status: group.status,
        count: group.tasks.length,
        collapsible,
        open: expanded,
      });
      if (expanded)
        for (const task of group.tasks)
          out.push({ key: task.id, kind: "task", task });
    }
    return out;
  }, [visible, open]);

  const reload = useCallback(async () => {
    setRefreshing(true);
    await loadTasks();
    setRefreshing(false);
  }, []);

  // A destination from another space falls back to Global.
  const destination = spaceProjects.some((p) => p.id === chosenDestination) ? chosenDestination : null;
  const targetProject = scope === "all" ? destination : scope === "global" ? null : scope;
  const where = targetProject ? (projectName(targetProject) ?? "this project") : "Global";
  const add = useCallback(
    (title: string) =>
      createTask({ title, projectId: targetProject }).catch((e) => {
        const problem = problemFor(e, "add the task");
        Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
        throw e;
      }),
    [targetProject],
  );
  // Global, then each space's projects under its name (the rail's order), each with its colour dot.
  const pickDestination = (id: string | null) => {
    void Haptics.selectionAsync();
    setDestination(id);
  };
  const destinations: MenuItem[] = [
    { title: "Global", icon: "globe", checked: destination === null, onPress: () => pickDestination(null) },
    ...projectsBySpace(spaceProjects.filter((p) => !isFreeChatProject(p.id)), spaces.spaces).map<MenuItem>((group) => ({
      title: group.title ?? "Projects",
      inline: true,
      children: group.projects.map<MenuItem>((p) => ({
        title: p.name,
        leading: <ProjectDot projectId={p.id} size={8} />,
        checked: p.id === destination,
        onPress: () => pickDestination(p.id),
      })),
    })),
  ];
  const showProject = scope === "all";
  const nothing = loaded && !unsupported && !visible.length;

  const toggleSelect = useCallback((id: string) => {
    void Haptics.selectionAsync();
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };
  // Tasks a run can start from: anything open that no run is working on.
  const sendable = [...selected].filter((id) => {
    const task = allTasks.find((t) => t.id === id);
    return task && isOpenStatus(task.status) && task.status !== "running";
  });
  const options: MenuItem[] = [
    {
      title: view === "list" ? "Show as board" : "Show as list",
      icon: view === "list" ? "rectangle.split.3x1" : "list.bullet",
      onPress: () => setView(view === "list" ? "board" : "list"),
    },
    ...(connected && visible.length
      ? [{ title: "Select tasks", icon: "checkmark.circle" as const, onPress: () => setSelecting(true) }]
      : []),
  ];

  const header = (
    <View>
      {loaded && !unsupported && (
        <View style={view === "board" && visible.length ? { paddingHorizontal: 24 } : undefined}>
          <ScopeBar inset={false} scope={scope} onChange={setScope} />
        </View>
      )}
      {(loaded || connected) && !unsupported && !selecting && (
        <View style={view === "board" && visible.length ? { paddingHorizontal: 24 } : undefined}>
          <QuickAdd
            where={where}
            destinations={scope === "all" ? destinations : undefined}
            disabled={!connected}
            onAdd={add}
          />
        </View>
      )}
    </View>
  );

  return (
    <PageChrome
      title={selecting ? (selected.size ? `${selected.size} selected` : "Select tasks") : "Tasks"}
      // The board pages sideways under a small title; the list keeps the large one.
      variant={!selecting && view === "list" ? "large" : "inline"}
      actions={[
        selecting
          ? { text: "Done", label: "Done selecting", prominent: true, onPress: stopSelecting }
          : { menu: options, label: "Task list options", title: "Tasks" },
      ]}
    >
      {view === "board" && visible.length ? (
        <ChromeInset>
          {header}
          <Board
            tasks={visible}
            now={now}
            showProject={showProject}
            projectName={projectName}
            selecting={selecting}
            selected={selected}
            onToggleSelect={toggleSelect}
          />
        </ChromeInset>
      ) : (
      <ChromeList
        pull={{ refreshing, onRefresh: () => void reload(), label: "Refreshing tasks" }}
        data={rows}
        keyExtractor={(row) => row.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{
          flexGrow: 1,
          paddingHorizontal: 24,
          paddingBottom: insets.bottom + 96 + (selecting ? 72 : 0) + (toast ? 72 : 0),
          maxWidth: 760,
          width: "100%",
          alignSelf: "center",
        }}
        refreshControl={
          Platform.OS === "ios" ? (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void reload()}
              tintColor={colors.ink}
            />
          ) : undefined
        }
        ListHeaderComponent={header}
        renderItem={({ item }) =>
          item.kind === "header" ? (
            <GroupHeader
              row={item}
              onToggle={() =>
                setOpen((v) => ({ ...v, [item.status]: !item.open }))
              }
            />
          ) : (
            <TaskRow
              task={item.task}
              now={now}
              showProject={showProject}
              projectName={projectName(item.task.project_id)}
              selecting={selecting}
              selected={selected.has(item.task.id)}
              onToggleSelect={toggleSelect}
            />
          )
        }
        ListEmptyComponent={
          !connected && !loaded ? (
            <Empty
              icon="checklist"
              title="Connect your computer"
              detail="Tasks live on your computer and sync with this phone."
              action={{
                title: app.activeId ? "Open connections" : "Connect",
                label: app.activeId ? "Open connections" : "Connect your computer",
                onPress: () => router.push(app.activeId ? "/settings" : "/connect"),
              }}
            />
          ) : unsupported ? (
            <Empty
              icon="checklist"
              title="Update Kybern to use tasks"
              detail="This computer’s Kybern is too old for tasks. Update it, then open Tasks again."
            />
          ) : !loaded ? (
            <T variant="caption" tone="secondary" style={{ paddingVertical: 24 }}>
              Loading tasks…
            </T>
          ) : nothing ? (
            <Empty
              icon="checklist"
              title={scope === "all" ? "No tasks yet" : `No tasks in ${where}`}
              detail="Add one above, then send it to an agent when it’s ready."
            />
          ) : null
        }
        ListFooterComponent={<ErrorBanner error={error} onRetry={() => void loadTasks()} />}
      />
      )}
      {selecting && (
        <SelectionBar
          selected={selected.size}
          sendable={sendable.length}
          connected={connected}
          onSend={() => {
            router.push({ pathname: "/todo-send", params: { ids: sendable.join(",") } });
            stopSelecting();
          }}
        />
      )}
      <TaskToast bottom={selecting ? 72 : 0} />
    </PageChrome>
  );
}
