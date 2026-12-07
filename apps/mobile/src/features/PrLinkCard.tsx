// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), as a rich link: the state tile
// (glyph on the state's tint, with the merge morph), the title, and one line of facts (the state word, `repo #123`,
// the checks and review while it is open, the diff size). Before the pull request is read, or when no computer can
// read it, the card says "Pull request #123" under the same tile, in neutral grey. A tap opens the pull request sheet
// (`app/pr-sheet.tsx`, which has the branches and GitHub); a long-press offers Copy link and Open on GitHub. The pull
// request comes from `prLinkStore`, shared with the sheet. On iOS the card is glass; on Android a soft opaque block.
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Platform, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import {
  checksBrief,
  PR_STATE_WORDS,
  resolvePrStateKind,
  type PrStateKind,
} from "../../../../packages/kybern-client/src/pullRequests";
import { DURATION, EASE_OUT, SELECT } from "../components/liquid/motion";
import type { PrChecksSummary, PullRequestLink } from "../state/protocol";
import { ContextMenu, type MenuItem } from "../ui/ActionMenu";
import { GlassSurface } from "../ui/glass";
import { Icon, T, Tap } from "../ui/primitives";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";
import { usePrLink } from "./prLinkStore";
import { prSpokenSummary, reviewWord } from "./prSheetModel";
import { prStateColor } from "./PullRequests";

export function openPrSheet(link: PullRequestLink, threadId: string) {
  router.push({
    pathname: "/pr-sheet",
    params: { owner: link.owner, repo: link.repo, number: String(link.number), url: link.url, threadId },
  });
}

export function copyPrLink(url: string) {
  void Clipboard.setStringAsync(url).then(
    () => showToast("Link copied"),
    () => {},
  );
}

export function prLinkMenu(url: string): MenuItem[] {
  return [
    { title: "Copy link", icon: "link", onPress: () => copyPrLink(url) },
    { title: "Open on GitHub", icon: "arrow.up.right", onPress: () => void Linking.openURL(url) },
  ];
}

/**
 * When the state changes while it is shown (a merge), the new state grows in from 0.86 on a critically damped spring
 * as it cross-fades with the old one: the one flourish. Reduce Motion: the cross-fade alone. `ghost` is the state
 * fading out; draw it over the new one with `leave`.
 */
function useStateMorph(kind: PrStateKind | null) {
  const reduced = useReducedMotion();
  const previous = useRef(kind);
  const [ghost, setGhost] = useState<PrStateKind | null>(null);
  const scale = useSharedValue(1);
  const fade = useSharedValue(0);
  useEffect(() => {
    const was = previous.current;
    previous.current = kind;
    if (!was || !kind || was === kind) return;
    setGhost(was);
    fade.set(1);
    fade.set(withTiming(0, { duration: DURATION.state, easing: EASE_OUT }));
    if (!reduced) {
      scale.set(0.86);
      scale.set(withSpring(1, SELECT));
    }
  }, [kind, reduced, fade, scale]);
  const grow = useAnimatedStyle(() => ({ opacity: 1 - fade.get(), transform: [{ scale: scale.get() }] }));
  const leave = useAnimatedStyle(() => ({ opacity: fade.get() }));
  return { ghost, grow, leave };
}

const stateIcon = (state: PrStateKind | null) => (state === "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull");

/** The state's glyph on its own tint, like the desktop card's tile, with the merge morph. */
export function StateTile({ kind, size = 32 }: { kind: PrStateKind | null; size?: number }) {
  const { colors } = useTheme();
  const { ghost, grow, leave } = useStateMorph(kind);
  const box = {
    width: size,
    height: size,
    borderRadius: size >= 40 ? radius.sm : radius.xs + 2,
    borderCurve: "continuous" as const,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    overflow: "hidden" as const,
  };
  const face = (state: PrStateKind | null) => {
    const color = state ? prStateColor(state, colors) : colors.muted;
    return (
      <>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: state ? 0.14 : 0.08 }]} />
        <Icon name={stateIcon(state)} size={Math.round(size * 0.53)} color={color} />
      </>
    );
  };
  return (
    <View style={{ width: size, height: size }}>
      <Animated.View style={[box, grow]}>{face(kind)}</Animated.View>
      {ghost ? (
        <Animated.View pointerEvents="none" style={[box, StyleSheet.absoluteFill, leave]}>
          {face(ghost)}
        </Animated.View>
      ) : null}
    </View>
  );
}

/**
 * The state as a tinted capsule: glyph and word in the state's colour ("Open", "Draft", "Merged"), a ⌄ when it opens
 * a menu. `compact` is the card's 22 pt chip; the sheet and page use 30 pt. It carries the merge morph.
 */
export function StateChip({ kind, chevron = false, compact = false }: { kind: PrStateKind | null; chevron?: boolean; compact?: boolean }) {
  const { colors } = useTheme();
  const { ghost, grow, leave } = useStateMorph(kind);
  const height = compact ? 22 : 30;
  const face = (state: PrStateKind | null) => {
    const color = state ? prStateColor(state, colors) : colors.muted;
    return (
      <View style={{ height, borderRadius: height / 2, flexDirection: "row", alignItems: "center", gap: compact ? 4 : 5, paddingHorizontal: compact ? 8 : 11, overflow: "hidden" }}>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: state ? 0.13 : 0.08 }]} />
        <Icon name={stateIcon(state)} size={compact ? 12 : 15} color={color} />
        <T variant={compact ? "caption" : "label"} numberOfLines={1} style={{ color, fontWeight: "600" }}>
          {state ? PR_STATE_WORDS[state] : "Pull request"}
        </T>
        {chevron ? <Icon name="chevron.down" size={compact ? 10 : 12} color={color} /> : null}
      </View>
    );
  };
  return (
    <View style={{ alignSelf: "flex-start" }}>
      <Animated.View style={grow}>{face(kind)}</Animated.View>
      {ghost ? (
        <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: 0 }, leave]}>
          {face(ghost)}
        </Animated.View>
      ) : null}
    </View>
  );
}

