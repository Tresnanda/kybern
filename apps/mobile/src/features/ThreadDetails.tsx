// Thread details: the sheet the thread's title pill opens. One calm page in the
// Synara style, no stack of cards:
//
//   [mark]  Title (edits in place)                 ✎
//           📁 kybern · 💻 SatyaMas
//
//   ┌ one quiet block on `card` ───────────────────────┐
//   │ ⑂  Worktree     kybern/4f2a91c3 ↑2                │  tap: copy
//   │ ▣  Model        Opus 5.5 · High                ›  │  the model sheet
//   │ ⛨  Permissions  Ask before acting              ›  │  the permission sheet
//   │ ◔  Context      42% used                       ›  │  usage, limits, Compact
//   │ ◷  Created      Dec 3, 2:04 PM                    │
//   │ ↻  Updated      5m ago                            │
//   │ ⇡  Pull request #12 Fix the thing              ›  │  when there is one
//   └───────────────────────────────────────────────────┘
//   ( Changes ) ( Commit ) ( Hand off )                     three action tiles
//   Preview · Artifacts · Notes · Skills… · Connectors…     plain rows, no hairlines
//   Open repository · Checkpoints ⌄ · Release session
//   Remove worktree · Archive thread                        red, set apart
//
// Agent activity is not here: the Agents pill and its sheet own it.
import { router } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Linking, Platform, View } from "react-native";
import { shortBranch } from "../../../../packages/kybern-client/src/delegations";
import { isChildThread } from "../../../../packages/kybern-client/src/subagents";
import { machineParity } from "../state/machineActions";
import { useComposerProviders } from "../state/machineProviders";
import { isFreeChatProject, type Checkpoint, type GitStatus, type Thread } from "../state/protocol";
import { repoPullRows } from "../state/groups";
import { threadMachineLine } from "../state/threadMachineModel";
import { relativeTime } from "../state/threadList";
import { sandboxPlace, sandboxSpoken } from "../state/sandbox";
import { loadThread, machineHub, refresh, rpc, threadMachine, useMachineView, useThread, useThreadLive } from "../state/runtime";
import { useLists } from "../state/useLists";
import { Alert, confirm } from "../ui/Alert";
import { failedToast } from "../ui/failedToast";
import { InsetGroup, ListRow } from "../ui/List";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { radius, space, useTheme, useType } from "../ui/theme";
import { showToast } from "../ui/Toast";
import { MachineGlyph } from "./MachineGlyph";
import { effortLabel, pillModelName } from "./modelPickerModel";
import { permissionLabel } from "./settings/labels";
import { archiveThread, unarchiveThread } from "./threadActions";
import { TextInput } from "../ui/Text";

