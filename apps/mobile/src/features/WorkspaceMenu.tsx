import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { Alert, confirm } from "../ui/Alert";
import { showToast } from "../ui/Toast";
import { failedToast } from "../ui/failedToast";
import {
  MorphingMenu,
  type MenuOrigin,
} from "../components/liquid/MorphingMenu";
import type { Diff, GitStatus, Thread } from "../state/protocol";
import { errorText, refresh, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { type InspectorTab, useLayout } from "../state/layout";
import {
  ErrorBanner,
  Icon,
  IconButton,
  T,
  Tap,
  styles,
  type IconName,
} from "../ui/primitives";
import { GlassCircleButton, GlassGroup, GlassPill, glassEntering, glassExiting } from "../ui/glass";
import Animated, {
  ReduceMotion,
  useReducedMotion,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import { groupFilesByRepo, includedMembers, prButtonLabel } from "../../../../packages/kybern-client/src/groups";
import { prPlan, repoPullRows } from "../state/groups";
import { shortBranch } from "../../../../packages/kybern-client/src/delegations";
import { openAgents } from "./AgentsSheet";
import { useThreadMachineItems } from "./threadActions";

// Workspace menu tabs that have a live inspector pane on wide layouts, so the
// menu can reveal them in the dock instead of pushing a full-screen route.
const INSPECTOR_TAB: Record<string, InspectorTab> = {
  Changes: "changes",
  Files: "files",
  Terminal: "terminal",
  Preview: "preview",
  Notes: "notes",
};

export function WorkspaceMenu({ thread }: { thread?: Thread | null }) {
  const { regular, openInspector } = useLayout();
  const trigger = useRef<View>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const [origin, setOrigin] = useState<MenuOrigin | null>(null);
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = open;
  const close = useCallback(() => setOpen(false), []);
  const closed = useCallback(() => {
    setOrigin(null);
    afterClose.current?.();
    afterClose.current = null;
  }, []);
  function show() {
    trigger.current?.measureInWindow((x, y, width, height) => {
      setOrigin({ x, y, width, height });
      setOpen(true);
    });
  }
  const [git, setGit] = useState<GitStatus>();
  const [diff, setDiff] = useState<Diff>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const threadId = thread?.id;
  const machineMoves = useThreadMachineItems(thread);
  // Git state and the summary come from the thread's own machine (#245).
  const connection = useThreadConnection(threadId);
  async function reload() {
    if (!threadId) return;
    const [status, changes] = await Promise.all([
      rpc("git.status", { thread_id: threadId }),
      rpc("threads.diff", { thread_id: threadId }),
    ]);
    setGit(status);
    setDiff(changes);
  }
  useEffect(() => {
    if (open) {
      setError("");
      void reload().catch((e) => setError(errorText(e, "load the workspace")));
    }
  }, [open, threadId]);
  const adds = diff?.files.reduce((n, f) => n + f.additions, 0);
  const dels = diff?.files.reduce((n, f) => n + f.deletions, 0);
  function navigate(tab: string) {
    const inspectorTab = INSPECTOR_TAB[tab];
    afterClose.current =
      regular && inspectorTab
        ? () => openInspector(inspectorTab)
        : tab === "Preview"
          ? () => router.push({ pathname: "/preview", params: { threadId } })
          : () => router.push({ pathname: "/workspace", params: { threadId, tab } });
    close();
  }
  /** Close first, then go: the menu condenses back into its button before the next screen. */
  function then(action: () => void) {
    afterClose.current = action;
    close();
  }
  async function run(action: () => Promise<unknown>, done: string, failed: string) {
    setBusy(true);
    setError("");
    try {
      await action();
      showToast(done);
      await reload();
      await refresh(threadMachine(threadId));
    } catch (e) {
      // Inside the open menu the error sits under its header; after it closed, a toast says it.
      if (openRef.current) setError(errorText(e, failed));
      else failedToast(e, failed, { params: { thread_id: threadId } });
    } finally {
      setBusy(false);
    }
  }
  function commit() {
    Alert.alert(
      "Commit changes?",
      "Commit all current workspace changes with a generated commit message.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Commit changes",
          onPress: () =>
            void run(() => rpc("git.commit", { thread_id: threadId! }), "Changes committed", "commit your changes"),
        },
      ],
    );
  }
  function createGroupPrs(count: number) {
    Alert.alert(
      `${prButtonLabel(count)}?`,
      "Commit current changes, push each repository's branch, and open a pull request in each, linked to the others.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: prButtonLabel(count),
          onPress: () =>
            void run(
              () => rpc("github.pr.create_group", { thread_id: threadId!, commit_first: true }),
              "Pull requests opened",
              "open the pull requests",
            ),
        },
      ],
    );
  }
  function createPr() {
    Alert.alert(
      "Create pull request?",
      "Commit current changes, push this branch, and open a pull request on GitHub.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Create pull request",
          onPress: () =>
            void run(
              () => rpc("github.pr.create", { thread_id: threadId!, commit_first: true }),
              "Pull request opened",
              "open the pull request",
            ),
        },
      ],
    );
  }
  async function removeWorktree() {
    try {
      const info = await rpc("threads.worktree.inspect", { thread_id: threadId! });
      if (!info.exists) {
        showToast("This worktree was already removed");
        return;
      }
      if (!info.eligible) {
        Alert.alert("This worktree can't be removed yet", info.blockers.join("\n") || "Commit or discard its changes first.");
        return;
      }
      confirm({
        title: "Remove this worktree?",
        message: `Deletes ${info.path}.${info.merged ? ` Its branch ${info.branch} is merged and is deleted too.` : ` The branch ${info.branch} stays.`}`,
        confirm: "Remove",
        onConfirm: () =>
          void run(
            () => rpc("threads.worktree.remove", { thread_id: threadId!, delete_branch: info.merged }),
            "Worktree removed",
            "remove the worktree",
          ),
      });
    } catch (e) {
      failedToast(e, "check the worktree", { params: { thread_id: threadId } });
    }
  }
  // The thread's own pull request opens in the app when it belongs to a project.
  const openPull = (pr: { number: number; url: string }) =>
    then(() =>
      thread?.project_id
        ? router.push({ pathname: "/pull", params: { projectId: thread.project_id, number: String(pr.number) } })
        : void Linking.openURL(pr.url),
    );
  const row = (
    title: string,
    icon: IconName,
    action: () => void,
    disabled = false,
    trailing?: React.ReactNode,
  ) => (
    <Tap
      key={title}
      label={title}
      disabled={disabled || busy}
      onPress={action}
      style={[
        styles.line,
        { gap: 9, paddingHorizontal: 10, paddingVertical: 4 },
      ]}
    >
      <Icon name={icon} size={17} />
      <T
        variant="label"
        numberOfLines={1}
        style={{ flex: 1, fontSize: 14, lineHeight: 20 }}
      >
        {title}
      </T>
      {trailing}
    </Tap>
  );
  // Group threads: one row per repository for branches and pull requests.
  const repos = (git?.repos ?? []).filter((repo) => repo.included);
  const group = repos.length > 0;
  const changed = new Set(
    diff && thread?.members?.length
      ? groupFilesByRepo(diff, includedMembers(thread.members)).filter((g) => g.files.length).map((g) => g.repo.path)
      : (diff?.repos ?? []).filter((repo) => repo.files > 0).map((repo) => repo.repo),
  );
  const pulls = repoPullRows(repos);
  const plan = prPlan(repos, changed);
  const remote = git?.remote_url
    ?.replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "");
  return (
    <>
      {/* The glass "…" circle; the menu grows out of it and covers it, so the
          circle hides while the menu is up. */}
      <View ref={trigger} collapsable={false} style={{ opacity: origin ? 0 : 1 }}>
        <GlassCircleButton name="ellipsis" label="Open thread menu" expanded={open} onPress={show} />
      </View>
      {origin && (
        <MorphingMenu
          origin={origin}
          open={open}
          onClose={close}
          onClosed={closed}
        >
          <View style={[styles.spread, { paddingStart: 12 }]}>
            <T variant="caption" tone="secondary">
              Environment
            </T>
            <IconButton
              name="xmark"
              label="Close thread menu"
              onPress={close}
            />
          </View>
          <ErrorBanner
            error={error}
            onRetry={() => void reload().catch((e) => setError(errorText(e, "load the workspace")))}
          />
          {row(
            "Changes",
            "doc.badge.plus",
            () => navigate("Changes"),
            !diff,
            <View style={[styles.line, { gap: 5 }]}>
              <T variant="label" tone="positive">
                {adds == null ? "" : `+${adds}`}
              </T>
              <T variant="label" tone="negative">
                {dels == null ? "" : `−${dels}`}
              </T>
            </View>,
          )}
          {row(
            thread?.worktree
              ? "Worktree"
              : connection.name || "Local",
            "laptopcomputer",
            () => navigate("Files"),
          )}
          {group &&
            repos.map((repo) =>
              row(
                `${repo.name} · ${repo.branch ?? "no branch"}`,
                "shippingbox",
                () => void Clipboard.setStringAsync(repo.branch ?? ""),
                !repo.branch,
                <T variant="caption" tone="secondary">
                  {repo.ahead ? `↑${repo.ahead}` : ""}
                  {repo.behind ? ` ↓${repo.behind}` : ""}
                </T>,
              ),
            )}
          {!group && !!git?.branch &&
            row(
              shortBranch(git.branch),
              "arrow.triangle.branch",
              () => {
                void Clipboard.setStringAsync(git.branch!);
                showToast("Branch name copied");
              },
              false,
              <T variant="caption" tone="secondary">
                {git.ahead ? `↑${git.ahead}` : ""}
                {git.behind ? ` ↓${git.behind}` : ""}
              </T>,
            )}
          {(git?.is_git || group) &&
            row(
              "Commit changes",
              "point.topleft.down.to.point.bottomright.curvepath",
              commit,
              group ? !repos.some((repo) => repo.dirty_files > 0) : !git?.dirty_files,
            )}
          {group && (
            <>
              <T
                variant="caption"
                tone="secondary"
                style={{
                  paddingHorizontal: 10,
                  paddingTop: 10,
                  paddingBottom: 4,
                }}
              >
                Pull requests
              </T>
              {pulls.map((pull) =>
                row(
                  `${pull.name} · #${pull.pullRequest.number} ${pull.pullRequest.title}`,
                  "arrow.up.right",
                  () => void Linking.openURL(pull.pullRequest.url),
                ),
              )}
              {!!plan.create.length &&
                row(prButtonLabel(plan.create.length), "arrow.triangle.pull", () =>
                  createGroupPrs(plan.create.length),
                )}
              {!pulls.length && !plan.create.length && (
                <T variant="caption" tone="secondary" style={{ paddingHorizontal: 10, paddingBottom: 4 }}>
                  {changed.size ? "No changed repository has a GitHub remote." : "No changes to open a pull request for."}
                </T>
              )}
            </>
          )}
          {!group && !!remote && (
            <>
              <T
                variant="caption"
                tone="secondary"
                style={{
                  paddingHorizontal: 10,
                  paddingTop: 10,
                  paddingBottom: 4,
                }}
              >
                Repository
              </T>
              {row(
                remote.replace(/^https?:\/\/[^/]+\//, ""),
                "link",
                () => void Linking.openURL(remote),
              )}
            </>
          )}
          {!group && git?.is_git && (
            <>
              <T
                variant="caption"
                tone="secondary"
                style={{
                  paddingHorizontal: 10,
                  paddingTop: 10,
                  paddingBottom: 4,
                }}
              >
                Pull request
              </T>
              {git.pull_request
                ? row(
                    `#${git.pull_request.number} ${git.pull_request.title}`,
                    "arrow.up.right",
                    () => openPull(git.pull_request!),
                  )
                : row(
                    "Create pull request",
                    "arrow.triangle.pull",
                    createPr,
                    !remote,
                  )}
            </>
          )}
          <T
            variant="caption"
            tone="secondary"
            style={{ paddingHorizontal: 10, paddingTop: 10, paddingBottom: 4 }}
          >
            Thread
          </T>
          {row(
            thread?.pinned ? "Unpin thread" : "Pin thread",
            "pin",
            () =>
              void run(
                () => rpc("threads.update", { thread_id: threadId!, pinned: !thread?.pinned }),
                thread?.pinned ? "Thread unpinned" : "Thread pinned",
                thread?.pinned ? "unpin the thread" : "pin the thread",
              ),
          )}
          {machineMoves.map((item) => row(item.title, item.icon ?? "laptopcomputer", () => then(() => item.onPress?.())))}
          {row("Thread details", "slider.horizontal.3", () => navigate("More"))}
          {row("Agents and processes", "person.2", () => then(() => openAgents(threadId!, "agents")))}
          {row("Preview", "globe", () => navigate("Preview"))}
          {row("Artifacts", "doc", () => navigate("Artifacts"))}
          {row("Connectors and plugins", "puzzlepiece.extension", () => then(() => router.push({ pathname: "/integrations", params: { threadId } })))}
          {row("Notes", "square.and.pencil", () => navigate("Notes"))}
          {thread?.worktree && !thread.delegation &&
            row("Remove worktree", "trash", () => then(() => void removeWorktree()))}
          {busy && (
            <T variant="caption" tone="secondary" style={{ padding: 12 }}>
              Updating workspace…
            </T>
          )}
        </MorphingMenu>
      )}
    </>
  );
}
/**
 * The thread's floating workspace pills over the transcript's bottom edge:
 * Files, Terminal, Agents (phone only; the inspector dock has them on wide
 * layouts) and "Latest" while the reader is away from the end. All sit in one
 * GlassGroup, so on iOS 26 a pill that arrives near another flows out of it.
 * "Latest" grows in from 0.85 on a critically damped spring and fades out
 * quickly; Reduce Motion cross-fades.
 */