const BUCKETS = ["failed", "pending", "passed", "skipped"] as const;

/** The checks as a short segmented bar and two or three words; nothing when none ran. */
function Checks({ summary }: { summary: PrChecksSummary | undefined }) {
  const { colors } = useTheme();
  const brief = checksBrief(summary);
  if (!summary || !brief) return null;
  const fill = { failed: colors.negative, pending: colors.warning, passed: colors.positive, skipped: colors.line };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
      <View style={{ flexDirection: "row", width: 26, height: 4, gap: 1.5 }}>
        {BUCKETS.filter((b) => summary[b] > 0).map((b) => (
          <View key={b} style={{ flex: summary[b], height: 4, borderRadius: 2, backgroundColor: fill[b] }} />
        ))}
      </View>
      <T
        variant="caption"
        style={{ color: brief.outcome === "failed" ? colors.negative : brief.outcome === "pending" ? colors.warning : colors.secondary }}
      >
        {brief.label}
      </T>
    </View>
  );
}

const REVIEW_LOOK = {
  APPROVED: { icon: "checkmark.circle", tone: "positive" },
  CHANGES_REQUESTED: { icon: "xmark.circle", tone: "negative" },
  REVIEW_REQUIRED: { icon: null, tone: "secondary" },
} as const;

export function Review({ decision }: { decision: string | undefined }) {
  const { colors } = useTheme();
  const word = reviewWord(decision);
  const look = REVIEW_LOOK[(decision ?? "").toUpperCase() as keyof typeof REVIEW_LOOK];
  if (!word || !look) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space["2xs"] + 1, flexShrink: 1 }}>
      {look.icon ? <Icon name={look.icon} size={12} color={colors[look.tone]} /> : null}
      <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {word}
      </T>
    </View>
  );
}

/** `⑂ head › base` as the sheet's Branch row writes it: the head gives way in the middle, the base stays whole. */
export function BranchPair({ head, base, variant = "caption", tone = "muted" }: { head: string; base: string; variant?: "caption" | "subhead"; tone?: "muted" | "ink" }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0, flexShrink: 1 }}>
      <T variant={variant} tone={tone} numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>
        {head}
      </T>
      <Icon name="chevron.right" size={variant === "caption" ? 9 : 11} color={colors.muted} />
      <T variant={variant} tone={tone} numberOfLines={1}>
        {base}
      </T>
    </View>
  );
}

/** iOS: a glass card; Android: the opaque surface it always had. */
function CardSurface({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  if (Platform.OS === "ios")
    return (
      <GlassSurface radius={radius.lg} lift="small">
        {children}
      </GlassSurface>
    );
  return <View style={{ borderRadius: radius.lg, borderCurve: "continuous", backgroundColor: colors.raised }}>{children}</View>;
}

export const PrLinkCard = memo(function PrLinkCard({ link, threadId }: { link: PullRequestLink; threadId: string }) {
  const { colors } = useTheme();
  const { entry } = usePrLink(link, threadId);
  const detail = entry?.detail;
  const pr = detail?.pull_request ?? null;
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null;
  const open = pr?.state === "OPEN";
  const title = pr?.title ?? `Pull request #${link.number}`;
  const spoken = prSpokenSummary(link.number, pr?.title ?? `${link.owner}/${link.repo}`, pr, detail?.merge_state_status);
  const menu = useMemo(() => prLinkMenu(link.url), [link.url]);
  const github = () => void Linking.openURL(link.url);
  const stateColor = kind ? prStateColor(kind, colors) : colors.muted;
  return (
    <ContextMenu items={menu} title={pr ? `#${link.number} ${pr.title}` : `#${link.number}`} radius={radius.lg}>
      {({ onLongPress }) => (
        <Tap
          label={spoken}
          hint="Opens the pull request"
          onPress={() => openPrSheet(link, threadId)}
          onLongPress={onLongPress}
          pressScale={0.98}
          actions={[
            { name: "github", label: "Open on GitHub", onPress: github },
            { name: "copy", label: "Copy link", onPress: () => copyPrLink(link.url) },
          ]}
        >
          <CardSurface>
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md, padding: space.md }}>
              <StateTile kind={kind} size={36} />
              <View style={{ flex: 1, minWidth: 0, gap: space["2xs"], paddingTop: 1 }}>
                <T variant="label" numberOfLines={2}>
                  {title}
                </T>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, overflow: "hidden" }}>
                  {kind ? (
                    <T variant="caption" numberOfLines={1} style={{ color: stateColor, fontWeight: "600" }}>
                      {PR_STATE_WORDS[kind]}
                    </T>
                  ) : null}
                  <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}>
                    {pr ? `${link.repo} #${link.number}` : `${link.owner}/${link.repo}`}
                  </T>
                  {open && pr ? <Checks summary={pr.checks_summary} /> : null}
                  {open && pr && !pr.is_draft ? <Review decision={pr.review_decision} /> : null}
                  {pr?.additions != null && pr.deletions != null ? (
                    <T variant="caption" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
                      <T variant="caption" style={{ color: colors.positive }}>{`+${pr.additions.toLocaleString("en-US")}`}</T>
                      {" "}
                      <T variant="caption" style={{ color: colors.negative }}>{`−${pr.deletions.toLocaleString("en-US")}`}</T>
                    </T>
                  ) : null}
                </View>
              </View>
            </View>
          </CardSurface>
        </Tap>
      )}
    </ContextMenu>
  );
});
