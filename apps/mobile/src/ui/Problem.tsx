// A failure, in plain words, in the three places one shows up (the phone's counterpart of GPUIX `kit/Problem.tsx`):
//   `ProblemState`  the page or pane that couldn't load: a tone-tinted icon, the headline, one sentence, the fix, then details.
//   `ProblemRow`    a failure inside a section (an `InsetGroup`): the same words in a row, no card of its own.
//   `ErrorBanner`   a failure above or below content, in a tinted card. Takes a `ProblemModel` or, for text that is already
//                   plain, a string. `showProblemToast()` is a command or background job that failed; never a toast for a page
//                   that failed to load.
// Each carries the technical text behind "Show details" with a copy button, never as the headline. The words and the buttons the
// phone can run come from `state/problems.ts`; these components only draw. A fix that runs on the computer is words, not a button.
import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { problemText, visibleActions, type ProblemActionId, type ProblemModel, type ProblemTone } from "../state/problems";
import { Busy } from "./Busy";
import { haptics } from "./haptics";
import { Button, Icon, IconButton, T, Tap } from "./primitives";
import { space, useTheme, type Colors } from "./theme";
import { showToast } from "./Toast";

/** What a screen holds for an error: plain text that is already safe to show, or the model with its fix and details. */
export type ErrorValue = ProblemModel | string | null | undefined;

/** A tone's glyph colour and its soft fill. */
function toneColors(colors: Colors, tone: ProblemTone) {
  switch (tone) {
    case "info": return { ink: colors.accent, soft: colors.accentSoft };
    case "warning": return { ink: colors.warning, soft: colors.warningSoft };
    case "danger": return { ink: colors.negative, soft: colors.negativeSoft };
    default: return { ink: colors.secondary, soft: colors.raised };
  }
}

export interface Fix {
  label: string;
  onPress: () => void;
  /** Under way: a small spinner beside its label. */
  busy?: boolean;
  disabled?: boolean;
}

const FIX_PAGE = {
  open_machines: "/machines",
  scan_code: "/scan-pairing",
  connect_sign_in: "/sign-in",
  connect_settings: { pathname: "/settings-detail", params: { category: "connect" } },
} as const;

export const fixPress = (id: ProblemActionId, onRetry: (() => void) | undefined, router: ReturnType<typeof useRouter>) => (id === "retry" ? onRetry! : () => router.push(FIX_PAGE[id]));

/** The buttons the model names that this screen can run: retry needs an `onRetry`, the pages are always there. */
function useFixes(problem: ProblemModel, onRetry?: () => void): Fix[] {
  const router = useRouter();
  return visibleActions(problem, !!onRetry).map((action) => ({
    label: action.label,
    onPress: fixPress(action.id, onRetry, router),
  }));
}

/** "Show details", and once open the technical text with its copy button. Closed by default; the text can be selected. */
export function Details({ text, center = false, fill, most, onToggle }: { text: string; center?: boolean; /** What the text stands on, where it isn't the page: `tokens.well` on a raised surface. */ fill?: string; /** Scrolls past this height, where the page around it doesn't. */ most?: number; /** It is about to open or close. */ onToggle?: (open: boolean) => void }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!text) return null;
  const copy = () => {
    void Clipboard.setStringAsync(text).then(() => {
      haptics.select();
      setCopied(true);
    }, () => {});
  };
  return (
    <View style={{ gap: space.sm, alignSelf: "stretch" }}>
      <Tap
        label={open ? "Hide details" : "Show details"}
        expanded={open}
        onPress={() => {
          onToggle?.(!open);
          setOpen((value) => !value);
        }}
        style={{ alignSelf: center ? "center" : "flex-start", flexDirection: "row", alignItems: "center", gap: space.xs }}
      >
        <T variant="caption" tone="secondary">
          {open ? "Hide details" : "Show details"}
        </T>
        <Icon name={open ? "chevron.up" : "chevron.down"} size={11} color={colors.secondary} />
      </Tap>
      {open && (
        <View style={{ backgroundColor: fill ?? colors.code, borderRadius: 16, minHeight: 48 }}>
          <ScrollView scrollEnabled={!!most} nestedScrollEnabled style={{ maxHeight: most, flexGrow: 0 }} contentContainerStyle={{ paddingVertical: space.md, paddingStart: 16, paddingEnd: 48 }}>
            <T variant="mono" tone="secondary" selectable>
              {text}
            </T>
          </ScrollView>
          <View style={{ position: "absolute", top: 0, end: 0 }}>
            <IconButton name={copied ? "checkmark" : "doc.on.doc"} label={copied ? "Copied" : "Copy details"} onPress={copy} size={18} color={colors.secondary} />
          </View>
        </View>
      )}
    </View>
  );
}

/** The fixes as September's plain text actions ("Try again"): the first in ink, a second in secondary. */
function Fixes({ fixes, center }: { fixes: Fix[]; size?: "medium" | "small"; center?: boolean }) {
  const { colors } = useTheme();
  if (!fixes.length) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: center ? "center" : "flex-start", columnGap: 20 }}>
      {fixes.map((fix, index) => (
        <Tap key={fix.label} label={fix.label} onPress={fix.onPress} disabled={fix.disabled} dimWhenDisabled={!fix.busy} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {fix.busy && <Busy size="small" color={colors.secondary} />}
          <T variant="label" tone={index === 0 ? "ink" : "secondary"}>
            {fix.label}
          </T>
        </Tap>
      ))}
    </View>
  );
}

