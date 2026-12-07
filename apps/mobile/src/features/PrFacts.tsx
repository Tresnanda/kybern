// The pull request sheet's and page's shared body, after the owner's reference (one family on both):
//
//   PrHeading     StateChip (⌄ when it opens a menu) · "repo #123"
//                 title, 28 bold, wrapping
//                 avatar · author · 2h ago            (when the read names an author)
//                 ● label  ● label                   (when it has labels)
//   PrFacts       one soft block, no lines: Branch · Changes · Merge · Reviews · Comments · Checks
//                 Changes and Checks unfold their lists in place, the chevron turning 180° in 180 ms
//   PrDescription "Description ⌄" fold over the Markdown body
//
// Android draws the same shapes flat and opaque; nothing here is glass.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Image, Linking, View, useWindowDimensions } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { checkBucket, groupChecks, summarizeChecks, type CheckGroup, type PrStateKind } from "../../../../packages/kybern-client/src/pullRequests";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import { count } from "../state/format";
import type { PrDetailResult, PrLabel } from "../state/protocol";
import { relativeTime } from "../state/threadList";
import { MenuButton, type MenuItem } from "../ui/ActionMenu";
import { Markdown } from "../ui/Markdown";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { BranchPair, StateChip } from "./PrLinkCard";
import { usePrFiles, type PrTarget } from "./prLinkStore";
import { checksFact, commentsFact, mergeFact, reviewsFact, type FactTone } from "./prSheetModel";
import { CHECK_PHASE } from "./PullRequests";

/** The chevron of a fold: 0 → 180° in 180 ms; Reduce Motion sets it at once. */
function useFold(open: boolean) {
  const reduced = useReducedMotion();
  const turn = useSharedValue(open ? 1 : 0);
  useEffect(() => {
    turn.set(reduced ? (open ? 1 : 0) : withTiming(open ? 1 : 0, { duration: DURATION.state, easing: EASE_OUT }));
  }, [open, reduced, turn]);
  return useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.get() * 180}deg` }] }));
}

function Avatar({ uri, size = 20, ring }: { uri: string; size?: number; ring?: string }) {
  const { colors } = useTheme();
  return (
    <Image
      source={{ uri }}
      accessible={false}
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.raised, borderWidth: ring ? 1.5 : 0, borderColor: ring }}
    />
  );
}

/** "2h ago", "just now". */
function ago(at: string | undefined) {
  if (!at || Number.isNaN(Date.parse(at))) return "";
  const r = relativeTime(at);
  return r === "Now" ? "just now" : `${r} ago`;
}

export function PrHeading({
  kind,
  number,
  repo,
  detail,
  stateMenu,
}: {
  kind: PrStateKind | null;
  number: number;
  /** The repository's short name ("kybern"). */
  repo: string;
  detail: PrDetailResult | null | undefined;
  /** What the chip's ⌄ offers (Ready for review, Close); no ⌄ without items. */
  stateMenu?: readonly MenuItem[];
}) {
  const pr = detail?.pull_request;
  const chip = <StateChip kind={kind} chevron={!!stateMenu?.length} />;
  const when = ago(pr?.created_at ?? pr?.updated_at);
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm + 2 }}>
        {stateMenu?.length ? (
          <MenuButton items={stateMenu} label="Change pull request state" radius={15} hitSlop={{ top: 7, bottom: 7 }}>
            {chip}
          </MenuButton>
        ) : (
          chip
        )}
        <T variant="subhead" tone="secondary" numberOfLines={1} style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}>
          {`${repo} #${number}`}
        </T>
      </View>
      <T variant="title" accessibilityRole="header" selectable style={{ fontSize: 28, lineHeight: 34, fontWeight: "700" }}>
        {pr?.title ?? `Pull request #${number}`}
      </T>
      {pr?.author ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: -space.xs }}>
          {pr.author_avatar_url ? <Avatar uri={pr.author_avatar_url} size={22} /> : null}
          <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
            {pr.author}
          </T>
          {when ? (
            <T variant="subhead" tone="secondary" numberOfLines={1}>
              {when}
            </T>
          ) : null}
        </View>
      ) : null}
      {pr?.labels?.length ? <Labels labels={pr.labels} /> : null}
    </View>
  );
}

function Labels({ labels }: { labels: readonly PrLabel[] }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {labels.map((label) => (
        <View
          key={label.name}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 26, paddingHorizontal: 10, borderRadius: 13, backgroundColor: colors.card }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: /^[0-9a-f]{6}$/i.test(label.color) ? `#${label.color}` : colors.muted }} />
          <T variant="footnote" numberOfLines={1}>
            {label.name}
          </T>
        </View>
      ))}
    </View>
  );
}

