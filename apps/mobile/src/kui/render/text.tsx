// Text: Text, Heading, Badge, Icon, Kbd, Code, Callout. Type comes from the Ink type scale at the reader's text size.
import { memo } from "react";
import { View } from "react-native";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_HUES, UI_HUE_TILE, UI_HUE_WASH, type UiHue } from "../../../../../packages/kybern-client/src/ui/hues.ts";
import { Icon as InkIcon, T, type IconName } from "../../ui/primitives";
import { MONO, radius, useTheme, type TypeRole } from "../../ui/theme";
import { alpha, Body, Deeper, figures, GAP, inkColor, INKS, softColor, TONES, useBody, useLeading, useMeasure, useWidth, Width, type UiInk, type UiTone } from "./context";
import { CodeBox } from "./code";
import { isSentence, Sentence } from "./inline";
import { isClock } from "./metrics";
import { Column, UiChildren } from "./Node";
import { bool, num, oneOf, onlyText, str, textOf } from "./props";
import { LEAD, LEAD_GAP, LineMark, ROW_PAD, useInset } from "./surface";

const WEIGHT = { regular: "400", medium: "500", semibold: "600", bold: "700" } as const;
const oneLine = (node: UiElement) => textOf(node.children).replace(/\s+/g, " ").trim();

export const Text = memo(function Text({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const body = useBody();
  const size = oneOf(node.props, "size", ["sm", "md", "lg"], "md");
  const weight = WEIGHT[oneOf(node.props, "weight", Object.keys(WEIGHT) as (keyof typeof WEIGHT)[], "regular")];
  // `neutral` (the catalog's default) is the body ink: only a real tone colours text.
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "ink");
  const ink: UiInk = bool(node.props, "muted") ? "muted" : tone === "neutral" ? "ink" : tone;
  const mono = bool(node.props, "mono");
  const variant: TypeRole = mono ? "mono" : size === "sm" ? "subhead" : body;
  const maxWidth = useMeasure(variant);
  const style = [{ maxWidth }, size === "lg" && !mono ? { fontSize: 20, lineHeight: 29 } : null, { fontWeight: weight, color: inkColor(colors, ink, dark) }, mono ? { fontFamily: MONO } : null];
  if (!onlyText(node.children)) {
    if (isSentence(node.children)) return <Sentence nodes={node.children} variant={variant} style={style} />;
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: GAP.xs, minWidth: 0 }}>
        <UiChildren nodes={node.children} />
      </View>
    );
  }
  const text = oneLine(node);
  if (!text) return null;
  return (
    <T variant={variant} selectable style={style}>
      {size === "sm" ? keepParts(text) : text}
    </T>
  );
});

/** "Rain 70% · wind 18 km/h" breaks at the dot, never inside a fact. */
const keepParts = (text: string) => (text.length <= 60 && text.includes(" · ") ? text.split(" · ").map((part) => part.replace(/ /g, "\u00a0")).join("\u00a0· ") : text);

/** Three steps by size, weight and leading together, against the 17 pt prose and under the screen's own titles. */
const HEADING = {
  1: { variant: "headline", style: { fontSize: 24, lineHeight: 30, letterSpacing: -0.4, fontWeight: "700" } },
  2: { variant: "headline", style: { fontWeight: "700" } },
  3: { variant: "sectionHeader", style: { fontWeight: "600" } },
} as const;

export const Heading = memo(function Heading({ node }: { node: UiElement }) {
  const level = Math.max(1, Math.min(3, Math.round(num(node.props, "level", 2)))) as 1 | 2 | 3;
  const text = oneLine(node) || str(node.props, "title", "");
  const leading = useLeading();
  if (!text) return null;
  // A clock is the reason the block is there: large tabular figures that hold still as they tick.
  if (isClock(text)) {
    return (
      <T variant="largeTitle" accessibilityRole="timer" maxFontSizeMultiplier={1.4} numberOfLines={1} style={[{ fontSize: 56, lineHeight: 64, letterSpacing: -1.5, fontWeight: "600", fontVariant: ["tabular-nums"] }, leading]}>
        {text}
      </T>
    );
  }
  return (
    <T variant={HEADING[level].variant} accessibilityRole="header" selectable style={[HEADING[level].style, leading]}>
      {text}
    </T>
  );
});

export const Badge = memo(function Badge({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "neutral");
  const icon = iconName(str(node.props, "icon"));
  const ink = tone === "neutral" ? colors.secondary : inkColor(colors, tone, dark);
  const text = oneLine(node) || str(node.props, "label", "");
  return (
    <View style={{ flexDirection: "row" }}>
      {/* The fill is a wash of its own ink, so the badge also shows on a card in the same tone. Where it has no room it takes a second
          line: a cut badge has lost its point. */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 26, paddingHorizontal: 10, paddingVertical: 3, borderRadius: 13, backgroundColor: tone === "neutral" ? alpha(colors.ink, dark ? 0.12 : 0.07) : alpha(ink, dark ? 0.17 : 0.11) }}>
        {icon ? <InkIcon name={icon} size={13} color={ink} /> : null}
        <T variant="caption" style={[figures(text), { fontWeight: "600", color: ink, flexShrink: 1 }]}>
          {text}
        </T>
      </View>
    </View>
  );
});

