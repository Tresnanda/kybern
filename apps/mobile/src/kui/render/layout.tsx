// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab, Details. Spacing is the September scale's words (`GAP`).
import { useState } from "react";
import { View, type FlexAlignType, type ViewStyle } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { Icon, T, Tap } from "../../ui/primitives";
import { Segmented as InkSegmented } from "../../ui/Segmented";
import { radius, useTheme } from "../../ui/theme";
import { GAP, GAP_WORDS, softColor, TONES, type GapWord, type UiTone } from "./context";
import { UiChildren, UiNodeView } from "./Node";
import { bool, num, oneOf, str } from "./props";

const ALIGN = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" } as const;
const JUSTIFY = { start: "flex-start", center: "center", end: "flex-end", between: "space-between", around: "space-around" } as const;
export const gapOf = (node: UiElement, fallback: GapWord) => GAP[oneOf(node.props, "gap", GAP_WORDS, fallback)];

export function Stack({ node }: { node: UiElement }) {
  const row = oneOf(node.props, "direction", ["column", "row"], "column") === "row";
  const align: FlexAlignType = ALIGN[oneOf(node.props, "align", Object.keys(ALIGN) as (keyof typeof ALIGN)[], row ? "start" : "stretch")];
  const justify = JUSTIFY[oneOf(node.props, "justify", Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], "start")];
  // The catalog fills `wrap` with false when it is not written, so "not asked" and "no" look alike. On a phone a row
  // that does not fit always wraps: clipping a value or a control is never the better outcome.
  const wrap = row || bool(node.props, "wrap");
  const gap = gapOf(node, "md");
  return (
    <View style={{ flexDirection: row ? "row" : "column", gap, alignItems: align, justifyContent: justify, flexWrap: wrap ? "wrap" : "nowrap", minWidth: 0 }}>
      {row ? <RowChildren nodes={node.children} /> : <UiChildren nodes={node.children} />}
    </View>
  );
}

/** Controls and marks keep their own width in a row; everything else shares it. */
const FIXED = new Set(["Button", "Badge", "Icon", "Kbd", "Switch", "Checkbox", "Spacer", "Segmented", "Select", "NumberField"]);
const grows = (node: UiNode) => node.kind === "element" && !FIXED.has(node.type);
/** The width a cell starts from before sharing the row (Yoga breaks a wrapping row on it): three `Stat`s fit a phone; a fourth wraps. */
const ROW_CELL_MIN = 96;
/** A file path or a PR title needs a line of its own on a phone: project rows in a row wrap below this. */
const PROJECT = new Set(["File", "Diff", "Commit", "Pr", "Task", "Note", "Thread", "Terminal", "Choice", "Table", "Chart", "Drawing"]);
const cellMin = (node: UiNode) => (node.kind === "element" && PROJECT.has(node.type) ? 220 : ROW_CELL_MIN);

function RowChildren({ nodes }: { nodes: readonly UiNode[] }) {
  return (
    <>
      {nodes.map((node) =>
        node.kind === "text" && !node.text.trim() ? null : (
          <View key={node.id} style={grows(node) ? { flexGrow: 1, flexShrink: 1, flexBasis: cellMin(node), minWidth: 0 } : { flexShrink: 0 }}>
            <UiNodeView node={node} />
          </View>
        ),
      )}
    </>
  );
}

/** Width classes for `Grid min`: the narrowest a cell may get before the grid drops a column (phone sizes). */
const MIN = { xs: 72, sm: 120, md: 160, lg: 240 } as const;

