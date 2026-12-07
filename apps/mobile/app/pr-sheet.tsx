// A pull request from a thread's PR card, as a sheet after the owner's reference: it opens at a medium detent and
// grows to large. It draws what the card already read at once and reads again on open; the changed files are read
// only when Changes unfolds. Merge follows the desktop card's rule (the shared assessment decides), with the method
// picked from the ones the repository allows; a draft offers Ready for review.
//
//   Header        [Close]        PR #123        [… | ↗]      (native header: iOS 26 puts the items on its glass)
//   ScrollView
//     PrHeading   StateChip ⌄ · "repo #123" / title 28 bold / avatar · author · 2h ago / ● labels
//     PrFacts     Branch · Changes ⌄ · Merge · Reviews · Comments · Checks ⌄  (one soft block)
//     PrDescription  "Description ⌄" · Markdown
//   ProgressiveEdge (bottom, the sheet's colour)
//   MergeCapsule  [⑂ Merge | ⌄]   the ink capsule; ⌄ picks squash / merge / rebase
import * as Clipboard from "expo-clipboard";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Linking, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { resolvePrStateKind } from "../../../packages/kybern-client/src/pullRequests";
import { PrDescription, PrFacts, PrHeading } from "../src/features/PrFacts";
import { StateChip } from "../src/features/PrLinkCard";
import { loadPrLink, setPrDetail, usePrLink } from "../src/features/prLinkStore";
import { mergeConfirmCopy, mergeMethods, METHOD_MENU, METHOD_SHORT, sheetPrimary, type SheetPrimary } from "../src/features/prSheetModel";
import type { ProblemModel } from "../src/state/problems";
import type { MergeMethod, PrDetailResult, PullRequestLink } from "../src/state/protocol";
import { problemFor, rpc } from "../src/state/runtime";
import { useMenuSurface, type MenuItem } from "../src/ui/ActionMenu";
import { confirm } from "../src/ui/Alert";
import { Busy } from "../src/ui/Busy";
import { DonePill, GLASS_HIDDEN, GlassSurface, ProgressiveEdge, useGlass } from "../src/ui/glass";
import { goBack } from "../src/ui/glass/PageChrome";
import { haptics } from "../src/ui/haptics";
import { measureTrigger } from "../src/ui/measure";
import { ErrorBanner, Icon, T, Tap } from "../src/ui/primitives";
import { ProblemRow } from "../src/ui/Problem";
import { Toast } from "../src/ui/Toast";
import { CONTENT_MAX_WIDTH, space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

/** The merge capsule's height. */
const BAR = 56;

export default function PrSheet() {
  const params = useLocalSearchParams<{ owner: string; repo: string; number: string; url: string; threadId: string }>();
  const link = useMemo<PullRequestLink>(
    () => ({ owner: params.owner ?? "", repo: params.repo ?? "", number: Number(params.number ?? 0), url: params.url ?? "" }) as PullRequestLink,
    [params.owner, params.repo, params.number, params.url],
  );
  const threadId = params.threadId ?? "";
  const insets = useSafeAreaInsets();
  const { entry, refresh } = usePrLink(link, threadId, { fresh: true });
  const detail = entry?.detail;
  const pr = detail?.pull_request;
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null;
  const primary = sheetPrimary(detail);
  const [picked, setPicked] = useState<MergeMethod | null>(null);
  const methods = primary?.kind === "merge" ? mergeMethods(detail, primary.method) : [];
  const method: MergeMethod | null = primary?.kind === "merge" ? (picked && methods.includes(picked) ? picked : primary.method) : null;
  const [busy, setBusy] = useState(false);
  const [actionProblem, setActionProblem] = useState<ProblemModel | null>(null);
  const toast = useSheetToast();
  const android = Platform.OS === "android";
  // The sheet's own colour: Android's sheet is the `surface`, iOS's form sheet the page background.
  const tone = android ? "surface" : "background";
  const bottomGap = android ? space.lg : Math.max(insets.bottom, space.lg);
  const url = pr?.url ?? link.url;
  const open = pr?.state.toUpperCase() === "OPEN";

  const copy = (text: string, what: string) =>
    void Clipboard.setStringAsync(text).then(
      () => toast.show(`${what} copied`),
      () => {},
    );
  // The full page is a push on the stack under the sheet: close the sheet, then push.
  const openPage = () => {
    if (!entry?.target) return;
    const projectId = entry.target.projectId;
    router.back();
    router.push({ pathname: "/pull", params: { projectId, number: String(link.number) } });
  };

  type Act = "merge" | "mark_ready" | "close";
  const WHAT: Record<Act, string> = { merge: "merge the pull request", mark_ready: "mark it ready for review", close: "close the pull request" };
  const DONE: Record<Act, string> = { merge: "Pull request merged", mark_ready: "Marked ready for review", close: "Pull request closed" };
  async function run(action: Act, mergeMethod?: MergeMethod) {
    if (!detail || !entry?.target) return;
    const target = entry.target;
    setBusy(true);
    setActionProblem(null);
    try {
      await rpc("github.pr.action", {
        project_id: target.projectId,
        number: link.number,
        action,
        head_sha: detail.head_sha,
        body: "",
        inline_comments: [],
        ...(action === "merge" && mergeMethod ? { merge_method: mergeMethod } : {}),
      }, target.machineId);
      haptics.success();
      // Drawn at once (the chip morphs), then GitHub's own answer.
      setPrDetail(link, settled(detail, action));
      toast.show(DONE[action]);
      void loadPrLink(link, threadId);
    } catch (e) {
      haptics.error();
      setActionProblem(problemFor(e, { action: WHAT[action] }, { pr: true, params: { project_id: target.projectId } }));
    } finally {
      setBusy(false);
    }
  }
  const onPrimary = () => {
    if (!primary || !pr || busy) return;
    if (primary.kind !== "merge") return void run("mark_ready");
    const m = method ?? primary.method;
    confirm({ ...mergeConfirmCopy(pr, m), destructive: false, onConfirm: () => void run("merge", m) });
  };
  const closePr = () =>
    confirm({
      title: `Close pull request #${link.number}?`,
      message: "It stays on GitHub and can be reopened there.",
      confirm: "Close",
      destructive: true,
      onConfirm: () => void run("close"),
    });

  // The chip's ⌄: what changes the state, when the account may.
  const stateMenu: MenuItem[] =
    open && entry?.target && detail
      ? [
          ...(pr?.is_draft && detail.viewer?.can_mark_ready !== false
            ? [{ title: "Ready for review", icon: "checkmark.circle" as const, onPress: () => void run("mark_ready") }]
            : []),
          ...(detail.viewer?.can_merge !== false
            ? [{ title: "Close pull request…", icon: "xmark.circle" as const, destructive: true, onPress: closePr }]
            : []),
        ]
      : [];
  const more: MenuItem[] = [
    ...(entry?.target ? [{ title: "Open in Kybern", icon: "doc.text" as const, onPress: openPage }] : []),
    { title: "Copy link", icon: "link", onPress: () => copy(url, "Link") },
    ...(pr ? [{ title: "Copy branch name", icon: "doc.on.doc" as const, onPress: () => copy(pr.head, "Branch name") }] : []),
  ];
  const showBar = !!primary && !!pr;

  return (
    <>
      <Stack.Screen
        options={{
          title: `PR #${link.number}`,
          headerTitle: `PR #${link.number}`,
          headerShadowVisible: false,
          headerLeft: () => <DonePill label="Close pull request" title="Close" onPress={goBack} />,
          headerRight: () => <HeaderButtons more={more} title={pr ? `#${link.number} ${pr.title}` : `#${link.number}`} onGitHub={() => void Linking.openURL(url)} />,
        }}
      />
      <View style={{ flex: 1 }}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: 24,
            paddingTop: android ? space.lg : space.sm,
            paddingBottom: (showBar ? BAR + space.lg : 0) + bottomGap + space.xl,
            width: "100%",
            maxWidth: CONTENT_MAX_WIDTH,
            alignSelf: "center",
            gap: space.xl,
          }}
        >
          {pr ? (
            <>
              <PrHeading kind={kind} number={link.number} repo={link.repo} detail={detail} stateMenu={stateMenu} />
              <ErrorBanner error={actionProblem} onRetry={primary ? onPrimary : undefined} />
              <PrFacts
                detail={detail!}
                files={entry?.target ? { target: entry.target, number: link.number } : null}
                onCopyBranch={(name) => copy(name, "Branch name")}
              />
              <PrDescription body={detail!.body} />
              {entry?.problem ? <ErrorBanner error={entry.problem} onRetry={refresh} /> : null}
            </>
          ) : !entry?.target && entry && !entry.loading ? (
            <Unread link={link} problem={notAProject(link)} onRetry={refresh} />
          ) : entry?.problem ? (
            <Unread link={link} problem={entry.problem} onRetry={refresh} />
          ) : (
            <Working label="Loading pull request" />
          )}
        </ScrollView>
        <ProgressiveEdge edge="bottom" height={(showBar ? BAR : 0) + bottomGap + space.xl} solid={bottomGap} tone={tone} />
        {showBar ? (
          <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: bottomGap, paddingHorizontal: 24, alignItems: "center" }}>
            <MergeCapsule
              primary={primary!}
              method={method}
              methods={methods}
              busy={busy}
              onPress={onPrimary}
              onPick={(m) => {
                haptics.select();
                setPicked(m);
              }}
            />
          </View>
        ) : null}
        {/* Above the capsule: the toast adds the safe area and 12 itself. */}
        {toast.text ? (
          <Toast key={toast.id} text={toast.text} bottom={Math.max(0, bottomGap + (showBar ? BAR + space.sm : 0) - insets.bottom - 12)} />
        ) : null}
      </View>
    </>
  );
}

