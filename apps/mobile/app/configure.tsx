import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Toggle } from "../src/ui/Toggle";
import { getDraft, setDraft, type DraftOptions } from "../src/state/draft";
import {
  type BranchInfo,
  type PermissionMode,
  type UserMessage,
} from "../src/state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  startNewChat,
  supportsOptimisticCreate,
  useApp,
  useThreadConnection,
} from "../src/state/runtime";
import { optimisticThread } from "../../../packages/kybern-client/src/newChat";
import { newThreadId } from "../src/state/ids";
import { emptyGroupDraft } from "../src/state/groups";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { GroupWorkspace } from "../src/features/GroupWorkspace";
import {
  Button,
  ErrorBanner,
  Group,
  Icon,
  Page,
  Row,
  T,
  Tap,
  styles,
} from "../src/ui/primitives";
import { useMachineTarget } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { useSandboxSignIns } from "../src/state/sandboxSignIns";
import { sandboxProviders } from "../../../packages/kybern-client/src/sandboxAgentChoice";
import { providerMachine, threadProviderMachine } from "../src/state/providerSource";
import { radius, useTheme } from "../src/ui/theme";
import { ModelSheet, type SheetTarget } from "../src/features/ModelSheet";
import type { ModelChoice } from "../../../packages/kybern-client/src/models";
import { useLists } from "../src/state/useLists";

const permissions: { value: PermissionMode; title: string; detail: string }[] =
  [
    {
      value: "supervised",
      title: "Ask before acting",
      detail: "Review commands and edits before they run.",
    },
    {
      value: "accept-edits",
      title: "Allow edits",
      detail: "Approve file edits automatically; ask about commands.",
    },
    {
      value: "auto",
      title: "Automatic",
      detail: "Let the agent choose when to ask for approval.",
    },
    {
      value: "full-access",
      title: "Full access",
      detail: "Allow commands and edits without asking.",
    },
  ];