/** One fact: icon, label, value; a tap copies or unfolds when the row does something. */
function Fact({
  icon,
  glyph,
  label,
  children,
  spoken,
  onPress,
  hint,
  open,
}: {
  icon?: IconName;
  glyph?: ReactNode;
  label: string;
  children: ReactNode;
  spoken: string;
  onPress?: () => void;
  hint?: string;
  /** A fold row: its chevron turns. */
  open?: boolean;
}) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  const chevron = useFold(!!open);
  const body = (
    <>
      <View style={{ width: 20, alignItems: "center" }}>{glyph ?? (icon ? <Icon name={icon} size={17} color={colors.secondary} /> : null)}</View>
      <T variant="subhead" tone="secondary" numberOfLines={1} style={{ width: 92 * Math.min(fontScale, 1.4) }}>
        {label}
      </T>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>{children}</View>
      {open != null ? (
        <Animated.View style={chevron}>
          <Icon name="chevron.down" size={12} color={colors.muted} />
        </Animated.View>
      ) : null}
    </>
  );
  const style = { flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: 44, paddingHorizontal: space.lg, paddingVertical: space.xs } as const;
  return onPress ? (
    <Tap label={spoken} hint={hint} expanded={open} feedback="highlight" onPress={onPress} style={style}>
      {body}
    </Tap>
  ) : (
    <View accessible accessibilityLabel={spoken} style={style}>
      {body}
    </View>
  );
}

const MERGE_ICON: Record<string, IconName | null> = {
  success: "checkmark.circle.fill",
  danger: "xmark.circle",
  warning: "exclamationmark.triangle",
  info: "clock.arrow.circlepath",
  neutral: null,
};
const FILES_SHOWN = 30;

