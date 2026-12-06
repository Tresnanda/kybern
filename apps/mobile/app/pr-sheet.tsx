// A pull request from a thread's PR card, as a Liquid Glass sheet: it opens at a medium detent and grows to large.
// It draws what the card already read at once and reads again on open; the changed files are read only here. The
// floating action bar offers Merge (the desktop card's rule and words: the shared assessment decides, with its
// method), or a draft's Ready for review, and Open on GitHub · Copy link · Open in Kybern (the full pull request page).
//
//   SheetChrome (Done pill; the platform sheet keeps its grabber, drag and top edge)
//   ScrollView
//     Header        StateTile 44 · title (2 lines) · "#123 · owner/repo"
//     Branches      (head) → (base), mono capsules that copy
//     Status        one quiet block: state · mergeability / review / +a −d · files
//     Checks        segmented bar · failing and running groups · "12 passed ›" fold
//     Description   Markdown clamped to 6 lines · Show more
//     Files         first five with +/− · See all changes → /pull
//   ProgressiveEdge (bottom, the sheet's colour)
//   Action bar     [GlassPill: Merge · Squash] [GlassButtonGroup: ↗ · link · page]
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Linking, Platform, ScrollView, View, useWindowDimensions } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  checkBucket,
  checksPhrase,
  PR_STATE_WORDS,
  resolvePrStateKind,
  summarizeChecks,
  type CheckGroup,
} from "../../../packages/kybern-client/src/pullRequests";
import { DURATION, EASE_OUT } from "../src/components/liquid/motion";
import { prStateColor, CHECK_PHASE } from "../src/features/PullRequests";
import { Review, StateTile } from "../src/features/PrLinkCard";
import { loadPrLink, setPrDetail, usePrFiles, usePrLink, type PrEntry } from "../src/features/prLinkStore";
import { checkSections, mergeabilityLine, mergeConfirmCopy, METHOD_SHORT, sheetPrimary, type SheetPrimary } from "../src/features/prSheetModel";
import { count } from "../src/state/format";
import type { ProblemModel } from "../src/state/problems";
import type { PrDetailResult, PullRequestLink } from "../src/state/protocol";
import { problemFor, rpc } from "../src/state/runtime";
import { confirm } from "../src/ui/Alert";
import { GlassButtonGroup, GlassPill, ProgressiveEdge } from "../src/ui/glass";
import { SheetChrome } from "../src/ui/glass/PageChrome";
import { haptics } from "../src/ui/haptics";
import { Markdown } from "../src/ui/Markdown";
import { Busy } from "../src/ui/Busy";
import { ErrorBanner, Icon, T, Tap } from "../src/ui/primitives";
import { ProblemState } from "../src/ui/Problem";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { Toast } from "../src/ui/Toast";
import { CONTENT_MAX_WIDTH, radius, space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

const DESCRIPTION_LINES = 6;
const FILES_SHOWN = 5;
/** The bar's capsule (44) and the gap under it. */
const BAR = 44;

export default function PrSheet() {
  const params = useLocalSearchParams<{ owner: string; repo: string; number: string; url: string; threadId: string }>();
  const link = useMemo<PullRequestLink>(
    () => ({ owner: params.owner ?? "", repo: params.repo ?? "", number: Number(params.number ?? 0), url: params.url ?? "" }) as PullRequestLink,
    [params.owner, params.repo, params.number, params.url],
  );
  const threadId = params.threadId ?? "";
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { entry, refresh } = usePrLink(link, threadId, { fresh: true });
  const detail = entry?.detail;
  const pr = detail?.pull_request;
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null;
  const primary = sheetPrimary(detail);
  const [busy, setBusy] = useState(false);
  const [actionProblem, setActionProblem] = useState<ProblemModel | null>(null);
  const toast = useSheetToast();
  const android = Platform.OS === "android";
  // The sheet's own colour: Android's sheet is the `surface`, iOS's form sheet the page background.
  const tone = android ? "surface" : "background";
  const bottomGap = android ? space.md : Math.max(insets.bottom, space.md);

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

  async function run(action: NonNullable<SheetPrimary>) {
    if (!detail || !entry?.target) return;
    const target = entry.target;
    setBusy(true);
    setActionProblem(null);
    try {
      await rpc("github.pr.action", {
        project_id: target.projectId,
        number: link.number,
        action: action.kind,
        head_sha: detail.head_sha,
        body: "",
        inline_comments: [],
        ...(action.kind === "merge" ? { merge_method: action.method } : {}),
      });
      haptics.success();
      // Drawn at once (the tile morphs to merged), then GitHub's own answer.
      setPrDetail(link, settled(detail, action.kind));
      toast.show(action.kind === "merge" ? "Pull request merged" : "Marked ready for review");
      void loadPrLink(link, threadId);
    } catch (e) {
      haptics.error();
      setActionProblem(
        problemFor(e, { action: action.kind === "merge" ? "merge the pull request" : "mark it ready for review" }, { pr: true, params: { project_id: target.projectId } }),
      );
    } finally {
      setBusy(false);
    }
  }
  const onPrimary = () => {
    if (!primary || !pr) return;
    if (primary.kind !== "merge") return void run(primary);
    const words = mergeConfirmCopy(pr, primary.method);
    confirm({ ...words, destructive: false, onConfirm: () => void run(primary) });
  };

  const secondaries = [
    { name: "arrow.up.right" as const, label: "Open on GitHub", onPress: () => void Linking.openURL(pr?.url ?? link.url) },
    { name: "link" as const, label: "Copy link", onPress: () => copy(pr?.url ?? link.url, "Link") },
    ...(entry?.target ? [{ name: "doc.text" as const, label: "Open in Kybern", onPress: openPage }] : []),
  ];

  return (
    <>
      <SheetChrome title={`#${link.number}`} doneLabel="Close pull request" />
      <View style={{ flex: 1 }}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: 24,
            paddingTop: android ? space.lg : space.xs,
            paddingBottom: BAR + bottomGap + space["2xl"],
            width: "100%",
            maxWidth: CONTENT_MAX_WIDTH,
            alignSelf: "center",
            gap: space.xl,
          }}
        >
          <Header link={link} entry={entry} kind={kind} />
          {pr ? (
            <>
              <BranchLine head={pr.head} base={pr.base} onCopy={(name) => copy(name, "Branch name")} />
              <ErrorBanner error={actionProblem} onRetry={primary ? () => onPrimary() : undefined} />
              <StatusBlock detail={detail!} />
              <Checks detail={detail!} />
              <Description body={detail!.body} />
              <Files entry={entry!} number={link.number} onSeeAll={openPage} />
              {entry?.problem ? <ErrorBanner error={entry.problem} onRetry={refresh} /> : null}
            </>
          ) : !entry?.target && entry && !entry.loading ? (
            <ProblemState problem={notAProject(link)} onRetry={refresh} />
          ) : entry?.problem ? (
            <ProblemState problem={entry.problem} onRetry={refresh} />
          ) : (
            <Working label="Loading pull request" />
          )}
        </ScrollView>
        <ProgressiveEdge edge="bottom" height={BAR + bottomGap + space.xl} solid={bottomGap} tone={tone} />
        <View
          pointerEvents="box-none"
          style={{ position: "absolute", left: 0, right: 0, bottom: bottomGap, flexDirection: "row", justifyContent: "center", gap: space.md, paddingHorizontal: 24 }}
        >
          {primary && pr ? (
            <GlassPill
              label={primary.kind === "merge" ? `Merge, ${METHOD_SHORT[primary.method].toLowerCase()}` : primary.label}
              hint={busy ? undefined : primary.kind === "merge" ? "Asks before merging" : undefined}
              onPress={onPrimary}
              disabled={busy}
              style={{ paddingHorizontal: 18, gap: space.sm }}
            >
              {busy ? <Busy color={colors.ink} /> : primary.kind === "merge" ? <Icon name="arrow.triangle.merge" size={17} color={colors.positive} /> : null}
              <T variant="label" numberOfLines={1} style={{ fontWeight: "600", flexShrink: 1 }}>
                {busy ? (primary.kind === "merge" ? "Merging…" : "Updating…") : primary.label}
              </T>
              {primary.kind === "merge" && !busy ? (
                <T variant="footnote" tone="secondary" numberOfLines={1}>
                  {METHOD_SHORT[primary.method]}
                </T>
              ) : null}
            </GlassPill>
          ) : null}
          <GlassButtonGroup items={secondaries} />
        </View>
        {/* Above the bar: the toast adds the safe area and 12 itself. */}
        {toast.text ? <Toast key={toast.id} text={toast.text} bottom={Math.max(0, bottomGap + BAR + space.sm - insets.bottom - 12)} /> : null}
      </View>
    </>
  );
}

