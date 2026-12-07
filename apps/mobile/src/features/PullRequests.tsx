// Pull request pieces shared by the list, the detail page, its sheets and the thread's "…"
// menu, drawn the September way: flat rows on the page, label section titles with a quiet
// count, choices in one raised group, filter chips like the old task scopes.
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import type { ReactNode } from "react";
import { Linking, ScrollView, View } from "react-native";
import {
  PR_STATE_WORDS,
  checksDotLabel,
  checksOutcome,
  resolvePrStateKind,
  type CheckBucket,
  type PrStateKind,
} from "../../../../packages/kybern-client/src/pullRequests";
import type { PullRequest } from "../state/protocol";
import type { ProblemModel } from "../state/problems";
import type { StatusPhase } from "../state/status";
import { relativeTime } from "../state/threadList";
import { Alert } from "../ui/Alert";
import { Icon, styles, T, Tap, type IconName } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { showToast } from "../ui/Toast";
import { useTheme, useType, type Colors } from "../ui/theme";
import { TextInput } from "../ui/Text";

/** Open green, merged the accent (GitHub's purple has no token), closed and conflicts red, a draft quiet grey. */
export function prStateColor(kind: PrStateKind, colors: Colors) {
  return kind === "open"
    ? colors.positive
    : kind === "merged"
      ? colors.accent
      : kind === "conflicts" || kind === "closed"
        ? colors.negative
        : colors.secondary;
}

export function PrStateGlyph({ kind, size = 18 }: { kind: PrStateKind; size?: number }) {
  const { colors } = useTheme();
  return <Icon name="arrow.triangle.pull" size={size} color={prStateColor(kind, colors)} />;
}

/** A check bucket drawn with the shared status glyphs. */
export const CHECK_PHASE: Record<CheckBucket, StatusPhase> = {
  passed: "done",
  failed: "failed",
  pending: "working",
  skipped: "stopped",
};

const signedDiff = (pr: PullRequest) =>
  pr.additions != null && pr.deletions != null ? `+${pr.additions} −${pr.deletions}` : undefined;

/** "#42 · octocat · 3h": number, author and last activity. */
export function prMeta(pr: PullRequest) {
  return [`#${pr.number}`, pr.author, relativeTime(pr.updated_at)].filter(Boolean).join(" · ");
}

/** Open on GitHub or copy the link: a pull request's long-press. */
export function prMenu(pr: Pick<PullRequest, "number" | "title" | "url">) {
  Alert.alert(`#${pr.number} ${pr.title}`, undefined, [
    { text: "Open on GitHub", onPress: () => void Linking.openURL(pr.url) },
    {
      text: "Copy link",
      onPress: () => {
        void Clipboard.setStringAsync(pr.url);
        showToast("Link copied");
      },
    },
    { text: "Cancel", style: "cancel" },
  ]);
}

/**
 * One pull request: state glyph (with its checks underneath), title, then a quiet line with
 * number, author and age. The diff sits on the right. `repoName`: the member repository's
 * display name, for a pull request in a group project.
 */
export function PrRow({ pr, repoName, onPress }: { pr: PullRequest; repoName?: string; onPress: () => void }) {
  const kind = resolvePrStateKind(pr);
  const outcome = checksOutcome(pr.checks_summary);
  const meta = repoName ? `${repoName} · ${prMeta(pr)}` : prMeta(pr);
  const diff = signedDiff(pr);
  return (
    <Tap
      label={[pr.title, repoName ?? "", PR_STATE_WORDS[kind], prMeta(pr), pr.checks_summary?.total ? checksDotLabel(pr.checks_summary) : ""]
        .filter(Boolean)
        .join(", ")}
      static
      onPress={onPress}
      onLongPress={() => {
        void Haptics.selectionAsync();
        prMenu(pr);
      }}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 11 }}
    >
      <View style={{ paddingTop: 3 }}>
        <PrStateGlyph kind={kind} size={16} />
        {outcome ? (
          <View style={{ position: "absolute", end: -5, top: 14 }}>
            <StatusGlyph phase={CHECK_PHASE[outcome]} size={10} />
          </View>
        ) : null}
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <T numberOfLines={2} style={{ fontSize: 16, lineHeight: 22 }}>
          {pr.title}
        </T>
        <T variant="caption" tone="muted" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
          {meta}
        </T>
      </View>
      {diff ? (
        <T variant="caption" tone="muted" style={{ paddingTop: 2, fontVariant: ["tabular-nums"] }}>
          {diff}
        </T>
      ) : null}
    </Tap>
  );
}