/**
 * The header's trailing capsule: "…" (more actions) and ↗ (GitHub). In a Liquid Glass native header the system draws
 * the shared glass around bar items, so only the two buttons are drawn; elsewhere they sit on one glass capsule.
 */
function HeaderButtons({ more, title, onGitHub }: { more: readonly MenuItem[]; title: string; onGitHub: () => void }) {
  const { colors } = useTheme();
  const glass = useGlass();
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  const button = { width: 44, height: 44, alignItems: "center", justifyContent: "center" } as const;
  const buttons = (
    <>
      <View ref={anchor} collapsable={false} style={menu.active ? GLASS_HIDDEN : undefined}>
        <Tap
          label="More actions"
          hint="Opens a menu"
          expanded={menu.active}
          feedback="none"
          onPress={() => measureTrigger(anchor.current, (origin) => menu.show({ items: more, title, origin, sourceIcon: "ellipsis" }))}
          style={button}
        >
          <Icon name="ellipsis" size={20} color={colors.ink} />
        </Tap>
      </View>
      <Tap label="Open on GitHub" feedback="none" onPress={onGitHub} style={button}>
        <Icon name="arrow.up.right" size={19} color={colors.ink} />
      </Tap>
    </>
  );
  return (
    <>
      {glass.mode === "liquid" ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>{buttons}</View>
      ) : (
        <GlassSurface lift="small" style={{ height: 44, borderRadius: 22, flexDirection: "row", alignItems: "center", paddingHorizontal: 2 }}>
          {buttons}
        </GlassSurface>
      )}
      {menu.element}
    </>
  );
}