/** What GitHub will say after the action, so the sheet and the card redraw before the next read answers. */
function settled(detail: PrDetailResult, action: NonNullable<SheetPrimary>["kind"]): PrDetailResult {
  const pr = detail.pull_request;
  return action === "merge"
    ? { ...detail, pull_request: { ...pr, state: "MERGED" } }
    : { ...detail, pull_request: { ...pr, is_draft: false } };
}

/** The repository isn't a project on any linked machine: there is nothing to call GitHub from. */
function notAProject(link: PullRequestLink): ProblemModel {
  return {
    kind: "not_found",
    subject: "project",
    tone: "info",
    icon: "folder.badge.plus",
    title: `Add ${link.owner}/${link.repo} as a project to see this pull request`,
    body: "Add it on one of your computers, then check again. Open on GitHub works now.",
    actions: [{ id: "retry", label: "Check again" }],
    detail: "",
  };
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

function Header({ link, entry, kind }: { link: PullRequestLink; entry: PrEntry | undefined; kind: ReturnType<typeof resolvePrStateKind> | null }) {
  const pr = entry?.detail?.pull_request;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
      <StateTile kind={kind} size={44} />
      <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <T variant="title" accessibilityRole="header" numberOfLines={2}>
          {pr?.title ?? `Pull request #${link.number}`}
        </T>
        <T variant="footnote" tone="secondary" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
          {`#${link.number} · ${link.owner}/${link.repo}`}
        </T>
      </View>
    </View>
  );
}