export function Grid({ node }: { node: UiElement }) {
  const [width, setWidth] = useState(0);
  const gap = gapOf(node, "md");
  const cells = node.children.filter((child) => child.kind !== "text" || child.text.trim());
  const minWord = oneOf(node.props, "min", Object.keys(MIN) as (keyof typeof MIN)[], "sm");
  const fit = (min: number) => (width > 0 ? Math.max(1, Math.floor((width + gap) / (min + gap))) : 2);
  const asked = num(node.props, "columns");
  // Asked-for columns still drop when cells would get narrower than the smallest class.
  const columns = Math.max(1, Math.min(cells.length || 1, asked ? Math.min(Math.round(asked), fit(MIN.xs)) : fit(MIN[minWord])));
  const rows: UiNode[][] = [];
  for (let i = 0; i < cells.length; i += columns) rows.push(cells.slice(i, i + columns));
  return (
    <View onLayout={(e) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ gap, minWidth: 0 }}>
      {rows.map((row, r) => (
        <View key={r} style={{ flexDirection: "row", gap, alignItems: "stretch" }}>
          {Array.from({ length: columns }, (_, c) =>
            row[c] ? (
              <View key={row[c]!.id} style={{ flex: 1, minWidth: 0 }}>
                <UiNodeView node={row[c]!} />
              </View>
            ) : (
              <View key={`empty-${c}`} style={{ flex: 1 }} />
            ),
          )}
        </View>
      ))}
    </View>
  );
}

/** A quiet surface: `raised` fill (or the tone's soft fill), 16 pt corners, no shadow, as the September cards. */
export function Surface({ tone = "neutral", style, children }: { tone?: UiTone; style?: ViewStyle; children: React.ReactNode }) {
  const { colors } = useTheme();
  return <View style={[{ backgroundColor: softColor(colors, tone), borderRadius: radius.md, padding: 16, minWidth: 0 }, style]}>{children}</View>;
}

export function Card({ node }: { node: UiElement }) {
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "neutral");
  const title = str(node.props, "title");
  return (
    <Surface tone={tone} style={{ gap: gapOf(node, "md") }}>
      {title ? (
        <T variant="label" style={{ fontWeight: "600" }} accessibilityRole="header">
          {title}
        </T>
      ) : null}
      <UiChildren nodes={node.children} />
    </Surface>
  );
}

export function Divider() {
  const { colors } = useTheme();
  return <View style={{ height: 1, backgroundColor: colors.line, alignSelf: "stretch" }} />;
}

export function Spacer({ node }: { node: UiElement }) {
  const size = str(node.props, "size");
  return size && size in GAP ? <View style={{ height: GAP[size as GapWord], width: GAP[size as GapWord] }} /> : <View style={{ flexGrow: 1 }} />;
}

/** `Tabs` with `Tab title` children: the app's segmented control over the chosen tab. Which tab is open is the reader's. */
export function Tabs({ node }: { node: UiElement }) {
  const tabs = node.children.filter((child): child is UiElement => child.kind === "element" && child.type === "Tab");
  const [picked, setPicked] = useState(() => Math.max(0, Math.round(num(node.props, "selected", 0))));
  if (!tabs.length) return <UiChildren nodes={node.children} />;
  const index = Math.min(picked, tabs.length - 1);
  const current = tabs[index]!;
  return (
    <View style={{ gap: GAP.md, minWidth: 0 }}>
      <InkSegmented
        compact
        label={str(node.props, "label", "Tabs")}
        value={String(index)}
        onChange={(value) => setPicked(Number(value))}
        options={tabs.map((tab, i) => ({ value: String(i), label: str(tab.props, "title", `Tab ${i + 1}`) }))}
      />
      <Tab node={current} />
    </View>
  );
}

export function Tab({ node }: { node: UiElement }) {
  return (
    <View style={{ gap: gapOf(node, "md"), minWidth: 0 }}>
      <UiChildren nodes={node.children} />
    </View>
  );
}

/** A disclosure: the summary row with its chevron, the content below once open. Opening fades the content in. */
export function Details({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(() => bool(node.props, "open"));
  const summary = str(node.props, "summary") || str(node.props, "title", "Details");
  return (
    <View style={{ minWidth: 0 }}>
      <Tap
        label={summary}
        expanded={open}
        feedback="highlight"
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start" }}
      >
        <Icon name={open ? "chevron.down" : "chevron.right"} size={13} color={colors.secondary} />
        <T variant="label">{summary}</T>
      </Tap>
      {open ? (
        <Animated.View entering={FadeIn.duration(150)} style={{ gap: GAP.md, paddingStart: 21, paddingTop: GAP.xs, minWidth: 0 }}>
          <UiChildren nodes={node.children} />
        </Animated.View>
      ) : null}
    </View>
  );
}