/**
 * The floating ink capsule: "⑂ Merge" and, when the repository allows more than one method, a ⌄ that picks it.
 * Pressing anywhere but the ⌄ shrinks the whole capsule; Merge asks first with the desktop dialog's words.
 */
function MergeCapsule({
  primary,
  method,
  methods,
  busy,
  onPress,
  onPick,
}: {
  primary: NonNullable<SheetPrimary>;
  method: MergeMethod | null;
  methods: readonly MergeMethod[];
  busy: boolean;
  onPress: () => void;
  onPick: (method: MergeMethod) => void;
}) {
  const { colors } = useTheme();
  const glass = useGlass();
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  const merging = primary.kind === "merge";
  const choose = merging && methods.length > 1 && !busy;
  const openMenu = () =>
    measureTrigger(anchor.current, (origin) =>
      menu.show({
        title: "Merge method",
        origin,
        sourceIcon: "chevron.down",
        items: methods.map((m) => ({ title: METHOD_MENU[m], checked: m === method, onPress: () => onPick(m) })),
      }),
    );
  const word = busy ? (merging ? "Merging…" : "Updating…") : primary.label;
  return (
    <>
      <Tap
        label={merging && method ? `Merge, ${METHOD_SHORT[method].toLowerCase()}` : primary.label}
        hint={busy ? undefined : merging ? "Asks before merging" : undefined}
        onPress={onPress}
        disabled={busy}
        dimWhenDisabled={false}
        pressScale={0.97}
        actions={choose ? [{ name: "method", label: "Choose merge method", onPress: openMenu }] : undefined}
        style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH - 48 }}
      >
        <View
          style={{
            height: BAR,
            borderRadius: BAR / 2,
            borderCurve: "continuous",
            backgroundColor: colors.prominent,
            flexDirection: "row",
            alignItems: "center",
            // The glass kit's floating shadow: the capsule reads as chrome lifted over the page.
            boxShadow: glass.tokens.shadow,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingStart: choose ? BAR : space.xl, paddingEnd: choose ? 0 : space.xl }}>
            {busy ? (
              <Busy color={colors.onProminent} />
            ) : (
              <Icon name={merging ? "arrow.triangle.merge" : "checkmark.circle"} size={18} color={colors.onProminent} />
            )}
            <T variant="headline" tone="onProminent" numberOfLines={1} style={{ flexShrink: 1 }}>
              {word}
            </T>
          </View>
          {choose ? (
            <View ref={anchor} collapsable={false} style={{ flexDirection: "row", alignItems: "center", alignSelf: "stretch" }}>
              <View style={{ width: 1, height: 24, backgroundColor: colors.onProminent, opacity: 0.18 }} />
              <Tap label="Choose merge method" feedback="none" onPress={openMenu} expanded={menu.active} style={{ width: BAR, alignSelf: "stretch", alignItems: "center", justifyContent: "center" }}>
                <Icon name="chevron.down" size={16} color={colors.onProminent} />
              </Tap>
            </View>
          ) : null}
        </View>
      </Tap>
      {menu.element}
    </>
  );
}