/** `(head) → (base)`: two mono capsules; a tap copies the name. */
function BranchLine({ head, base, onCopy }: { head: string; base: string; onCopy: (name: string) => void }) {
  const { colors } = useTheme();
  const capsule = (name: string, which: string) => (
    <GlassPill variant="well" height={32} label={`Copy ${which} branch, ${name}`} onPress={() => onCopy(name)} style={{ paddingHorizontal: 12, flexShrink: 1 }}>
      <T variant="code" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>
        {name}
      </T>
    </GlassPill>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: -space.sm }}>
      {capsule(head, "head")}
      <Icon name="arrow.right" size={14} color={colors.muted} />
      {capsule(base, "base")}
    </View>
  );
}

/** State, mergeability, review and size in one quiet block: three lines on `card`, no inner boxes. */
function StatusBlock({ detail }: { detail: PrDetailResult }) {
  const { colors } = useTheme();
  const pr = detail.pull_request;
  const kind = resolvePrStateKind(pr, detail.merge_state_status ?? pr.merge_state_status);
  const open = pr.state.toUpperCase() === "OPEN";
  const merge = mergeabilityLine(detail);
  const line = { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 24 } as const;
  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.md, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs }}>
      <View style={line}>
        <T variant="label" style={{ color: prStateColor(kind, colors) }}>
          {PR_STATE_WORDS[kind]}
        </T>
        {merge ? (
          <T variant="subhead" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
            {`· ${merge}`}
          </T>
        ) : null}
      </View>
      {open && !pr.is_draft && pr.review_decision ? (
        <View style={line}>
          <Review decision={pr.review_decision} />
        </View>
      ) : null}
      <View style={line}>
        {pr.additions != null && pr.deletions != null ? (
          <>
            <T variant="footnote" style={{ color: colors.positive, fontVariant: ["tabular-nums"] }}>{`+${pr.additions.toLocaleString("en-US")}`}</T>
            <T variant="footnote" style={{ color: colors.negative, fontVariant: ["tabular-nums"] }}>{`−${pr.deletions.toLocaleString("en-US")}`}</T>
          </>
        ) : null}
        <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
          {count(detail.changed_files, "file")}
        </T>
      </View>
    </View>
  );
}

function SectionTitle({ title }: { title: string }) {
  return (
    <T variant="sectionHeader" tone="secondary" accessibilityRole="header">
      {title}
    </T>
  );
}

const BUCKETS = ["failed", "pending", "passed", "skipped"] as const;