export function ThreadDetails({ thread, rename = false }: { thread: Thread; rename?: boolean }) {
  const threadId = thread.id;
  const live = useThreadLive(threadId);
  const snapshot = useThread(threadId);
  const [git, setGit] = useState<GitStatus>();
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const idle = thread.status !== "running" && thread.status !== "awaiting-approval";

  const reloadGit = useCallback(async () => {
    setGit(await rpc("git.status", { thread_id: threadId }));
  }, [threadId]);
  useEffect(() => {
    if (!live) return;
    let alive = true;
    rpc("git.status", { thread_id: threadId })
      .then((status) => alive && setGit(status))
      .catch(() => {});
    rpc("threads.checkpoints", { thread_id: threadId })
      .then((result) => alive && setCheckpoints(result.checkpoints))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [threadId, live, thread.last_seq]);

  async function run(work: () => Promise<unknown>, done: string | undefined, failed: string) {
    try {
      await work();
      if (done) showToast(done);
      await refresh(threadMachine(threadId));
      await loadThread(threadId).catch(() => {});
      await reloadGit().catch(() => {});
    } catch (e) {
      failedToast(e, failed, { params: { thread_id: threadId } });
    }
  }
  const confirmRun = (title: string, message: string, verb: string, work: () => Promise<unknown>, done: string, failed: string) =>
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      { text: verb, onPress: () => void run(work, done, failed) },
    ]);

  const repos = (git?.repos ?? []).filter((repo) => repo.included);
  const group = repos.length > 0;
  const pulls = group ? repoPullRows(repos) : [];
  const pull = !group ? git?.pull_request : null;
  const remote = git?.remote_url?.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "");
  const dirty = group ? repos.some((repo) => repo.dirty_files > 0) : !!git?.dirty_files;
  const openPull = (pr: { number: number; url: string }) =>
    thread.project_id
      ? router.push({ pathname: "/pull", params: { projectId: thread.project_id, number: String(pr.number) } })
      : void Linking.openURL(pr.url);

  async function removeWorktree() {
    try {
      const info = await rpc("threads.worktree.inspect", { thread_id: threadId });
      if (!info.exists) return showToast("This worktree was already removed");
      if (!info.eligible) {
        Alert.alert("This worktree can't be removed yet", info.blockers.join("\n") || "Commit or discard its changes first.");
        return;
      }
      confirm({
        title: "Remove this worktree?",
        message: `Deletes ${info.path}.${info.merged ? ` Its branch ${info.branch} is merged and is deleted too.` : ` The branch ${info.branch} stays.`}`,
        confirm: "Remove",
        onConfirm: () =>
          void run(() => rpc("threads.worktree.remove", { thread_id: threadId, delete_branch: info.merged }), "Worktree removed", "remove the worktree"),
      });
    } catch (e) {
      failedToast(e, "check the worktree", { params: { thread_id: threadId } });
    }
  }

  const go = (pathname: string, params: Record<string, string> = {}) => () =>
    router.push({ pathname: pathname as never, params: { threadId, ...params } });
  const openTab = (tab: string) => () =>
    tab === "Preview" ? go("/preview")() : router.push({ pathname: "/workspace", params: { threadId, tab } });

  const checkpointItems: MenuItem[] = [...checkpoints].reverse().map((checkpoint, i) => {
    const n = checkpoints.length - i;
    return {
      title: `Checkpoint ${n}`,
      subtitle: new Date(checkpoint.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
      icon: "clock.arrow.circlepath" as const,
      onPress: () =>
        confirm({
          title: `Restore checkpoint ${n}?`,
          message: "Workspace files and the conversation return to this point.",
          confirm: "Restore",
          destructive: true,
          onConfirm: () =>
            void run(() => rpc("threads.revert", { thread_id: threadId, turn_id: checkpoint.turn_id }), "Checkpoint restored", "restore the checkpoint"),
        }),
    };
  });

  const archived = thread.status === "archived";
  const child = isChildThread(thread);

  return (
    <View style={{ gap: space.xl }}>
      <Header thread={thread} rename={rename} onRename={(title) => run(() => rpc("threads.update", { thread_id: threadId, title }), "Thread renamed", "rename the thread")} />
      <Facts
        thread={thread}
        git={git}
        pull={pull ?? null}
        groupPulls={pulls.map((row) => ({ key: row.name, title: `${row.name} #${row.pullRequest.number}`, onPress: () => void Linking.openURL(row.pullRequest.url) }))}
        usedPercent={contextPercent(snapshot.providerUsage?.context)}
        onPull={openPull}
      />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <ActionTile icon="doc.badge.plus" title="Changes" onPress={openTab("Changes")} />
        {(git?.is_git || group) && (
          <ActionTile
            icon="point.topleft.down.to.point.bottomright.curvepath"
            title="Commit"
            label="Commit changes"
            disabled={!dirty}
            onPress={() =>
              confirmRun(
                "Commit changes?",
                "Commit all current workspace changes with a generated commit message.",
                "Commit changes",
                () => rpc("git.commit", { thread_id: threadId }),
                "Changes committed",
                "commit your changes",
              )
            }
          />
        )}
        {/* It would start in a folder on the computer, where the sandbox's work isn't. */}
        {!child && !thread.sandbox && (
          <ActionTile
            icon="arrow.triangle.swap"
            title="Hand off"
            label="Hand off to another agent"
            onPress={go("/configure", { handoff: "1" })}
          />
        )}
      </View>
      <InsetGroup>
        <ListRow leading="globe" title="Preview" onPress={openTab("Preview")} />
        <ListRow leading="doc" title="Artifacts" onPress={openTab("Artifacts")} />
        <ListRow leading="square.and.pencil" title="Notes" onPress={openTab("Notes")} />
        <ListRow leading="command" title="Skills, plugins, and commands" onPress={go("/capabilities")} />
        <ListRow leading="puzzlepiece.extension" title="Tools" onPress={go("/integrations")} />
        {!group && remote ? (
          <ListRow leading="link" title="Open repository" value={remote.replace(/^https?:\/\/[^/]+\//, "")} onPress={() => void Linking.openURL(remote)} />
        ) : null}
        {checkpoints.length ? (
          <ListRow leading="clock.arrow.circlepath" title="Restore a checkpoint" value={String(checkpoints.length)} valueMenu={checkpointItems} />
        ) : null}
        <ListRow
          leading="pause.circle"
          title="Release agent session"
          disabled={!idle}
          onPress={() => void run(() => rpc("threads.release", { thread_id: threadId }), "Session released", "release the session")}
        />
      </InsetGroup>
      <InsetGroup>
        {thread.worktree && !thread.delegation && !thread.sandbox ? (
          <ListRow leading="trash" title="Remove worktree" destructive onPress={() => void removeWorktree()} />
        ) : null}
        {child ? null : archived ? (
          <ListRow leading="tray.and.arrow.up" title="Unarchive thread" onPress={() => void unarchiveThread(threadId, { announce: true })} />
        ) : (
          <ListRow
            leading="archivebox"
            title="Archive thread"
            destructive
            onPress={() =>
              void archiveThread(threadId, thread.updated_at)
                .then(() => router.dismissTo("/library"))
                .catch((e) => failedToast(e, "archive the thread", { params: { thread_id: threadId } }))
            }
          />
        )}
      </InsetGroup>
    </View>
  );
}

/** Unknown (null) right after a compaction, until the next turn measures the context again. */
function contextPercent(context: { used_tokens: number; window_tokens: number; unknown?: boolean } | null | undefined) {
  if (!context || context.window_tokens <= 0 || context.unknown) return null;
  return Math.round(Math.min(1, context.used_tokens / context.window_tokens) * 100);
}

/** The agent's mark, the title that edits in place, and where the thread runs. */
function Header({ thread, rename, onRename }: { thread: Thread; rename: boolean; onRename: (title: string) => Promise<unknown> }) {
  const { colors } = useTheme();
  const type = useType();
  const input = useRef<TextInput>(null);
  const [title, setTitle] = useState(thread.title);
  const [editing, setEditing] = useState(false);
  // A rename from elsewhere (the desktop, the agent) lands while not editing.
  useEffect(() => {
    if (!editing) setTitle(thread.title);
  }, [thread.title, editing]);
  useEffect(() => {
    if (!rename) return;
    // After the sheet has settled, so the keyboard doesn't fight its entrance.
    const timer = setTimeout(() => input.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [rename]);
  const commit = () => {
    setEditing(false);
    const next = title.trim();
    if (!next) return setTitle(thread.title);
    if (next !== thread.title) void onRename(next);
  };

  const lists = useLists(null);
  // The thread may be its own machine's copy; the list may show another machine's checkout of its project.
  const project = lists.projectOf(thread);
  const where = project?.name ?? (isFreeChatProject(thread.project_id) ? "Free chat" : null);
  const view = useMachineView();
  const hostId = machineHub().machineOfThread(thread.id);
  const host = hostId && machineParity(hostId) ? view.machines.find((m) => m.machineId === hostId) : undefined;
  const machineLine = threadMachineLine(view.machines.length, host);

  return (
    <View style={{ flexDirection: "row", gap: space.md, alignItems: "flex-start" }}>
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          backgroundColor: colors.card,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <ProviderMark kind={thread.provider.kind} size={24} />
      </View>
      <View style={{ flex: 1, gap: space["2xs"] }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <TextInput
            ref={input}
            value={title}
            onChangeText={setTitle}
            onFocus={() => setEditing(true)}
            onBlur={commit}
            onSubmitEditing={commit}
            returnKeyType="done"
            submitBehavior="blurAndSubmit"
            multiline
            placeholder="New thread"
            placeholderTextColor={colors.muted}
            accessibilityLabel="Thread title"
            accessibilityHint="Edit to rename the thread"
            selectionColor={colors.accent}
            style={{
              flex: 1,
              ...type.title,
              letterSpacing: 0,
              color: colors.ink,
              padding: 0,
              paddingVertical: Platform.OS === "android" ? 0 : 2,
              textAlignVertical: "top",
            }}
          />
          {!editing && (
            <Tap label="Rename thread" feedback="scale" hitSlop={8} onPress={() => input.current?.focus()} style={{ width: 36, height: 36 }}>
              <Icon name="pencil" size={16} color={colors.muted} />
            </Tap>
          )}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          {where ? <Where icon={<Icon name="folder" size={14} color={colors.muted} />} text={where} /> : null}
          {thread.sandbox ? (
            <Where icon={<ServiceTile service={thread.sandbox.service} size={16} />} text={sandboxPlace(thread.sandbox)} label={sandboxSpoken(thread.sandbox)} />
          ) : machineLine && host ? (
            <Where icon={<MachineGlyph glyph={host.glyph} size={14} />} text={host.name} />
          ) : null}
        </View>
      </View>
    </View>
  );
}

function Where({ icon, text, label }: { icon: ReactNode; text: string; label?: string }) {
  return (
    <View accessible={!!label} accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1 }}>
      {icon}
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {text}
      </T>
    </View>
  );
}

/** One quiet "key · value" block: rows on `card`, a small icon each, no lines between them. */
function Facts({
  thread,
  git,
  pull,
  groupPulls,
  usedPercent,
  onPull,
}: {
  thread: Thread;
  git: GitStatus | undefined;
  pull: { number: number; title: string; url: string } | null;
  groupPulls: { key: string; title: string; onPress: () => void }[];
  usedPercent: number | null;
  onPull: (pr: { number: number; url: string }) => void;
}) {
  const { colors } = useTheme();
  const providers = useComposerProviders(thread);
  const catalog = providers.find((p) => p.kind === thread.provider.kind)?.models ?? [];
  const model = [pillModelName(catalog, thread.model), thread.effort ? effortLabel(thread.effort) : ""].filter(Boolean).join(" · ");
  const branch = thread.worktree?.branch ?? git?.branch ?? null;
  const drift = [git?.ahead ? `↑${git.ahead}` : "", git?.behind ? `↓${git.behind}` : ""].filter(Boolean).join(" ");
  const created = new Date(thread.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const updated = relativeTime(thread.updated_at);
  const open = (pathname: string) => () => router.push({ pathname: pathname as never, params: { threadId: thread.id } });
  return (
    <View
      style={{
        backgroundColor: colors.card,
        borderRadius: radius.lg,
        borderCurve: "continuous",
        paddingHorizontal: space.lg,
        paddingVertical: space.sm,
      }}
    >
      {branch ? (
        <Fact
          icon="arrow.triangle.branch"
          name={thread.worktree ? "Worktree" : "Branch"}
          value={[shortBranch(branch), drift].filter(Boolean).join("  ")}
          mono
          hint="Copies the branch name"
          onPress={() => void Clipboard.setStringAsync(branch).then(() => showToast("Branch name copied"))}
        />
      ) : null}
      <Fact icon="cpu" name="Model" value={model} onPress={open("/composer-options")} />
      <Fact icon="lock.shield" name="Permissions" value={permissionLabel(thread.permission_mode)} onPress={open("/composer-permissions")} />
      <Fact icon="chart.bar" name="Context" value={usedPercent == null ? "Not reported" : `${usedPercent}% used`} onPress={open("/composer-usage")} />
      <Fact icon="clock" name="Created" value={created} />
      <Fact icon="clock.arrow.circlepath" name="Updated" value={updated === "Now" ? "Just now" : `${updated} ago`} />
      {pull ? <Fact icon="arrow.triangle.pull" name="Pull request" value={`#${pull.number} ${pull.title}`} onPress={() => onPull(pull)} /> : null}
      {groupPulls.map((row) => (
        <Fact key={row.key} icon="arrow.triangle.pull" name="Pull request" value={row.title} onPress={row.onPress} />
      ))}
    </View>
  );
}

const KEY_WIDTH = 104;

function Fact({
  icon,
  name,
  value,
  mono,
  hint,
  onPress,
}: {
  icon: IconName;
  name: string;
  value: string;
  mono?: boolean;
  hint?: string;
  onPress?: () => void;
}) {
  const { colors } = useTheme();
  const body = (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 40, gap: space.sm }}>
      <Icon name={icon} size={16} color={colors.muted} />
      <T variant="subhead" tone="secondary" numberOfLines={1} style={{ width: KEY_WIDTH }}>
        {name}
      </T>
      <T variant={mono ? "code" : "subhead"} numberOfLines={1} ellipsizeMode={mono ? "middle" : "tail"} style={{ flex: 1 }}>
        {value}
      </T>
      {onPress && !hint ? <Icon name="chevron.right" size={12} color={colors.muted} /> : null}
    </View>
  );
  if (!onPress) return <View accessible accessibilityLabel={`${name}: ${value}`}>{body}</View>;
  return (
    <Tap label={`${name}: ${value}`} hint={hint} pressScale={0.98} onPress={onPress} style={{ flexDirection: "row" }}>
      <View style={{ flex: 1 }}>{body}</View>
    </Tap>
  );
}

/** One of the three main actions: icon over a short label on `card`, equal widths. */
function ActionTile({
  icon,
  title,
  label,
  disabled,
  onPress,
}: {
  icon: IconName;
  title: string;
  label?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label ?? title}
      disabled={disabled}
      onPress={onPress}
      style={{
        flex: 1,
        minHeight: 72,
        // Icon over label, centred in the tile with real inner padding (the label used to sit on the tile's edge).
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingVertical: space.md,
        paddingHorizontal: space.sm,
        borderRadius: radius.md,
        borderCurve: "continuous",
        backgroundColor: colors.card,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <Icon name={icon} size={22} color={colors.ink} />
      <T variant="footnote" numberOfLines={1} style={{ textAlign: "center" }}>
        {title}
      </T>
    </Tap>
  );
}