export function PrFacts({
  detail,
  files,
  onCopyBranch,
}: {
  detail: PrDetailResult;
  /** Where the changed files are read from; without it Changes doesn't unfold. */
  files?: { target: PrTarget; number: number } | null;
  onCopyBranch?: (name: string) => void;
}) {
  const { colors } = useTheme();
  const pr = detail.pull_request;
  const [checksOpen, setChecksOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const summary = useMemo(() => pr.checks_summary ?? summarizeChecks(detail.checks), [pr.checks_summary, detail.checks]);
  const checks = checksFact(detail.checks.length ? summarizeChecks(detail.checks) : summary);
  const groups = useMemo(() => (checksOpen ? groupChecks(detail.checks) : []), [checksOpen, detail.checks]);
  const merge = mergeFact(detail);
  const reviews = reviewsFact(detail);
  const comments = commentsFact(detail.comment_count);
  const reviewers = (detail.reviews ?? []).filter((r) => r.avatar_url && !r.is_bot).slice(0, 3);
  const tone = (t: FactTone) => (t === "ink" ? "ink" : t);
  const diff = pr.additions != null && pr.deletions != null;
  const mergeIcon = MERGE_ICON[merge.severity];
  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.lg, borderCurve: "continuous", paddingVertical: space.sm, overflow: "hidden" }}>
      <Fact
        icon="arrow.triangle.branch"
        label="Branch"
        spoken={`Branch ${pr.head} into ${pr.base}`}
        onPress={onCopyBranch ? () => onCopyBranch(pr.head) : undefined}
        hint={onCopyBranch ? "Copies the branch name" : undefined}
      >
        <BranchPair head={pr.head} base={pr.base} variant="subhead" tone="ink" />
      </Fact>
      <Fact
        icon="doc.text"
        label="Changes"
        spoken={[diff ? `${pr.additions} added, ${pr.deletions} removed` : "", count(detail.changed_files, "file")].filter(Boolean).join(", ")}
        onPress={files ? () => setFilesOpen((v) => !v) : undefined}
        hint={files ? (filesOpen ? "Hides the files" : "Shows the changed files") : undefined}
        open={files ? filesOpen : undefined}
      >
        <T variant="subhead" numberOfLines={1} style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}>
          {diff ? <T variant="subhead" tone="positive">{`+${pr.additions!.toLocaleString("en-US")} `}</T> : null}
          {diff ? <T variant="subhead" tone="negative">{`−${pr.deletions!.toLocaleString("en-US")}`}</T> : null}
          <T variant="subhead" tone="secondary">{`${diff ? " · " : ""}${count(detail.changed_files, "file")}`}</T>
        </T>
      </Fact>
      {filesOpen && files ? <Files target={files.target} number={files.number} head={detail.head_sha} /> : null}
      <Fact icon="arrow.triangle.merge" label="Merge" spoken={`Merge: ${merge.text}`}>
        {mergeIcon ? <Icon name={mergeIcon} size={16} color={colors[merge.tone === "ink" ? "ink" : merge.tone]} /> : null}
        <T variant="subhead" numberOfLines={2} style={{ flexShrink: 1 }}>
          {merge.text}
        </T>
      </Fact>
      <Fact icon="person.2" label="Reviews" spoken={`Reviews: ${reviews.text}`}>
        {reviewers.length ? (
          <View style={{ flexDirection: "row" }}>
            {reviewers.map((r, i) => (
              <View key={r.login} style={{ marginStart: i ? -6 : 0 }}>
                <Avatar uri={r.avatar_url!} size={20} ring={colors.card} />
              </View>
            ))}
          </View>
        ) : null}
        <T variant="subhead" tone={reviews.tone === "secondary" ? "secondary" : tone(reviews.tone)} numberOfLines={1} style={{ flexShrink: 1 }}>
          {reviews.text}
        </T>
      </Fact>
      {comments ? (
        <Fact icon="text.bubble" label="Comments" spoken={`Comments: ${comments}`}>
          <T variant="subhead" tone={detail.comment_count ? "ink" : "secondary"} numberOfLines={1}>
            {comments}
          </T>
        </Fact>
      ) : null}
      {checks ? (
        <Fact
          glyph={<StatusGlyph phase={CHECK_PHASE[checks.bucket]} size={16} animated={checks.bucket === "pending"} />}
          label="Checks"
          spoken={`Checks: ${checks.text}`}
          onPress={detail.checks.length ? () => setChecksOpen((v) => !v) : undefined}
          hint={detail.checks.length ? (checksOpen ? "Hides the checks" : "Shows every check, failing ones first") : undefined}
          open={detail.checks.length ? checksOpen : undefined}
        >
          <T variant="subhead" tone={tone(checks.tone)} numberOfLines={1}>
            {checks.text}
          </T>
        </Fact>
      ) : null}
      {checksOpen ? (
        <View style={{ paddingStart: space.lg + 20 + space.sm + 2, paddingEnd: space.lg }}>
          {groups.map((group) => (
            <CheckRow key={group.key} group={group} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Files({ target, number, head }: { target: PrTarget; number: number; head: string }) {
  const page = usePrFiles(target, number, head);
  return (
    <View style={{ paddingStart: space.lg + 20 + space.sm + 2, paddingEnd: space.lg, paddingBottom: space.xs }}>
      {!page ? (
        <T variant="footnote" tone="secondary" style={{ paddingVertical: space.sm }}>
          Loading files…
        </T>
      ) : (
        page.files.slice(0, FILES_SHOWN).map((file) => (
          <View
            key={file.path}
            accessible
            accessibilityLabel={`${file.path}, ${file.additions} added, ${file.deletions} removed`}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 }}
          >
            <T variant="code" numberOfLines={1} ellipsizeMode="head" style={{ flex: 1 }}>
              {file.path}
            </T>
            <T variant="caption" tone="positive" style={{ fontVariant: ["tabular-nums"] }}>{`+${file.additions}`}</T>
            <T variant="caption" tone="negative" style={{ fontVariant: ["tabular-nums"] }}>{`−${file.deletions}`}</T>
          </View>
        ))
      )}
      {page && (page.more || page.files.length > FILES_SHOWN) ? (
        <T variant="footnote" tone="secondary" style={{ paddingVertical: space.xs }}>
          More files on GitHub
        </T>
      ) : null}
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

/** "Description ⌄" over the Markdown body; open at first. Nothing when the body is empty. */
export function PrDescription({ body }: { body: string }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(true);
  const chevron = useFold(!open);
  if (!body.trim()) return null;
  return (
    <View style={{ gap: space.sm }}>
      <Tap
        label="Description"
        hint={open ? "Hides the description" : "Shows the description"}
        expanded={open}
        feedback="none"
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 44, alignSelf: "flex-start" }}
      >
        <T variant="headline" accessibilityRole="header">
          Description
        </T>
        <Animated.View style={chevron}>
          <Icon name="chevron.down" size={13} color={colors.secondary} />
        </Animated.View>
      </Tap>
      {open ? <Markdown text={body} /> : null}
    </View>
  );
}