function Checks({ detail }: { detail: PrDetailResult }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const sections = useMemo(() => checkSections(detail), [detail]);
  const summary = useMemo(() => summarizeChecks(detail.checks), [detail.checks]);
  const [unfolded, setUnfolded] = useState(false);
  const turn = useSharedValue(0);
  useEffect(() => {
    turn.set(reduced ? (unfolded ? 1 : 0) : withTiming(unfolded ? 1 : 0, { duration: DURATION.state, easing: EASE_OUT }));
  }, [unfolded, reduced, turn]);
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.get() * 90}deg` }] }));
  if (!detail.checks.length) return null;
  const fill = { failed: colors.negative, pending: colors.warning, passed: colors.positive, skipped: colors.line };
  return (
    <View style={{ gap: space.sm }}>
      <SectionTitle title="Checks" />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flexDirection: "row", width: 56, height: 4, gap: 1.5 }} accessible={false}>
          {BUCKETS.filter((b) => summary[b] > 0).map((b) => (
            <View key={b} style={{ flex: summary[b], height: 4, borderRadius: 2, backgroundColor: fill[b] }} />
          ))}
        </View>
        <T variant="footnote" tone="secondary">
          {checksPhrase(summary)}
        </T>
      </View>
      <View>
        {sections.open.map((group) => (
          <CheckRow key={group.key} group={group} />
        ))}
        {sections.folded.length ? (
          <>
            <Tap
              label={unfolded ? "Hide finished checks" : `Show ${sections.foldLabel} checks`}
              expanded={unfolded}
              feedback="highlight"
              onPress={() => setUnfolded((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
            >
              <T variant="subhead" tone="secondary">
                {sections.foldLabel}
              </T>
              <Animated.View style={chevron}>
                <Icon name="chevron.right" size={11} color={colors.muted} />
              </Animated.View>
            </Tap>
            {unfolded ? sections.folded.map((group) => <CheckRow key={group.key} group={group} />) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

function CheckRow({ group }: { group: CheckGroup }) {
  const { colors } = useTheme();
  const word = group.detail || (group.bucket === "passed" ? "Passed" : "");
  const body = (
    <>
      <StatusGlyph phase={CHECK_PHASE[group.bucket]} size={14} animated={group.bucket === "pending"} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="subhead" numberOfLines={1}>
          {group.label}
        </T>
        {word ? (
          <T variant="caption" tone={group.bucket === "failed" ? "negative" : "secondary"} numberOfLines={1}>
            {word}
          </T>
        ) : null}
      </View>
      {group.elapsed ? (
        <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
          {group.elapsed}
        </T>
      ) : null}
      {group.url ? <Icon name="arrow.up.right" size={12} color={colors.muted} /> : null}
    </>
  );
  const spoken = [group.label, word || checkBucket(group.checks[0]!), group.elapsed].filter(Boolean).join(", ");
  const style = { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingVertical: space.xs } as const;
  return group.url ? (
    <Tap label={`${spoken}. Open details`} feedback="highlight" onPress={() => void Linking.openURL(group.url)} style={style}>
      {body}
    </Tap>
  ) : (
    <View accessible accessibilityLabel={spoken} style={style}>
      {body}
    </View>
  );
}

/** The body clamped to about six lines of prose, with Show more when it runs longer. */
function Description({ body }: { body: string }) {
  const { scale } = useProseLine();
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(0);
  const clamp = DESCRIPTION_LINES * scale;
  const long = height > clamp + 8;
  if (!body.trim()) return null;
  return (
    <View style={{ gap: space.sm }}>
      <SectionTitle title="Description" />
      <View style={{ maxHeight: open || !long ? undefined : clamp, overflow: "hidden" }}>
        <View onLayout={(e) => setHeight(e.nativeEvent.layout.height)}>
          <Markdown text={body} />
        </View>
      </View>
      {long ? (
        <Tap label={open ? "Show less of the description" : "Show more of the description"} expanded={open} feedback="highlight" onPress={() => setOpen((v) => !v)} style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}>
          <T variant="label" tone="accent">
            {open ? "Show less" : "Show more"}
          </T>
        </Tap>
      ) : null}
    </View>
  );
}

/** Prose's line height at the reader's text size (Markdown sets prose). */
function useProseLine() {
  const { fontScale } = useWindowDimensions();
  return { scale: 26 * Math.min(fontScale, 2) };
}

function Files({ entry, number, onSeeAll }: { entry: PrEntry; number: number; onSeeAll: () => void }) {
  const { colors } = useTheme();
  const page = usePrFiles(entry.target, number, entry.detail?.head_sha);
  if (!page?.files.length) return null;
  const total = entry.detail?.changed_files ?? page.files.length;
  return (
    <View style={{ gap: space.sm }}>
      <SectionTitle title="Files" />
      <View>
        {page.files.slice(0, FILES_SHOWN).map((file) => (
          <View
            key={file.path}
            accessible
            accessibilityLabel={`${file.path}, ${file.additions} added, ${file.deletions} removed`}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}
          >
            <T variant="code" numberOfLines={1} ellipsizeMode="head" style={{ flex: 1 }}>
              {file.path}
            </T>
            <T variant="caption" style={{ color: colors.positive, fontVariant: ["tabular-nums"] }}>{`+${file.additions}`}</T>
            <T variant="caption" style={{ color: colors.negative, fontVariant: ["tabular-nums"] }}>{`−${file.deletions}`}</T>
          </View>
        ))}
      </View>
      <Tap label={`See all ${count(total, "changed file")}`} feedback="highlight" onPress={onSeeAll} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, alignSelf: "flex-start" }}>
        <T variant="label" tone="accent">
          See all changes
        </T>
        <Icon name="chevron.right" size={11} color={colors.accent} />
      </Tap>
    </View>
  );
}
