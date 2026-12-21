// Text: Text, Heading, Badge, Icon, Kbd, Code, Callout. Type comes from the Ink type scale at the reader's text size.
import { View } from "react-native";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { Code as CodeBlock } from "../../ui/Markdown";
import { Icon as InkIcon, T, type IconName } from "../../ui/primitives";
import { MONO, radius, useTheme, type TypeRole } from "../../ui/theme";
import { GAP, inkColor, INKS, softColor, TONES, type UiInk, type UiTone } from "./context";
import { UiChildren } from "./Node";
import { bool, num, oneOf, onlyText, str, textOf } from "./props";

/** `Text size`: the reply's prose is `md`, its secondary line `sm`. */
const SIZE: Record<"sm" | "md" | "lg", { variant: TypeRole; style?: object }> = {
  sm: { variant: "subhead" },
  md: { variant: "prose" },
  lg: { variant: "prose", style: { fontSize: 20, lineHeight: 28 } },
};
const WEIGHT = { regular: "400", medium: "500", semibold: "600", bold: "700" } as const;

export function Text({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const size = SIZE[oneOf(node.props, "size", ["sm", "md", "lg"], "md")];
  const weight = WEIGHT[oneOf(node.props, "weight", Object.keys(WEIGHT) as (keyof typeof WEIGHT)[], "regular")];
  // `neutral` (the catalog's default) is the body ink: only a real tone colours text.
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "ink");
  const ink: UiInk = bool(node.props, "muted") ? "muted" : tone === "neutral" ? "ink" : tone;
  const mono = bool(node.props, "mono");
  // Text with elements inside (a `Badge` or `Kbd` in a sentence) flows as a wrapping row.
  if (!onlyText(node.children)) {
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: GAP.xs, minWidth: 0 }}>
        <UiChildren nodes={node.children} />
      </View>
    );
  }
  return (
    <T
      variant={mono ? "mono" : size.variant}
      selectable
      style={[size.style, { fontWeight: weight, color: inkColor(colors, ink) }, mono ? { fontFamily: MONO } : null]}
    >
      {textOf(node.children).trim()}
    </T>
  );
}

/** Sized against the 17 pt prose, so a block's heading never outshouts the screen's own titles. */
const HEADING: Record<1 | 2 | 3, TypeRole> = { 1: "headline", 2: "sectionHeader", 3: "label" };

export function Heading({ node }: { node: UiElement }) {
  const level = Math.max(1, Math.min(3, Math.round(num(node.props, "level", 2)))) as 1 | 2 | 3;
  return (
    <T variant={HEADING[level]} accessibilityRole="header" selectable style={level === 3 ? { fontWeight: "600" } : undefined}>
      {textOf(node.children).trim() || str(node.props, "title", "")}
    </T>
  );
}

export function Badge({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "neutral");
  const icon = iconName(str(node.props, "icon"));
  const ink = tone === "neutral" ? colors.secondary : inkColor(colors, tone);
  return (
    <View style={{ flexDirection: "row" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 24, paddingHorizontal: 9, borderRadius: radius.full, backgroundColor: softColor(colors, tone) }}>
        {icon ? <InkIcon name={icon} size={13} color={ink} /> : null}
        <T variant="caption" style={{ fontWeight: "500", color: ink }} numberOfLines={1}>
          {textOf(node.children).trim() || str(node.props, "label", "")}
        </T>
      </View>
    </View>
  );
}

/** The catalog's icon words, each an SF Symbol with its Hugeicons pair (`ui/icons.ts`). A name with no picture draws nothing. */
const ICONS: Record<string, IconName> = {
  check: "checkmark",
  x: "xmark",
  close: "xmark",
  plus: "plus",
  minus: "minus",
  "arrow-up": "arrow.up",
  "arrow-down": "arrow.down",
  "arrow-left": "arrow.left",
  "arrow-right": "arrow.right",
  info: "info.circle",
  warning: "exclamationmark.triangle",
  alert: "exclamationmark.triangle",
  error: "exclamationmark.circle",
  clock: "clock",
  time: "clock",
  calendar: "calendar.badge.clock",
  file: "doc",
  folder: "folder",
  branch: "arrow.triangle.branch",
  commit: "smallcircle.filled.circle",
  "pull-request": "arrow.triangle.pull",
  pr: "arrow.triangle.pull",
  terminal: "terminal",
  search: "magnifyingglass",
  heart: "heart",
  sun: "sun.max",
  moon: "moon",
  cloud: "cloud",
  rain: "cloud.rain",
  snow: "snowflake",
  wind: "wind",
  pin: "pin",
  user: "person",
  link: "link",
  lock: "lock",
  bolt: "bolt",
  chart: "chart.bar",
  settings: "gearshape",
  play: "play.circle",
  pause: "pause.circle",
};

export function iconName(name: string | undefined): IconName | undefined {
  return name ? ICONS[name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()] : undefined;
}

const ICON_SIZE = { sm: 15, md: 19, lg: 23 } as const;

export function Icon({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const name = iconName(str(node.props, "name"));
  if (!name) return null;
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "muted");
  return <InkIcon name={name} size={ICON_SIZE[oneOf(node.props, "size", ["sm", "md", "lg"], "md")]} color={inkColor(colors, tone === "neutral" ? "muted" : tone)} />;
}

export function Kbd({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const text = textOf(node.children).trim() || str(node.props, "keys", "");
  const keys = text.includes("+") ? text.split("+").map((k) => k.trim()).filter(Boolean) : text.split(/\s+/).filter(Boolean);
  if (!keys.length) return null;
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {keys.map((key, i) => (
        <View key={i} style={{ minWidth: 24, paddingHorizontal: 6, borderRadius: radius.xs, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.raised, alignItems: "center" }}>
          <T variant="code" tone="secondary">
            {key}
          </T>
        </View>
      ))}
    </View>
  );
}

/** A code block with the reply's own code style and Copy (`ui/Markdown`'s `Code`). */
export function Code({ node }: { node: UiElement }) {
  const text = (str(node.props, "code") ?? textOf(node.children)).replace(/^\n+|\s+$/g, "");
  const language = str(node.props, "lang") ?? str(node.props, "language") ?? "";
  if (bool(node.props, "inline")) return <InlineCode text={text} />;
  return <CodeBlock text={text} language={language} />;
}

function InlineCode({ text }: { text: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row" }}>
      <View style={{ paddingHorizontal: 5, borderRadius: radius.xs, backgroundColor: colors.code }}>
        <T variant="code">{text}</T>
      </View>
    </View>
  );
}

const CALLOUT_ICON: Record<"info" | "success" | "warning" | "danger", IconName> = {
  info: "info.circle",
  success: "checkmark.circle",
  warning: "exclamationmark.triangle",
  danger: "exclamationmark.circle",
};

export function Callout({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const tone = oneOf(node.props, "tone", ["info", "success", "warning", "danger"] as const, "info");
  const title = str(node.props, "title");
  return (
    <View style={{ flexDirection: "row", gap: 12, alignItems: "flex-start", backgroundColor: softColor(colors, tone), borderRadius: radius.md, paddingVertical: 14, paddingHorizontal: 16 }}>
      <View style={{ paddingTop: 3 }}>
        <InkIcon name={CALLOUT_ICON[tone]} size={18} color={inkColor(colors, tone)} />
      </View>
      <View style={{ flex: 1, gap: GAP.xs, minWidth: 0 }}>
        {title ? (
          <T variant="callout" style={{ fontWeight: "600" }}>
            {title}
          </T>
        ) : null}
        <UiChildren nodes={node.children} />
      </View>
    </View>
  );
}
