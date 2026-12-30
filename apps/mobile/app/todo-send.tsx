import { oneGrokBuild } from "../../../packages/kybern-client/src/grokBuild";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openThread } from "../src/features/taskActions";
import { getDraft } from "../src/state/draft";
import { count } from "../src/state/format";
import { useNotes } from "../src/state/notes";
import { noteTitle } from "../src/state/notesModel";
import type { ProviderKind, TaskBatchMode, TaskItem } from "../src/state/protocol";
import { problemFor, rpc, useApp, homeName } from "../src/state/runtime";
import { fetchTask, sendTask, sendTasks, showToast, useTasks } from "../src/state/tasks";
import {
  approxTokens,
  batchPrompt,
  buildTaskPrompt,
  formatTokens,
  modelLabel,
  sendBlocker,
  sendDefaults,
  taskTitle,
  type SendDefaults,
} from "../src/state/tasksModel";
import { useLists } from "../src/state/useLists";
import { Alert } from "../src/ui/Alert";
import { ProviderMark } from "../src/ui/ProviderMark";
import { Button, Icon, styles, T, Tap } from "../src/ui/primitives";
import { ProjectDot, StatusGlyph } from "../src/ui/TaskGlyphs";
import { useType, useTheme } from "../src/ui/theme";
import { findModel } from "../../../packages/kybern-client/src/models";
import { supportsWorktree } from "../src/state/groups";
import { SheetChrome, SheetTitle } from "../src/ui/glass/PageChrome";
import { TextInput } from "../src/ui/Text";

function Choice({
  label,
  detail,
  leading,
  selected,
  onPress,
}: {
  label: string;
  detail?: string;
  leading?: ReactNode;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      selected={selected}
      static
      onPress={onPress}
      style={[styles.line, { gap: 12, paddingHorizontal: 14, paddingVertical: 4 }]}
    >
      {leading}
      <View style={{ flex: 1 }}>
        <T variant="label" style={{ fontWeight: "400" }} numberOfLines={1}>
          {label}
        </T>
        {detail ? (
          <T variant="caption" tone="secondary" numberOfLines={1}>
            {detail}
          </T>
        ) : null}
      </View>
      {selected && <Icon name="checkmark" size={15} color={colors.accent} />}
    </Tap>
  );
}

function Heading({ children, aside }: { children: string; aside?: ReactNode }) {
  return (
    <View style={[styles.spread, { marginTop: 24, marginBottom: 6, minHeight: 24 }]}>
      <T variant="label" accessibilityRole="header">
        {children}
      </T>
      {aside}
    </View>
  );
}