/** The catalog's icon words, each an SF Symbol with its Hugeicons pair (`ui/icons.ts`). A name with no picture draws nothing. */
const ICONS: Record<string, IconName> = {
  check: "checkmark",
  x: "xmark",
  close: "xmark",
  copy: "doc.on.doc",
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
  "map-pin": "mappin",
  location: "mappin",
  home: "house",
  users: "person.2",
  car: "car",
  plane: "airplane",
  train: "tram.fill",
  bed: "bed.double",
  food: "fork.knife",
  coffee: "cup.and.saucer",
  book: "book",
  music: "music.note",
  camera: "camera",
  globe: "globe",
  mail: "envelope",
  phone: "phone",
  key: "key",
  shield: "shield",
  database: "cylinder.split.1x2",
  server: "server.rack",
  cpu: "cpu",
  bug: "ladybug",
  rocket: "flag.checkered",
  package: "shippingbox",
  gift: "gift",
  trophy: "trophy",
  // The set has no star of its own: a medal says "the good one" as well.
  star: "trophy",
  flag: "flag",
  tag: "tag",
  money: "dollarsign.circle",
  cart: "cart",
  code: "chevron.left.forwardslash.chevron.right",
  idea: "lightbulb",
  target: "target",
  leaf: "leaf",
  fire: "flame",
  flask: "flask",
  school: "graduationcap",
  work: "briefcase",
  tool: "wrench.adjustable",
  wallet: "wallet.pass",
  fitness: "dumbbell",
  layers: "square.stack.3d.up",
  gauge: "gauge.medium",
  paint: "paintbrush",
};

export function iconName(name: string | undefined): IconName | undefined {
  return name ? ICONS[name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()] : undefined;
}

/** An icon with a home: a small rounded tile in the tone asked for, else in the icon's own hue (`hues.ts`). */
export function IconTile({ name, tone = "neutral", hue: own, size = 36 }: { name: IconName; tone?: UiTone; hue?: UiHue; size?: number }) {
  const { colors, dark } = useTheme();
  const hue = tone === "neutral" ? own : undefined;
  const mode = dark ? "dark" : "light";
  const ink = hue ? UI_HUES[mode][hue] : tone === "neutral" ? colors.ink : inkColor(colors, tone, dark);
  return (
    <View style={{ width: size, height: size, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: Math.round(size * 0.28), borderCurve: "continuous", backgroundColor: hue ? alpha(UI_HUE_TILE[hue], UI_HUE_WASH[mode]) : alpha(ink, tone === "neutral" ? (dark ? 0.1 : 0.06) : dark ? 0.2 : 0.12) }}>
      <InkIcon name={name} size={Math.round(size * 0.52)} color={ink} />
    </View>
  );
}

const ICON_SIZE = { sm: 15, md: 19, lg: 23 } as const;

export function Icon({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const name = iconName(str(node.props, "name"));
  if (!name) return null;
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "muted");
  return <InkIcon name={name} size={ICON_SIZE[oneOf(node.props, "size", ["sm", "md", "lg"], "md")]} color={inkColor(colors, tone === "neutral" ? "muted" : tone, dark)} />;
}

export function Kbd({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const text = oneLine(node) || str(node.props, "keys", "");
  // "⌘ K" and "Ctrl+K" are keys; "explain the build" is something to type.
  const keys = /\+/.test(text) ? text.split("+").map((k) => k.trim()).filter(Boolean) : /^(\S{1,3}\s)+\S{1,5}$/.test(text) ? text.split(/\s+/) : [text];
  if (!text) return null;
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {keys.map((key, i) => (
        <View key={i} style={{ minWidth: 24, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.xs, backgroundColor: alpha(colors.ink, dark ? 0.12 : 0.07), alignItems: "center" }}>
          <T variant="code">{key}</T>
        </View>
      ))}
    </View>
  );
}

export const Code = memo(function Code({ node }: { node: UiElement }) {
  const text = (str(node.props, "code") ?? textOf(node.children)).replace(/^\n+|\s+$/g, "");
  return <CodeBox text={text} language={str(node.props, "lang") ?? str(node.props, "language") ?? ""} />;
});

const CALLOUT_ICON: Record<"info" | "success" | "warning" | "danger", IconName> = {
  info: "info.circle",
  success: "checkmark.circle",
  warning: "exclamationmark.triangle",
  danger: "exclamationmark.circle",
};

/** A remark set apart: a wash and one glyph in its tone. `info` is the everyday one, so it stays neutral and the colours
 *  keep their meaning. Inside a card it drops the wash: the glyph is enough. */
export const Callout = memo(function Callout({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const width = useWidth();
  const inset = useInset();
  const tone = oneOf(node.props, "tone", ["info", "success", "warning", "danger"] as const, "info");
  const title = str(node.props, "title");
  const pad = inset ? 0 : ROW_PAD;
  return (
    <View style={[{ flexDirection: "row", gap: LEAD_GAP, alignItems: "flex-start", minWidth: 0 }, inset ? null : { backgroundColor: tone === "info" ? colors.raised : softColor(colors, tone), borderRadius: radius.md, borderCurve: "continuous", paddingVertical: 12, paddingHorizontal: pad }]}>
      <LineMark variant="callout" width={LEAD}>
        <InkIcon name={CALLOUT_ICON[tone]} size={19} color={inkColor(colors, tone, dark)} />
      </LineMark>
      <View style={{ flex: 1, minWidth: 0 }}>
        {title ? (
          <T variant="callout" style={{ fontWeight: "600" }}>
            {title}
          </T>
        ) : null}
        <Width value={width - LEAD - LEAD_GAP - pad * 2}>
          <Body value="callout">
            <Deeper>
              <Column nodes={node.children} gap={GAP.sm} />
            </Deeper>
          </Body>
        </Width>
      </View>
    </View>
  );
});