/** A titled part of a page: label title, a quiet aside (a count), and an optional text action. */
export function PrSection({
  title,
  aside,
  action,
  first,
  children,
}: {
  title: string;
  aside?: string;
  action?: { title: string; label?: string; onPress: () => void };
  first?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={{ marginTop: first ? 16 : 32, gap: 4 }}>
      <View style={[styles.spread, { minHeight: 24, marginBottom: 4 }]}>
        <View style={[styles.line, { gap: 8, flexShrink: 1 }]}>
          <T variant="label" accessibilityRole="header" numberOfLines={1}>
            {title}
          </T>
          {aside ? (
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {aside}
            </T>
          ) : null}
        </View>
        {action ? (
          <Tap label={action.label ?? action.title} onPress={action.onPress} hitSlop={10} style={{ minHeight: 32 }}>
            <T variant="caption" tone="accent">
              {action.title}
            </T>
          </Tap>
        ) : null}
      </View>
      {children}
    </View>
  );
}

/** Mutually exclusive choices, in one raised group. */
export function ChoiceGroup({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View style={{ borderRadius: 15, backgroundColor: colors.raised, paddingVertical: 4 }}>{children}</View>
  );
}

export function Choice({
  label,
  detail,
  icon,
  selected,
  disabled,
  mono,
  onPress,
}: {
  label: string;
  detail?: string;
  icon?: IconName;
  selected: boolean;
  disabled?: boolean;
  mono?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={detail ? `${label}, ${detail}` : label}
      selected={selected}
      static
      disabled={disabled}
      onPress={() => {
        void Haptics.selectionAsync();
        onPress();
      }}
      style={[styles.line, { gap: 12, paddingHorizontal: 14, paddingVertical: 4, opacity: disabled ? 0.5 : 1 }]}
    >
      {icon ? <Icon name={icon} size={17} color={colors.secondary} /> : null}
      <View style={{ flex: 1 }}>
        <T variant={mono ? "code" : "label"} style={mono ? undefined : { fontWeight: "400" }} numberOfLines={1}>
          {label}
        </T>
        {detail ? (
          <T variant="caption" tone="secondary" numberOfLines={2}>
            {detail}
          </T>
        ) : null}
      </View>
      {selected && <Icon name="checkmark" size={15} color={colors.accent} />}
    </Tap>
  );
}

/** One line of chips to narrow a list (Open · Merged · Closed · All); the chosen one sits on a raised fill. */
export function FilterChips<V extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: V; label: string }[];
  value: V;
  onChange: (value: V) => void;
}) {
  const { colors } = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityLabel={label}
      style={{ marginHorizontal: -24 }}
      contentContainerStyle={{ paddingHorizontal: 24, gap: 2 }}
    >
      {options.map((item) => {
        const selected = item.value === value;
        return (
          <Tap
            key={item.value}
            label={item.label}
            selected={selected}
            static
            onPress={() => {
              void Haptics.selectionAsync();
              onChange(item.value);
            }}
            style={{ justifyContent: "center", paddingHorizontal: 12, borderRadius: 22, backgroundColor: selected ? colors.raised : undefined }}
          >
            <T variant="label" tone={selected ? "ink" : "secondary"}>
              {item.label}
            </T>
          </Tap>
        );
      })}
    </ScrollView>
  );
}

/** The September search line: a raised field with a magnifier. */
export function SearchLine({
  value,
  onChangeText,
  placeholder,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
}) {
  const { colors } = useTheme();
  const type = useType();
  return (
    <View style={{ ...styles.line, backgroundColor: colors.raised, borderRadius: 15, paddingHorizontal: 13 }}>
      <Icon name="magnifyingglass" size={18} color={colors.secondary} />
      <TextInput
        underlineColorAndroid="transparent"
        accessibilityLabel={placeholder}
        placeholder={placeholder}
        value={value}
        onChangeText={onChangeText}
        placeholderTextColor={colors.muted}
        selectionColor={colors.accent}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        clearButtonMode="while-editing"
        style={[type.body, { color: colors.ink, flex: 1, minHeight: 48 }]}
      />
    </View>
  );
}

/** The GitHub CLI is missing or signed out on the computer, or the project has no GitHub remote: a fix to make there, then check again. */
export const isSetupProblem = (problem: ProblemModel) =>
  problem.kind === "tool_missing" || problem.kind === "signed_out" || problem.subject === "github_remote";