/** One task (`id`) or several (`ids`, comma separated) from the Tasks selection. */
export default function SendTask() {
  const params = useLocalSearchParams<{ id?: string; ids?: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { tasks: all, loaded } = useTasks();
  const { notes } = useNotes();
  const { colors } = useTheme();
  const type = useType();
  const insets = useSafeAreaInsets();
  const ids = useMemo(
    () => (params.ids ? params.ids.split(",").filter(Boolean) : params.id ? [params.id] : []),
    [params.id, params.ids],
  );
  const tasks = useMemo(() => ids.flatMap((id) => all.filter((t) => t.id === id)), [ids, all]);
  const task: TaskItem | undefined = tasks[0];
  // Opened from a link before the list arrived: fetch the tasks it names.
  useEffect(() => {
    if (app.status !== "open") return;
    for (const id of ids) if (!all.some((t) => t.id === id)) void fetchTask(id).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, app.status]);
  const batch = ids.length > 1;
  const [mode, setMode] = useState<TaskBatchMode>("separate");
  const projectIds = [...new Set(tasks.map((t) => t.project_id).filter(Boolean))] as string[];
  const global = tasks.some((t) => !t.project_id);
  const [chosenProject, setChosenProject] = useState<string | null>(() =>
    lists.projects.length === 1 ? lists.projects[0]!.id : null,
  );
  // Global tasks run where you choose; a project's tasks run in their own project.
  const projectId = global ? chosenProject : (projectIds[0] ?? null);
  const project = lists.projects.find((p) => p.id === projectId);
  // Group projects run in their member repositories even when the group folder is not one.
  const isGit = supportsWorktree(project);
  const mixedProjects =
    batch &&
    mode === "combined" &&
    (projectIds.length > 1 || (projectIds.length === 1 && global && chosenProject !== projectIds[0]));

  const defaults = useMemo<SendDefaults>(() => {
    const draft = getDraft();
    return sendDefaults({
      projectId,
      isGit,
      threads: app.threads,
      providers: app.providers,
      fallback: {
        provider: draft.provider,
        instance: draft.instance,
        model: draft.model,
        effort: draft.effort,
        permission: draft.permission,
        worktree: draft.worktree,
      },
    });
    // Recomputed per project; later thread or provider updates keep your choices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, isGit, app.providers.length]);
  const [config, setConfig] = useState(defaults);
  useEffect(() => setConfig(defaults), [defaults]);
  const [expanded, setExpanded] = useState(false);

  // Linked notes, plus the note a task came from, go along unless unchecked.
  const contextIds = useMemo(() => {
    const out: string[] = [];
    for (const t of tasks)
      for (const noteId of [...t.note_ids, ...(t.source_note_id ? [t.source_note_id] : [])])
        if (!out.includes(noteId)) out.push(noteId);
    return out;
  }, [tasks]);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const [sizes, setSizes] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    for (const noteId of contextIds)
      void rpc("notes.get", { id: noteId })
        .then(({ note }) => {
          if (alive && note)
            setSizes((s) => ({
              ...s,
              [noteId]: approxTokens(note.title.length + note.body.length),
            }));
        })
        .catch(() => {});
    return () => {
      alive = false;
    };
  }, [contextIds]);

  const initialPrompt = useMemo(
    () => (batch ? batchPrompt(mode) : task ? buildTaskPrompt(task) : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task?.id, batch, mode],
  );
  const [prompt, setPrompt] = useState(initialPrompt);
  // Switching between one run and separate runs rewrites the prompt until you edit it.
  const [edited, setEdited] = useState(false);
  useEffect(() => {
    if (!edited) setPrompt(initialPrompt);
  }, [initialPrompt, edited]);
  const [busy, setBusy] = useState<"" | "start" | "open">("");

  if (!task)
    return (
      <View style={{ flex: 1, padding: 24 }}>
        <T tone="secondary">
          {!loaded
            ? "Loading…"
            : batch
              ? "These tasks are no longer here."
              : "This task is no longer here."}
        </T>
      </View>
    );

  const providers = oneGrokBuild(app.providers.filter((p) => p.available), { current: config.provider });
  const provider = app.providers.find((p) => p.kind === config.provider);
  const model = findModel(provider?.models ?? [], config.model);
  const agentName = provider?.display_name ?? config.provider;
  const workspace = !project
    ? ""
    : !isGit
      ? "Project folder"
      : config.worktree
        ? "New worktree"
        : "Local checkout";
  const summary = [
    agentName,
    model ? modelLabel(config.provider, model.display_name) : config.model || "",
    workspace,
  ]
    .filter(Boolean)
    .join(" · ");
  const selectedNotes = contextIds.filter((n) => !unchecked.has(n));
  const total = selectedNotes.reduce((sum, n) => sum + (sizes[n] ?? 0), 0);
  // Why Start is off, in words: offline, no agent, no project, mixed projects, empty prompt.
  const blocker = sendBlocker({
    connected: app.status === "open",
    computer: homeName() ?? "your computer",
    anyAgent: providers.length > 0,
    agentReady: !!provider?.available,
    agentName,
    hasProject: !!projectId,
    mixedProjects: !!mixedProjects,
    prompt,
  });
  const ready = !blocker;

  function chooseProvider(kind: ProviderKind) {
    const next = app.providers.find((p) => p.kind === kind);
    if (!next) return;
    void Haptics.selectionAsync();
    setConfig((c) => ({
      ...c,
      provider: kind,
      instance: next.instances[0] ?? "default",
      model: "",
      effort: "",
      permission: next.supported_permission_modes.includes(c.permission)
        ? c.permission
        : (next.supported_permission_modes[0] ?? c.permission),
    }));
  }

  async function start(open: boolean) {
    if (!ready || busy) return;
    setBusy(open ? "open" : "start");
    const common = {
      provider: { kind: config.provider, instance: config.instance },
      model: config.model || null,
      effort: config.effort || null,
      permission_mode: config.permission,
      use_worktree: isGit ? config.worktree : false,
      project_id: global ? projectId : null,
      prompt: prompt.trim(),
      note_ids: selectedNotes,
    };
    try {
      let threadId: string;
      let text: string;
      if (batch) {
        const result = await sendTasks({ ids, mode, ...common });
        const reasons = result.skipped
          .map((s) => `${all.find((t) => t.id === s.id)?.key ?? "A task"}: ${s.reason}`)
          .join("\n");
        if (!result.started.length) throw new Error(reasons || "No tasks started.");
        threadId = result.started[0]!.thread_id;
        text = result.skipped.length
          ? `${count(result.started.length, "task")} started, ${result.skipped.length} skipped`
          : `${count(result.started.length, "task")} started`;
      } else {
        const result = await sendTask({ id: task!.id, ...common });
        threadId = result.thread_id;
        text = `${task!.key} started`;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.dismiss();
      if (open) openThread(threadId);
      else showToast(text, { kind: "open", threadId });
    } catch (e) {
      const problem = problemFor(e, batch ? "start the tasks" : "start the task");
      Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
      setBusy("");
    }
  }

  return (
    // A formSheet lays out a root ScrollView; a wrapper View around it left the sheet blank.
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 24,
          paddingTop: 4,
          paddingBottom: insets.bottom + 24,
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
        }}
      >
        <SheetChrome
          title={batch ? `Send ${count(tasks.length, "task")}` : "Send to agent"}
          done="Cancel"
          doneLabel="Cancel sending"
        />
        <SheetTitle title={batch ? `Send ${count(tasks.length, "task")}` : "Send to agent"} />
        {batch ? (
          <>
            <View style={{ gap: 6 }}>
              {tasks.map((t) => (
                <View key={t.id} style={[styles.line, { gap: 12 }]}>
                  <StatusGlyph status={t.status} size={16} />
                  <T tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
                    <T tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                      {t.key}
                    </T>
                    {`  ${taskTitle(t)}`}
                  </T>
                </View>
              ))}
            </View>
            <Heading>Run</Heading>
            <View style={{ borderRadius: 15, backgroundColor: colors.raised, paddingVertical: 4 }}>
              <Choice
                label="Separate runs"
                detail="Each task gets its own run, started side by side."
                selected={mode === "separate"}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setMode("separate");
                }}
              />
              <Choice
                label="One run"
                detail="One agent works through every task in one thread."
                selected={mode === "combined"}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setMode("combined");
                }}
              />
            </View>
          </>
        ) : (
          <T tone="secondary" numberOfLines={2}>
            <T tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {task.key}
            </T>
            {`  ${taskTitle(task)}`}
          </T>
        )}

        {global && (
          <>
            <Heading>Project</Heading>
            <T variant="caption" tone="secondary" style={{ marginBottom: 6 }}>
              {batch
                ? "Some of these are Global tasks. Choose where the agent works."
                : "This is a Global task. Choose where the agent works."}
            </T>
            <View style={{ borderRadius: 15, backgroundColor: colors.raised, paddingVertical: 4 }}>
              {lists.projects.map((p) => (
                <Choice
                  key={p.id}
                  label={p.name}
                  leading={<ProjectDot projectId={p.id} size={8} />}
                  selected={p.id === projectId}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setChosenProject(p.id);
                  }}
                />
              ))}
            </View>
          </>
        )}

        <Tap
          label={`Agent: ${summary}. ${expanded ? "Hide" : "Change"} agent, model and workspace`}
          expanded={expanded}
          static
          onPress={() => setExpanded((v) => !v)}
          style={[
            styles.line,
            {
              marginTop: 20,
              gap: 10,
              paddingHorizontal: 14,
              minHeight: 52,
              borderRadius: 15,
              backgroundColor: colors.raised,
            },
          ]}
        >
          <ProviderMark kind={config.provider} size={17} color={colors.ink} />
          <T variant="label" style={{ flex: 1, fontWeight: "400" }} numberOfLines={1}>
            {summary || "Choose an agent"}
          </T>
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={colors.muted} />
        </Tap>
        {expanded && (
          <View>
            <Heading>Agent</Heading>
            {providers.map((p) => (
              <Choice
                key={p.kind}
                label={p.display_name}
                leading={<ProviderMark kind={p.kind} size={17} color={colors.secondary} />}
                selected={p.kind === config.provider}
                onPress={() => chooseProvider(p.kind)}
              />
            ))}
            {!providers.length && (
              <T variant="caption" tone="secondary">
                Set up an agent on your computer to send tasks.
              </T>
            )}
            {(provider?.models?.length ?? 0) > 0 && (
              <>
                <Heading>Model</Heading>
                <Choice
                  label="Agent default"
                  selected={!config.model}
                  onPress={() => setConfig((c) => ({ ...c, model: "", effort: "" }))}
                />
                {provider!.models!.map((m) => (
                  <Choice
                    key={m.id}
                    label={modelLabel(config.provider, m.display_name)}
                    selected={model?.id === m.id}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setConfig((c) => ({ ...c, model: m.id, effort: m.default_effort ?? "" }));
                    }}
                  />
                ))}
              </>
            )}
            {isGit && (
              <>
                <Heading>Workspace</Heading>
                <Choice
                  label="New worktree"
                  detail="Keeps this run’s changes in a separate checkout."
                  selected={config.worktree}
                  onPress={() => setConfig((c) => ({ ...c, worktree: true }))}
                />
                <Choice
                  label="Local checkout"
                  detail={`Works directly in ${project?.name ?? "the project"}.`}
                  selected={!config.worktree}
                  onPress={() => setConfig((c) => ({ ...c, worktree: false }))}
                />
              </>
            )}
          </View>
        )}

        {contextIds.length > 0 && (
          <>
            <Heading
              aside={
                total > 0 ? (
                  <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                    About {formatTokens(total)} tokens
                  </T>
                ) : undefined
              }
            >
              Context
            </Heading>
            {contextIds.map((noteId) => {
              const note = notes.find((n) => n.id === noteId);
              const on = !unchecked.has(noteId);
              const name = note ? noteTitle(note) : "Note";
              return (
                <Tap
                  key={noteId}
                  label={`Include ${name}`}
                  selected={on}
                  static
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setUnchecked((s) => {
                      const next = new Set(s);
                      if (on) next.add(noteId);
                      else next.delete(noteId);
                      return next;
                    });
                  }}
                  style={[styles.line, { gap: 12 }]}
                >
                  <Icon
                    name={on ? "checkmark.square.fill" : "square"}
                    size={19}
                    color={on ? colors.ink : colors.muted}
                  />
                  <T variant="label" style={{ flex: 1, fontWeight: "400" }} numberOfLines={1}>
                    {name}
                  </T>
                  {sizes[noteId] ? (
                    <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                      {formatTokens(sizes[noteId]!)}
                    </T>
                  ) : null}
                </Tap>
              );
            })}
          </>
        )}

        <Heading
          aside={
            prompt !== initialPrompt ? (
              <Tap
                label="Reset prompt"
                onPress={() => {
                  setEdited(false);
                  setPrompt(initialPrompt);
                }}
                hitSlop={6}
                style={{ minHeight: 32 }}
              >
                <T variant="caption" tone="accent">
                  Reset
                </T>
              </Tap>
            ) : undefined
          }
        >
          Prompt
        </Heading>
        <TextInput
          underlineColorAndroid="transparent"
          accessibilityLabel="Prompt"
          value={prompt}
          onChangeText={(text) => {
            setEdited(true);
            setPrompt(text);
          }}
          multiline
          textAlignVertical="top"
          scrollEnabled={false}
          selectionColor={colors.accent}
          style={[
            type.body,
            {
              color: colors.ink,
              fontSize: 15,
              lineHeight: 22,
              minHeight: 140,
              padding: 14,
              borderRadius: 15,
              backgroundColor: colors.raised,
            },
          ]}
        />
        {batch && (
          <T variant="caption" tone="muted" style={{ marginTop: 6 }}>
            Each task is mentioned at the start of the message.
          </T>
        )}

        <View style={{ marginTop: 24, gap: 10 }}>
          <Button busy={busy === "start"} disabled={!ready || !!busy} onPress={() => void start(false)}>
            Start
          </Button>
          <Button
            role="tinted"
            busy={busy === "open"}
            disabled={!ready || !!busy}
            onPress={() => void start(true)}
          >
            Start and open
          </Button>
          <T
            variant="caption"
            tone={blocker ? "negative" : "muted"}
            accessibilityLiveRegion="polite"
            style={{ textAlign: "center", marginTop: 2 }}
          >
            {blocker || "Runs in the background on your computer."}
          </T>
        </View>
      </ScrollView>
  );
}
