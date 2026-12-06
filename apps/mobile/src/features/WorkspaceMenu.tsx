import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Linking, View } from "react-native";
import Animated, { ReduceMotion, useReducedMotion, withSpring, withTiming } from "react-native-reanimated";
import { prButtonLabel } from "../../../../packages/kybern-client/src/groups";
import { shortBranch } from "../../../../packages/kybern-client/src/delegations";
import { isChildThread } from "../../../../packages/kybern-client/src/subagents";
import providerMarks from "../generated/provider-marks.json";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import { type InspectorTab, useLayout } from "../state/layout";
import { childIsRunning } from "../state/orchestration";
import { prPlan, repoPullRows } from "../state/groups";
import type { GitStatus, ProviderKind, Thread } from "../state/protocol";
import { refresh, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { Alert, confirm } from "../ui/Alert";
import { failedToast } from "../ui/failedToast";
import { GlassCircleButton, GlassPill, GlassSurface, glassEntering, glassExiting, useGlass } from "../ui/glass";
import { GlassMenuButton } from "../ui/glass/PageChrome";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";
import { openAgents } from "./AgentsSheet";
import { agentsPill, PILL_MARK, stackWidth } from "./agentsPillModel";
import { WaitingBadge } from "./HeldMessages";
import { archiveThread, useThreadMachineItems } from "./threadActions";

// Workspace pages that have a live inspector pane on wide layouts, so the menu
// reveals them in the dock instead of pushing a full-screen route.
const INSPECTOR_TAB: Record<string, InspectorTab> = {
  Changes: "changes",
  Preview: "preview",
  Notes: "notes",
};

/**
 * The thread's "…" menu, lean: the few things people do to a thread often, in
 * order of use, and everything else in one More submenu. Files, Terminal and
 * Agents are on the capsule above the composer; rename, setup and the rest of
 * the thread's settings are in Thread details (the title pill).
 *
 *   Rename…                      → Thread details (title field)
 *   Pin / Unpin thread
 *   Open pull request #12        (when the branch has one)
 *   Fork to another machine…     (two or more machines)
 *   More ▸  Changes · Commit changes · Create pull request(s) · group PRs
 *           Copy branch name · Open repository · Continue on another machine…
 *           Preview · Artifacts · Notes · Connectors and plugins
 *           Thread details · Remove worktree
 *   Archive thread               (Undo in the toast)
 *
 * Git state comes from the thread's own machine (#245), read when the thread
 * opens and after each turn, so the menu opens complete without waiting.
 */
export function WorkspaceMenu({ thread }: { thread?: Thread | null }) {
  const { regular, openInspector } = useLayout();
  const [git, setGit] = useState<GitStatus>();
  const threadId = thread?.id;
  const machineMoves = useThreadMachineItems(thread);
  const connection = useThreadConnection(threadId);
  const idle = thread?.status !== "running" && thread?.status !== "awaiting-approval";
  const reload = useCallback(async () => {
    if (!threadId) return;
    setGit(await rpc("git.status", { thread_id: threadId }));
  }, [threadId]);
  useEffect(() => {
    setGit(undefined);
  }, [threadId]);
  useEffect(() => {
    if (connection.open && idle) void reload().catch(() => {});
  }, [reload, connection.open, idle, thread?.last_seq]);
  if (!thread || !threadId) return <GlassCircleButton name="ellipsis" label="Thread options" disabled onPress={() => {}} />;

  function navigate(tab: string) {
    const inspectorTab = INSPECTOR_TAB[tab];
    if (regular && inspectorTab) openInspector(inspectorTab);
    else if (tab === "Preview") router.push({ pathname: "/preview", params: { threadId } });
    else router.push({ pathname: "/workspace", params: { threadId, tab } });
  }
  async function run(action: () => Promise<unknown>, done: string, failed: string) {
    try {
      await action();
      showToast(done);
      await reload();
      await refresh(threadMachine(threadId));
    } catch (e) {
      failedToast(e, failed, { params: { thread_id: threadId } });
    }
  }
  const confirmRun = (title: string, message: string, verb: string, action: () => Promise<unknown>, done: string, failed: string) =>
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      { text: verb, onPress: () => void run(action, done, failed) },
    ]);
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
    thread.project_id
      ? router.push({ pathname: "/pull", params: { projectId: thread.project_id, number: String(pr.number) } })
      : void Linking.openURL(pr.url);

  // Group threads: branches and pull requests per repository.
  const repos = (git?.repos ?? []).filter((repo) => repo.included);
  const group = repos.length > 0;
  const changed = new Set(repos.filter((repo) => repo.dirty_files > 0 || repo.ahead > 0).map((repo) => repo.repo));
  const pulls = repoPullRows(repos);
  const plan = prPlan(repos, changed);
  const remote = git?.remote_url?.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "");
  const pull = !group ? git?.pull_request : null;
  const [fork, ...otherMoves] = machineMoves;

  const more: MenuItem[] = [
    { title: "Changes", icon: "doc.badge.plus", onPress: () => navigate("Changes") },
    ...(git?.is_git || group
      ? [
          {
            title: "Commit changes",
            icon: "point.topleft.down.to.point.bottomright.curvepath" as const,
            disabled: group ? !repos.some((repo) => repo.dirty_files > 0) : !git?.dirty_files,
            onPress: () =>
              confirmRun(
                "Commit changes?",
                "Commit all current workspace changes with a generated commit message.",
                "Commit changes",
                () => rpc("git.commit", { thread_id: threadId }),
                "Changes committed",
                "commit your changes",
              ),
          },
        ]
      : []),
    ...(group
      ? [
          ...pulls.map((row) => ({
            title: `${row.name} #${row.pullRequest.number}`,
            subtitle: row.pullRequest.title,
            icon: "arrow.up.right" as const,
            onPress: () => void Linking.openURL(row.pullRequest.url),
          })),
          ...(plan.create.length
            ? [
                {
                  title: prButtonLabel(plan.create.length),
                  icon: "arrow.triangle.pull" as const,
                  onPress: () =>
                    confirmRun(
                      `${prButtonLabel(plan.create.length)}?`,
                      "Commit current changes, push each repository's branch, and open a pull request in each, linked to the others.",
                      prButtonLabel(plan.create.length),
                      () => rpc("github.pr.create_group", { thread_id: threadId, commit_first: true }),
                      "Pull requests opened",
                      "open the pull requests",
                    ),
                },
              ]
            : []),
        ]
      : git?.is_git && !pull && remote
        ? [
            {
              title: "Create pull request",
              icon: "arrow.triangle.pull" as const,
              onPress: () =>
                confirmRun(
                  "Create pull request?",
                  "Commit current changes, push this branch, and open a pull request on GitHub.",
                  "Create pull request",
                  () => rpc("github.pr.create", { thread_id: threadId, commit_first: true }),
                  "Pull request opened",
                  "open the pull request",
                ),
            },
          ]
        : []),
    ...(!group && git?.branch
      ? [
          {
            title: "Copy branch name",
            subtitle: [shortBranch(git.branch), git.ahead ? `↑${git.ahead}` : "", git.behind ? `↓${git.behind}` : ""].filter(Boolean).join(" "),
            icon: "arrow.triangle.branch" as const,
            onPress: () => void Clipboard.setStringAsync(git.branch!).then(() => showToast("Branch name copied")),
          },
        ]
      : []),
    ...(!group && remote
      ? [{ title: "Open repository", subtitle: remote.replace(/^https?:\/\/[^/]+\//, ""), icon: "link" as const, onPress: () => void Linking.openURL(remote) }]
      : []),
    ...otherMoves,
    { title: "Preview", icon: "globe", onPress: () => navigate("Preview") },
    { title: "Artifacts", icon: "doc", onPress: () => navigate("Artifacts") },
    { title: "Notes", icon: "square.and.pencil", onPress: () => navigate("Notes") },
    { title: "Connectors and plugins", icon: "puzzlepiece.extension", onPress: () => router.push({ pathname: "/integrations", params: { threadId } }) },
    { title: "Thread details", icon: "slider.horizontal.3", onPress: () => navigate("More") },
    ...(thread.worktree && !thread.delegation
      ? [{ title: "Remove worktree", icon: "trash" as const, destructive: true, onPress: () => void removeWorktree() }]
      : []),
  ];
  const archivable = thread.status !== "archived" && !isChildThread(thread);
  const items: MenuItem[] = [
    { title: "Rename…", icon: "pencil", onPress: () => navigate("More") },
    {
      title: thread.pinned ? "Unpin thread" : "Pin thread",
      icon: thread.pinned ? "pin.fill" : "pin",
      onPress: () =>
        void run(
          () => rpc("threads.update", { thread_id: threadId, pinned: !thread.pinned }),
          thread.pinned ? "Thread unpinned" : "Thread pinned",
          thread.pinned ? "unpin the thread" : "pin the thread",
        ),
    },
    ...(pull ? [{ title: `Open pull request #${pull.number}`, icon: "arrow.triangle.pull" as const, onPress: () => openPull(pull) }] : []),
    ...(fork ? [fork] : []),
    { title: "More", icon: "ellipsis", children: more },
    ...(archivable
      ? [
          {
            title: "Archive thread",
            icon: "archivebox" as const,
            destructive: true,
            onPress: () => void archiveThread(threadId, thread.updated_at).catch((e) => failedToast(e, "archive the thread", { params: { thread_id: threadId } })),
          },
        ]
      : []),
  ];
  return <GlassMenuButton items={items} label="Thread options" />;
}
/**
 * The thread's floating workspace chrome just above the composer: Files,
 * Terminal and Agents on one glass capsule (phone; on iPad they open the
 * inspector and step aside while it is open) and "Latest" as its own pill while
 * the reader is away from the end, with clear space between them.
 *
 * The Agents button is the thread's one way into what it started: the plain
 * agents icon until something is delegated, then the harness logos of its
 * agents stacked like the desktop's badge, a quiet accent dot while anything
 * works (static: nothing loops) and the held-message count top-trailing. It
 * opens the Agents sheet.
 *
 * "Latest" grows in from 0.85 on a critically damped spring and fades out
 * quickly; Reduce Motion cross-fades.
 */
export function WorkspacePill({
  threadId,
  activeTasks = 0,
  childThreads = [],
  waiting = 0,
  onJumpToLatest,
}: {
  threadId: string;
  activeTasks?: number;
  /** Threads this one started (delegated agents and subagents). */
  childThreads?: readonly Thread[];
  /** Messages other threads are holding for the user. */
  waiting?: number;
  onJumpToLatest?: () => void;
}) {
  const { regular, inspectorOpen, openInspector } = useLayout();
  const { colors } = useTheme();
  const capsule = useCapsuleColor();
  const reduced = useReducedMotion();
  const pill = { paddingHorizontal: 14, gap: 7 } as const;
  const agents = useMemo(
    () =>
      agentsPill({
        children: childThreads.map((child) => ({ kind: child.provider.kind, running: childIsRunning(child) })),
        activeTasks,
        waiting,
        hasMark,
      }),
    [childThreads, activeTasks, waiting],
  );
  // Phone: the pills open the workspace screens. iPad: the same panes live in
  // the inspector column, so the pills open it on that pane, and step aside
  // while it is open (its own tabs are then on screen).
  const showPills = !regular || !inspectorOpen;
  const openPane = (tab: "Files" | "Terminal") =>
    regular
      ? openInspector(tab === "Files" ? "files" : "terminal")
      : router.push({ pathname: "/workspace", params: { threadId, tab } });
  const openAgentsPane = () => (regular ? openInspector("tasks") : openAgents(threadId, "agents"));
  const height = CAPSULE;
  const slop = { top: (44 - height) / 2, bottom: (44 - height) / 2 };
  const target = { minWidth: 44, height, alignItems: "center", justifyContent: "center" } as const;
  return (
    // A plain row, not a GlassGroup: the workspace capsule and "Latest" are
    // separate surfaces that must never merge at rest.
    <View
      pointerEvents="box-none"
      style={{
        width: "100%",
        maxWidth: 760,
        alignSelf: "center",
        alignItems: "center",
        flexDirection: "row",
        paddingHorizontal: 16,
        paddingBottom: 6,
        gap: 12,
      }}
    >
      {showPills && (
        // The kit's GlassButtonGroup at the same size; its items take only icons, and
        // the Agents button draws logos (see the lane report: a `content` slot for it).
        <GlassSurface lift="small" style={{ height, borderRadius: height / 2, flexDirection: "row", alignItems: "center", paddingHorizontal: 2 }}>
          <Tap label="Open files" onPress={() => openPane("Files")} hitSlop={slop} style={target}>
            <Icon name="folder" size={17} color={colors.ink} />
          </Tap>
          <Tap label="Open terminal" onPress={() => openPane("Terminal")} hitSlop={slop} style={target}>
            <Icon name="terminal" size={17} color={colors.ink} />
          </Tap>
          <Tap
            label={agents.label}
            onPress={openAgentsPane}
            hitSlop={slop}
            style={[target, { paddingHorizontal: agents.marks.length > 1 || agents.more ? 10 : 0, flexDirection: "row", gap: 4 }]}
          >
            <View>
              {agents.marks.length ? <HarnessStack marks={agents.marks} /> : <Icon name="person.2" size={17} color={colors.ink} />}
              {agents.running && (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    end: -3,
                    bottom: -2,
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: colors.accent,
                    borderWidth: 1.5,
                    borderColor: capsule,
                  }}
                />
              )}
            </View>
            {agents.more > 0 && (
              <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                {`+${agents.more}`}
              </T>
            )}
            <WaitingBadge count={waiting} />
          </Tap>
        </GlassSurface>
      )}
      <View style={{ flex: 1 }} />
      {onJumpToLatest && (
        <Animated.View
          entering={reduced ? glassEntering({ reduced }) : pillIn}
          exiting={reduced ? glassExiting({ reduced }) : pillOut}
        >
          <GlassPill height={CAPSULE} label="Jump to latest message" onPress={onJumpToLatest} style={pill}>
            <Icon name="arrow.down" size={14} />
            <T variant="caption" numberOfLines={1}>
              Latest
            </T>
          </GlassPill>
        </Animated.View>
      )}
    </View>
  );
}