/** What GitHub will say after the action, so the sheet and the card redraw before the next read answers. */
function settled(detail: PrDetailResult, action: "merge" | "mark_ready" | "close"): PrDetailResult {
  const pr = detail.pull_request;
  return action === "merge"
    ? { ...detail, pull_request: { ...pr, state: "MERGED" } }
    : action === "close"
      ? { ...detail, pull_request: { ...pr, state: "CLOSED" } }
      : { ...detail, pull_request: { ...pr, is_draft: false } };
}

/** The repository isn't a project on any linked machine: there is nothing to call GitHub from. */
function notAProject(link: PullRequestLink): ProblemModel {
  return {
    kind: "not_found",
    subject: "project",
    tone: "info",
    icon: "folder.badge.plus",
    title: `Add ${link.repo} as a project`,
    body: "Add it on one of your computers to see this pull request here, or open it on GitHub.",
    actions: [{ id: "retry", label: "Check again" }],
    detail: "",
  };
}

/**
 * A pull request the sheet can't read: the heading's first row as the read sheet draws it (a neutral chip,
 * `repo #123`), then the problem as a row, sized for a sheet rather than a page.
 */
function Unread({ link, problem, onRetry }: { link: PullRequestLink; problem: ProblemModel; onRetry: () => void }) {
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm + 2 }}>
        <StateChip kind={null} />
        <T variant="subhead" tone="secondary" numberOfLines={1} style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}>
          {`${link.repo} #${link.number}`}
        </T>
      </View>
      <ProblemRow problem={problem} onRetry={onRetry} />
    </View>
  );
}

/** A sheet-owned toast: the app-wide one sits under an iOS form sheet. */
function useSheetToast() {
  const [state, setState] = useState<{ id: number; text: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    id: state?.id ?? 0,
    text: state?.text ?? "",
    show(text: string) {
      clearTimeout(timer.current);
      setState((s) => ({ id: (s?.id ?? 0) + 1, text }));
      timer.current = setTimeout(() => setState(null), 2500);
    },
  };
}