export function WorkspacePill({
  threadId,
  activeTasks = 0,
  onJumpToLatest,
}: {
  threadId: string;
  activeTasks?: number;
  onJumpToLatest?: () => void;
}) {
  const { regular, inspectorOpen, openInspector } = useLayout();
  const reduced = useReducedMotion();
  const pill = { paddingHorizontal: 14, gap: 7 } as const;
  // Phone: the pills open the workspace screens. iPad: the same panes live in
  // the inspector column, so the pills open it on that pane, and step aside
  // while it is open (its own tabs are then on screen).
  const showPills = !regular || !inspectorOpen;
  const openPane = (tab: "Files" | "Terminal") =>
    regular
      ? openInspector(tab === "Files" ? "files" : "terminal")
      : router.push({ pathname: "/workspace", params: { threadId, tab } });
  const openAgentsPane = () =>
    regular ? openInspector("tasks") : router.push({ pathname: "/tasks", params: { threadId } });
  return (
    <GlassGroup
      spacing={12}
      style={{
        width: "100%",
        maxWidth: 760,
        alignSelf: "center",
        alignItems: "center",
        flexDirection: "row",
        paddingHorizontal: 16,
        paddingBottom: 2,
        gap: 8,
      }}
    >
      {showPills && (
        <>
          {(
            [
              ["Files", "folder"],
              ["Terminal", "terminal"],
            ] as const
          ).map(([tab, icon]) => (
            <GlassPill
              key={tab}
              height={40}
              label={`Open ${tab.toLowerCase()}`}
              onPress={() => openPane(tab)}
              style={pill}
            >
              <Icon name={icon} size={16} />
            </GlassPill>
          ))}
          <GlassPill
            height={40}
            label={`Open agents and processes${activeTasks ? `, ${activeTasks} active` : ""}`}
            onPress={openAgentsPane}
            style={pill}
          >
            <Icon name="person.2" size={16} />
            {activeTasks > 0 && (
              <T variant="caption" tone="accent">
                {activeTasks}
              </T>
            )}
          </GlassPill>
        </>
      )}
      <View style={{ flex: 1 }} />
      {onJumpToLatest && (
        <Animated.View
          entering={reduced ? glassEntering({ reduced }) : pillIn}
          exiting={reduced ? glassExiting({ reduced }) : pillOut}
        >
          <GlassPill height={40} label="Jump to latest message" onPress={onJumpToLatest} style={pill}>
            <Icon name="arrow.down" size={14} />
            <T variant="caption" numberOfLines={1}>
              Latest
            </T>
          </GlassPill>
        </Animated.View>
      )}
    </GlassGroup>
  );
}

/** A spring that settles without overshoot: the pill arrives, it was not thrown. */
const PILL_SPRING = { duration: 320, dampingRatio: 1, reduceMotion: ReduceMotion.Never };
// Never from scale 0 or full transparency on glass: start at 0.85 and 0.4.
function pillIn() {
  "worklet";
  return {
    initialValues: { opacity: 0.4, transform: [{ scale: 0.85 }] },
    animations: {
      opacity: withTiming(1, { duration: 120, easing: EASE_OUT }),
      transform: [{ scale: withSpring(1, PILL_SPRING) }],
    },
  };
}
function pillOut() {
  "worklet";
  return {
    initialValues: { opacity: 1, transform: [{ scale: 1 }] },
    animations: {
      opacity: withTiming(0, { duration: DURATION.exit, easing: EASE_OUT }),
      transform: [{ scale: withTiming(0.9, { duration: DURATION.exit, easing: EASE_OUT }) }],
    },
  };
}