export default function Configure() {
  const { threadId, handoff } = useLocalSearchParams<{
    threadId?: string;
    handoff?: string;
  }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const thread = app.threads.find((t) => t.id === threadId);
  const [options, setOptions] = useState<DraftOptions>(() =>
    thread
      ? {
          projectId: thread.project_id,
          provider: thread.provider.kind,
          instance: thread.provider.instance,
          model: thread.model ?? "",
          effort: thread.effort ?? "",
          permission: thread.permission_mode,
          worktree: !!thread.worktree,
          baseBranch: "",
          ...emptyGroupDraft,
        }
      : getDraft(),
  );
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [section, setSection] = useState("");
  const project = lists.projects.find((p) => p.id === options.projectId);
  // A new thread's agents are those of the machine it will run on (`state/machineTarget.ts`); an open thread keeps its own.
  const target = useMachineTarget(threadId ? undefined : project);
  const connection = useThreadConnection(threadId);
  const providerSource = threadId ? threadProviderMachine(connection) : providerMachine(target);
  const machineProviders = useProviders(providerSource);
  // A thread in a sandbox offers the agents its sandbox runs, none of the computer's accounts (`sandboxAgentChoice.ts`).
  const signIns = useSandboxSignIns(handoff ? null : thread);
  const boxed = !!thread?.sandbox && !handoff && signIns.length > 0;
  const providers = useMemo(
    () => (boxed ? sandboxProviders(signIns, machineProviders) : machineProviders),
    [boxed, signIns, machineProviders],
  );
  const provider = providers.find((p) => p.kind === options.provider);
  const patch = (value: Partial<DraftOptions>) => {
    setOptions((p) => ({ ...p, ...value }));
  };
  useEffect(() => {
    let alive = true;
    if (options.projectId && !threadId && !isGroupProject(project))
      void rpc("git.branches", { project_id: options.projectId })
        .then((r) => {
          if (alive) setBranches(r.branches);
        })
        .catch(() => {
          if (alive) setBranches([]);
        });
    return () => {
      alive = false;
    };
  }, [options.projectId, threadId]);
  /** Choosing a model commits the agent account and the model together. */
  function chooseTarget(target: SheetTarget, m: ModelChoice) {
    const next = providers.find((p) => p.kind === target.kind);
    if (!next?.available) return;
    const effort = !m.custom && (!thread || handoff || target.kind !== options.provider || provider?.supports_effort_switch) ? (m.default_effort ?? "") : options.effort;
    patch({
      provider: target.kind,
      instance: target.instance,
      model: m.id,
      effort: m.custom ? "" : effort,
      permission: next.supported_permission_modes.includes(options.permission)
        ? options.permission
        : (next.supported_permission_modes[0] ?? "supervised"),
    });
    void Haptics.selectionAsync();
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      if (threadId && handoff) {
        const source = await rpc("threads.get", { thread_id: threadId });
        const transcript = source.transcript
          .flatMap((e) =>
            e.role === "user"
              ? [
                  `User: ${e.message.parts.map((p) => (p.type === "text" ? p.text : p.type === "file_mention" ? `@${p.path}` : `[${p.type}]`)).join("\n")}`,
                ]
              : e.role === "assistant" && e.text
                ? [`Assistant: ${e.text}`]
                : [],
          )
          .join("\n\n");
        const message: UserMessage = {
          parts: [
            {
              type: "text",
              text: `Continue this coding session from the conversation below. Read the project before acting and preserve completed work.\n\n${transcript}`,
            },
          ],
        };
        const provider = { kind: options.provider, instance: options.instance };
        const params = {
          project_id: options.projectId,
          provider,
          permission_mode: options.permission,
          model: options.model || undefined,
          effort: options.effort || undefined,
        };
        if (!supportsOptimisticCreate()) {
          // An older daemon names the thread itself: wait for it, then open that thread.
          const created = await rpc("threads.create", { ...params, message });
          void refresh();
          router.dismiss();
          router.push({ pathname: "/thread/[id]", params: { id: created.id } });
          return;
        }
        // Optimistic, as from Home: the new thread opens now and the daemon makes it behind it.
        const createdId = newThreadId();
        startNewChat(
          {
            threadId: createdId,
            messageId: newThreadId(),
            message,
            worktree: false,
            thread: optimisticThread({
              id: createdId,
              projectId: options.projectId,
              provider,
              model: options.model || null,
              effort: options.effort || null,
              permissionMode: options.permission,
              message,
              title: thread ? `${thread.title} (handoff)` : undefined,
            }),
          },
          (first, messageId) => rpc("threads.create", { ...params, message: first, thread_id: createdId, message_id: messageId }),
          { seed: true },
        );
        router.dismiss();
        router.push({ pathname: "/thread/[id]", params: { id: createdId } });
      } else if (threadId) {
        await rpc("threads.update", {
          thread_id: threadId,
          ...(options.model !== (thread?.model ?? "")
            ? { model: options.model }
            : {}),
          ...(options.effort !== (thread?.effort ?? "")
            ? { effort: options.effort }
            : {}),
          ...(options.permission !== thread?.permission_mode
            ? { permission_mode: options.permission }
            : {}),
        });
        await Promise.all([refresh(), loadThread(threadId)]);
        router.back();
      } else {
        setDraft(options);
        router.back();
      }
    } catch (e) {
      setError(errorText(e, "save your changes"));
    } finally {
      setBusy(false);
    }
  }
  const choose = (
    title: string,
    value: string,
    selected: boolean,
    onPress: () => void,
    detail?: string,
  ) => (
    <Tap
      key={value}
      label={title}
      selected={selected}
      onPress={onPress}
      style={[
        styles.spread,
        {
          padding: 14,
          borderRadius: 15,
          backgroundColor: selected ? colors.raised : undefined,
        },
      ]}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <T variant="label">{title}</T>
        {detail && (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        )}
      </View>
      {selected && <Icon name="checkmark" size={16} color={colors.accent} />}
    </Tap>
  );
  return (
    <Page>
      {!threadId && (
        <Group title="Project">
          <Row
            title={project?.name ?? "Choose a project"}
            icon="folder"
            onPress={() => setSection(section === "project" ? "" : "project")}
          />
          {section === "project" &&
            lists.projects.map((p) =>
              choose(
                p.name,
                p.id,
                p.id === options.projectId,
                () => {
                  patch({ projectId: p.id, baseBranch: "" });
                  setSection("");
                },
                p.path,
              ),
            )}
          {!lists.projects.length && (
            <Button onPress={() => router.push("/projects")}>
              Add a project
            </Button>
          )}
        </Group>
      )}
      {/* The model sheet, inside the page: agent account, model, effort. */}
      <Group title={handoff ? "Hand off to" : "Agent & model"}>
        <View
          style={{
            height: 520,
            borderRadius: radius.lg,
            overflow: "hidden",
            backgroundColor: colors.background,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.line,
          }}
        >
          <ModelSheet
            embedded
            providers={providers}
            machine={providerSource}
            current={{ kind: options.provider, instance: options.instance, model: options.model, effort: options.effort }}
            sandbox={boxed}
            lockedReason={
              threadId && !handoff
                ? thread?.sandbox
                  ? "This sandbox keeps its agent."
                  : "This thread keeps its agent. Hand it off to use another."
                : null
            }
            onChoose={(target, m) => chooseTarget(target, m)}
            onCustom={(target, id) => chooseTarget(target, { id, display_name: id, custom: true })}
            onEffort={(effort) => patch({ effort })}
            onVariant={(model) => patch({ model })}
          />
        </View>
      </Group>
      <Group title="Permissions">
        {permissions
          .filter((p) => provider?.supported_permission_modes.includes(p.value))
          .map((p) =>
            choose(
              p.title,
              p.value,
              options.permission === p.value,
              () => patch({ permission: p.value }),
              p.detail,
            ),
          )}
      </Group>
      {!threadId && project && isGroupProject(project) && (
        <GroupWorkspace project={project} options={options} patch={patch} />
      )}
      {!threadId && project?.is_git && !isGroupProject(project) && (
        <Group title="Workspace">
          <Row
            title="Use a worktree"
            detail="Keep this thread’s changes in a separate checkout."
            trailing={
              <Toggle
                accessibilityLabel="Use a worktree"
                value={options.worktree}
                onValueChange={(worktree) => patch({ worktree })}
                trackColor={{ true: colors.accent }}
              />
            }
          />
          <Row
            title="Base branch"
            detail={options.baseBranch || "Current branch"}
            onPress={() => setSection(section === "branch" ? "" : "branch")}
          />
          {section === "branch" && (
            <>
              {choose("Current branch", "current", !options.baseBranch, () =>
                patch({ baseBranch: "" }),
              )}
              {branches.map((b) =>
                choose(b.name, b.name, b.name === options.baseBranch, () => {
                  patch({ baseBranch: b.name });
                  setSection("");
                }),
              )}
            </>
          )}
        </Group>
      )}
      <ErrorBanner error={error} />
      <Button role="prominent"
        onPress={() => void save()}
        busy={busy}
        disabled={!provider?.available || !project}
      >
        {handoff ? "Hand off conversation" : "Save setup"}
      </Button>
    </Page>
  );
}
