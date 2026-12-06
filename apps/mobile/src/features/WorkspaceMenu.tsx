import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Linking, Platform, View } from "react-native";
import Animated, { ReduceMotion, useReducedMotion, withSpring, withTiming } from "react-native-reanimated";
import { prButtonLabel } from "../../../../packages/kybern-client/src/groups";
import { isChildThread } from "../../../../packages/kybern-client/src/subagents";
import providerMarks from "../generated/provider-marks.json";
import { MorphingMenu, type MenuOrigin } from "../components/liquid/MorphingMenu";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import { useLayout } from "../state/layout";
import { childState } from "../../../../packages/kybern-client/src/delegations";
import { prPlan, repoPullRows } from "../state/groups";
import type { GitStatus, ProviderKind, Thread } from "../state/protocol";
import { refresh, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { MenuPanel } from "../ui/ActionMenu";
import { Alert } from "../ui/Alert";
import { failedToast } from "../ui/failedToast";
import { GLASS_HIDDEN, GlassButtonGroup, GlassCircleButton, GlassPill, glassEntering, glassExiting, useGlass } from "../ui/glass";
import { measureTrigger } from "../ui/measure";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";
import { openAgents } from "./AgentsSheet";
import { agentsPill, PILL_MARK, stackWidth, type PillPhase } from "./agentsPillModel";
import { WaitingBadge } from "./HeldMessages";
import { archiveThread, useThreadMachineItems } from "./threadActions";

/** The thread menu's width: an iOS menu's 250, never stretched across the phone. */
const MENU_WIDTH = 248;

/**
 * The thread's "…" menu, after the September 29 menu, filtered to what people
 * do to a thread and set in clear segments. Files, Terminal and Agents are on
 * the capsule above the composer; everything else is in Thread details (the
 * title pill).
 *
 *   Pin / Unpin thread                          Thread
 *   Rename…                                     → Thread details, title focused
 *   ────────────────
 *   Open pull request #12 | Create pull request Pull requests
 *   Pull requests                               → the project's list
 *   ────────────────
 *   Fork to another machine…                    Machine (two or more machines)
 *   Continue on another machine…
 *   ────────────────
 *   Archive thread                              red, Undo in the toast
 *
 * Git state comes from the thread's own machine (#245), read when the thread
 * opens and after each turn, so the menu opens complete without waiting.
 */
export function WorkspaceMenu({ thread }: { thread?: Thread | null }) {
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

  const pullItems: MenuItem[] = group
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
    : pull
      ? [{ title: `Open pull request #${pull.number}`, icon: "arrow.triangle.pull" as const, onPress: () => openPull(pull) }]
      : git?.is_git && remote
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
        : [];
  // The project's list, wherever the thread works in git (a plain folder has none).
  if (thread.project_id && (group || git?.is_git !== false))
    pullItems.push({
      title: "Pull requests",
      // Git's own mark, beside the pull request glyph that "Open pull request #N" and "Create pull request" use.
      icon: "arrow.triangle.branch",
      onPress: () => router.push({ pathname: "/pulls", params: { projectId: thread.project_id } }),
    });

  const archivable = thread.status !== "archived" && !isChildThread(thread);
  const items: MenuItem[] = [
    {
      title: "Thread",
      inline: true,
      children: [
        {
          title: thread.pinned ? "Unpin thread" : "Pin thread",
          icon: thread.pinned ? "pin.slash" : "pin",
          onPress: () =>
            void run(
              () => rpc("threads.update", { thread_id: threadId, pinned: !thread.pinned }),
              thread.pinned ? "Thread unpinned" : "Thread pinned",
              thread.pinned ? "unpin the thread" : "pin the thread",
            ),
        },
        { title: "Rename…", icon: "pencil", onPress: () => router.push({ pathname: "/thread-details", params: { threadId, rename: "1" } }) },
      ],
    },
    ...(pullItems.length ? [{ title: "Pull requests", inline: true, children: pullItems }] : []),
    ...(machineMoves.length ? [{ title: "Machine", inline: true, children: machineMoves }] : []),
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
  return <ThreadMenuButton items={items} label="Thread options" />;
}

/**
 * The header's "…" circle and the themed menu growing out of it, at the thread
 * menu's own width. The same surface as `GlassMenuButton`, which is fixed at the
 * kit's 272 pt.
 */
function ThreadMenuButton({ items, label }: { items: readonly MenuItem[]; label: string }) {
  const anchor = useRef<View>(null);
  const [origin, setOrigin] = useState<MenuOrigin | null>(null);
  const [open, setOpen] = useState(false);
  // iOS runs the chosen action once the menu has gone (it may open a sheet or an alert).
  const pending = useRef<(() => void) | undefined>(undefined);
  const close = useCallback(() => setOpen(false), []);
  const closed = useCallback(() => {
    setOrigin(null);
    const action = pending.current;
    pending.current = undefined;
    action?.();
  }, []);
  return (
    <>
      <View ref={anchor} collapsable={false} style={origin ? GLASS_HIDDEN : undefined}>
        <GlassCircleButton
          name="ellipsis"
          label={label}
          expanded={origin !== null}
          onPress={() =>
            measureTrigger(anchor.current, (rect) => {
              pending.current = undefined;
              setOrigin(rect);
              setOpen(true);
            })
          }
        />
      </View>
      {origin ? (
        <MorphingMenu
          origin={origin}
          placement="auto"
          sourceIcon="ellipsis"
          preferredWidth={MENU_WIDTH}
          dismissLabel="Close menu"
          open={open}
          onClose={close}
          onClosed={closed}
        >
          <MenuPanel
            items={items}
            onSelect={(item) => {
              close();
              if (Platform.OS === "android") item.onPress?.();
              else pending.current = item.onPress;
            }}
          />
        </MorphingMenu>
      ) : null}
    </>
  );
}
/**
 * The thread's floating workspace chrome just above the composer: Files,
 * Terminal and Agents on one glass capsule (phone; on iPad they open the
 * inspector and step aside while it is open) and "Latest" as its own pill while
 * the reader is away from the end, with clear space between them.
 *
 * The Agents button is the thread's one way into what it started: the plain
 * agents icon unless an agent is active, then the harness logos of its active
 * agents (working or needing you) stacked like the desktop's badge, a quiet
 * accent dot while anything works (static: nothing loops) and the held-message
 * count top-trailing. Finished agents leave the capsule. It opens the Agents
 * sheet.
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
        children: childThreads.map((child) => ({ kind: child.provider.kind, phase: pillPhase(child) })),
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
        <GlassButtonGroup
          height={height}
          items={[
            { name: "folder", iconSize: 17, label: "Open files", onPress: () => openPane("Files") },
            { name: "terminal", iconSize: 17, label: "Open terminal", onPress: () => openPane("Terminal") },
            {
              label: agents.label,
              onPress: openAgentsPane,
              padding: agents.marks.length > 1 || agents.more ? 10 : 0,
              content: (
                <>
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
                </>
              ),
            },
          ]}
        />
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

/** A child's place on the pill, from the shared vocabulary (`childState`). */
function pillPhase(child: Thread): PillPhase {
  const { phase } = childState(child);
  return phase === "working" ? "working" : phase === "waiting" ? "waiting" : "finished";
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
export function HarnessStack({ marks }: { marks: readonly (string | null)[] }) {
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