/** The capsule's visual height; every target stays 44. */
const CAPSULE = 40;

const MARK_KINDS = new Set(Object.keys(providerMarks).filter((key) => key !== "opencodeDark"));
const hasMark = (kind: string) => MARK_KINDS.has(kind);

/**
 * The colour the capsule reads as, for rings that cut one plate out of the next:
 * Android's opaque surface; on iOS glass the page behind it is the nearest colour.
 */
function useCapsuleColor() {
  const { colors } = useTheme();
  return useGlass().mode === "solid" ? colors.surface : colors.background;
}

/**
 * Harness logos overlapped horizontally: 20 pt plates 40 % over each other, each
 * ringed in the capsule's colour so the front plate cuts a clean edge into the one
 * behind. The first harness is in front. A harness without a logo is the plain
 * agents glyph.
 */
function HarnessStack({ marks }: { marks: readonly (string | null)[] }) {
  const { colors } = useTheme();
  const ring = useCapsuleColor();
  const outer = PILL_MARK.plate + PILL_MARK.ring * 2;
  return (
    <View style={{ width: stackWidth(marks.length), height: PILL_MARK.plate }}>
      {marks.map((kind, i) => (
        <View
          key={kind ?? "generic"}
          style={{
            position: "absolute",
            left: i * PILL_MARK.step - PILL_MARK.ring,
            top: -PILL_MARK.ring,
            zIndex: marks.length - i,
            width: outer,
            height: outer,
            borderRadius: outer / 2,
            borderWidth: PILL_MARK.ring,
            borderColor: ring,
            backgroundColor: colors.raised,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {kind ? (
            <ProviderMark kind={kind as ProviderKind} size={PILL_MARK.logo} />
          ) : (
            <Icon name="person.2" size={PILL_MARK.logo} color={colors.secondary} />
          )}
        </View>
      ))}
    </View>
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