/** A page or pane that couldn't load or run, drawn as September's empty state: a raised glyph tile, the title, one sentence, the fix. */
export function ProblemState({ problem, onRetry }: { problem: ProblemModel; onRetry?: () => void }) {
  const { colors } = useTheme();
  const tone = toneColors(colors, problem.tone);
  const fixes = useFixes(problem, onRetry);
  const [primary, ...rest] = fixes;
  return (
    <View accessibilityRole="alert" style={{ paddingVertical: 42, gap: 16, alignItems: "flex-start" }}>
      <View style={{ width: 52, height: 52, borderRadius: 18, backgroundColor: colors.raised, justifyContent: "center", alignItems: "center", marginBottom: 8 }}>
        <Icon name={problem.icon} size={25} color={tone.ink} />
      </View>
      <T variant="title" accessibilityRole="header">
        {problem.title}
      </T>
      <T tone="secondary" style={{ maxWidth: 340 }}>
        {problem.body}
      </T>
      {primary && (
        <View style={{ marginTop: 10, gap: 12, alignItems: "flex-start" }}>
          <Button role="prominent" onPress={primary.onPress}>
            {primary.label}
          </Button>
          <Fixes fixes={rest} />
        </View>
      )}
      <Details text={problem.detail} />
    </View>
  );
}

/** A failure inside a section: the glyph, the headline and one sentence, then the fix, in the section's own padding. */
export function ProblemRow({ problem, onRetry }: { problem: ProblemModel; onRetry?: () => void }) {
  const { colors } = useTheme();
  const tone = toneColors(colors, problem.tone);
  const fixes = useFixes(problem, onRetry);
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: 14, paddingVertical: 12 }}>
      <View style={{ paddingTop: 1 }}>
        <Icon name={problem.icon} size={20} color={tone.ink} />
      </View>
      <View style={{ flex: 1, gap: space.xs }}>
        <T variant="label">{problem.title}</T>
        <T variant="caption" tone="secondary">
          {problem.body}
        </T>
        <Fixes fixes={fixes} />
        <View style={{ alignItems: "flex-start" }}>
          <Details text={problem.detail} />
        </View>
      </View>
    </View>
  );
}

/**
 * A failure that blocks the screen's purpose. Says what to do next and offers the fix. A string is text that is already
 * plain; with `onRetry` it gets Try again. A `ProblemModel` also gets its second button and Show details, and `fixes` in place
 * of its own buttons where the screen has more to offer (a sandbox that failed).
 */
export function ErrorBanner({ error, onRetry, fixes }: { error?: ErrorValue; onRetry?: () => void; fixes?: Fix[] }) {
  if (!error) return null;
  return typeof error === "string" ? <PlainBanner text={error} onRetry={onRetry} /> : <ModelBanner problem={error} onRetry={onRetry} fixes={fixes} />;
}

/** September's banner: a 16 pt rounded warning fill, label-size text. */
const bannerStyle = (soft: string) => ({
  padding: 16,
  marginVertical: 8,
  borderRadius: 16,
  backgroundColor: soft,
  gap: 6,
});

function PlainBanner({ text, onRetry }: { text: string; onRetry?: () => void }) {
  const { colors } = useTheme();
  return (
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} accessibilityLiveRegion="polite" accessibilityRole="alert" style={bannerStyle(colors.warningSoft)}>
      <T variant="label" tone="warning">
        {text}
      </T>
      {onRetry && <Fixes fixes={[{ label: "Try again", onPress: onRetry }]} />}
    </Animated.View>
  );
}

function ModelBanner({ problem, onRetry, fixes: own }: { problem: ProblemModel; onRetry?: () => void; fixes?: Fix[] }) {
  const { colors } = useTheme();
  const tone = toneColors(colors, problem.tone);
  const known = useFixes(problem, onRetry);
  const fixes = own ?? known;
  const soft = problem.tone === "info" || problem.tone === "danger" ? tone.soft : colors.warningSoft;
  const ink = problem.tone === "info" || problem.tone === "danger" ? "ink" : "warning";
  return (
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} accessibilityLiveRegion="polite" accessibilityRole="alert" style={bannerStyle(soft)}>
      <T variant="label" tone={ink}>
        {problem.title}
      </T>
      <T variant="caption" tone="secondary">
        {problem.body}
      </T>
      <Fixes fixes={fixes} />
      <Details text={problem.detail} />
    </Animated.View>
  );
}

/**
 * A command or background job that failed: the words as a toast, with Try again when the caller can, else Copy details. Never for a
 * page that failed to load; that is a `ProblemState`.
 */
export function showProblemToast(problem: ProblemModel, retry?: () => void) {
  const action = retry
    ? { title: "Try again", icon: "arrow.clockwise" as const, onPress: retry }
    : problem.detail && problem.kind !== "offline" && problem.kind !== "machine_offline" // nothing in it to pass on
      ? { title: "Copy details", icon: "doc.on.doc" as const, onPress: () => void Clipboard.setStringAsync(problem.detail).catch(() => {}) }
      : undefined;
  haptics.error();
  showToast(problemText(problem), action, 6000);
}

/**
 * A machine that dropped is on its way back (`ReachPhase` "reconnecting"): one quiet line, no card, no button. The
 * content above and below stays as it was; the offline problem takes its place only if the machine does not return.
 */
export function ReconnectingLine({ name }: { name: string }) {
  return (
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} accessibilityLiveRegion="polite" style={{ paddingVertical: 6 }}>
      <T variant="footnote" tone="muted" numberOfLines={1}>
        Reconnecting to {name}…
      </T>
    </Animated.View>
  );
}
