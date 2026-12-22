// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab, Details. Spacing is the September scale's words (`GAP`).
import { Fragment, memo, useContext, useMemo } from "react";
import { View, type FlexAlignType, type ViewStyle } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { uiIconHue } from "../../../../../packages/kybern-client/src/ui/hues.ts";
import { uiIsPlainCard } from "../../../../../packages/kybern-client/src/ui/sheet.ts";
import { DURATION } from "../../components/liquid/motion";
import { T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { alpha, Body, CardListContext, Deeper, GAP, GAP_WORDS, softColor, StatContext, TONES, useKept, useLines, useTextFactor, useWidth, Width, type GapWord, type UiTone } from "./context";
import { fitColumns, isFactsNode, isProject, textWidth } from "./metrics";
import { Arrive, Column, UiChildren, UiNodeView } from "./Node";
import { useSend } from "./optimistic";
import { bool, handler, num, oneOf, str } from "./props";
import { ProjectList } from "./project";
import { Segments } from "./segments";
import { tick } from "./slider";
import { GroupLine, GroupSurface, Hairline, LEAD, LEAD_GAP, Mark, PressRow, RowLine, Sheet, SHEET, TARGET, Turn, Upright, useInset, useRowPad, useSheet } from "./surface";
import { iconName, IconTile } from "./text";

const ALIGN = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" } as const;
const JUSTIFY = { start: "flex-start", center: "center", end: "flex-end", between: "space-between", around: "space-around" } as const;
export const gapOf = (node: UiElement, fallback: GapWord) => GAP[oneOf(node.props, "gap", GAP_WORDS, fallback)];
const drawn = (nodes: readonly UiNode[]) => nodes.filter((child) => child.kind !== "text" || child.text.trim());

/** Controls and marks keep their own width in a row; everything else shares it. */
const FIXED = new Set(["Button", "Badge", "Icon", "Kbd", "Spacer", "Select", "NumberField"]);
const grows = (node: UiNode) => node.kind === "element" && !FIXED.has(node.type);
/** A Spacer without a size takes the room a row has left. */
const pushes = (node: UiNode) => node.kind === "element" && node.type === "Spacer" && !str(node.props, "size");

export const Stack = memo(function Stack({ node }: { node: UiElement }) {
  const gap = isFactsNode(node) && gapOf(node, "md") === GAP.md ? 6 : gapOf(node, "md");
  if (oneOf(node.props, "direction", ["column", "row"], "column") === "row") return <RowStack node={node} gap={gap} />;
  const align = oneOf(node.props, "align", Object.keys(ALIGN) as (keyof typeof ALIGN)[], "stretch");
  // `md` is what a stack has when nobody asked: headings and captions still sit closer to what they belong to.
  if (align === "stretch") return <Column nodes={node.children} gap={gap} even={gap !== GAP.md} />;
  return (
    <View style={{ gap, alignItems: ALIGN[align], minWidth: 0 }}>
      <UiChildren nodes={node.children} />
    </View>
  );
});

/** Side by side while the content allows it. Cells that share the width are columns; marks and buttons keep theirs. */
function RowStack({ node, gap }: { node: UiElement; gap: number }) {
  const width = useWidth();
  const cells = useMemo(() => drawn(node.children), [node]);
  // Project rows need a line each on a phone: they are one list there.
  if (cells.length && cells.every(isProject) && width < 320 * cells.length) return <ProjectList nodes={cells as UiElement[]} />;
  if (cells.length > 1 && cells.every(grows)) return <Cells cells={cells} gap={gap} asked={cells.length} />;
  const align: FlexAlignType = ALIGN[oneOf(node.props, "align", Object.keys(ALIGN) as (keyof typeof ALIGN)[], "center")];
  const justify = JUSTIFY[oneOf(node.props, "justify", Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], "start")];
  if (cells.some(pushes)) return <PushedRow cells={cells} gap={gap} align={align} />;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>
      {cells.map((cell) => (
        <View key={cell.id} style={grows(cell) ? { flexGrow: justify === "flex-start" ? 1 : 0, flexShrink: 1, flexBasis: "auto", maxWidth: "100%", minWidth: 0 } : { flexShrink: 0, maxWidth: "100%" }}>
          <UiNodeView node={cell} />
        </View>
      ))}
    </View>
  );
}

/** A row with a Spacer stays one line: what follows it keeps its width at the far edge, and the words before it wrap. */
function PushedRow({ cells, gap, align }: { cells: readonly UiNode[]; gap: number; align: FlexAlignType }) {
  const groups: UiNode[][] = [[]];
  for (const cell of cells) {
    if (pushes(cell)) groups.push([]);
    else groups[groups.length - 1]!.push(cell);
  }
  return (
    <View style={{ flexDirection: "row", gap, alignItems: align, minWidth: 0 }}>
      {groups.map((group, i) => (
        <View key={i} style={[{ flexDirection: "row", flexWrap: "wrap", gap, alignItems: align, minWidth: 0 }, i === groups.length - 1 ? { flexShrink: 0, maxWidth: "60%" } : { flexGrow: 1, flexShrink: 1 }]}>
          {group.map((cell) => (
            <View key={cell.id} style={{ flexShrink: grows(cell) ? 1 : 0, maxWidth: "100%", minWidth: 0 }}>
              <UiNodeView node={cell} />
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/** Width classes for `Grid min`: the narrowest a cell may get before the grid drops a column (phone sizes). */
const MIN = { xs: 72, sm: 104, md: 160, lg: 240 } as const;

export const Grid = memo(function Grid({ node }: { node: UiElement }) {
  const width = useWidth();
  const gap = gapOf(node, "md");
  const cells = useMemo(() => drawn(node.children), [node]);
  const least = MIN[oneOf(node.props, "min", Object.keys(MIN) as (keyof typeof MIN)[], "sm")];
  const asked = num(node.props, "columns");
  return <Cells cells={cells} gap={gap} asked={asked ? Math.round(asked) : Math.max(1, Math.floor((width + gap) / (least + gap)))} />;
});

/** The room between two columns that a hairline parts, and the least of it. */
const SPLIT = 25;
const SPLIT_LEAST = 17;

/** Equal columns, rows of one height. A column goes before any cell's content breaks badly (`fitColumns`). */
function Cells({ cells, gap, asked }: { cells: readonly UiNode[]; gap: number; asked: number }) {
  const width = useWidth();
  const factor = useTextFactor();
  const inset = useInset();
  const sheet = useSheet();
  // Figures side by side are one strip, and plain cards on a sheet are its sections: hairlines between them, no boxes.
  const figures = cells.length > 1 && cells.every((c) => c.kind === "element" && c.type === "Stat");
  const split = figures || (sheet && cells.length > 1 && cells.every(uiIsPlainCard));
  // A strip that is on nothing yet brings its own sheet, whose edge the figures must fit inside.
  const bare = figures && !sheet && !inset;
  const between = split ? SPLIT : gap;
  const room = bare ? width - SHEET.pad * 2 - 2 : width;
  const layout = useMemo(() => fitColumns(cells, room, between, asked, factor, 0, split ? SPLIT_LEAST : undefined), [cells, room, between, asked, factor, split]);
  const stat = useMemo(() => {
    const labels = cells.flatMap((c) => (c.kind === "element" && c.type === "Stat" ? [String(c.props.label ?? "")] : []));
    return { size: layout.statSize, labelLines: labels.some((l) => textWidth(l, 13) * factor > layout.width) ? 2 : 1 };
  }, [cells, layout, factor]);
  const fills = cells.every((c) => c.kind === "element" && c.type === "Card");
  const rows: UiNode[][] = [];
  for (let i = 0; i < cells.length; i += layout.columns) rows.push(cells.slice(i, i + layout.columns));
  const grid = (
    <StatContext.Provider value={stat}>
      <CardListContext.Provider value={fills && layout.columns === 1 && cells.length > 1}>
        <Width value={layout.width}>
          <View style={{ gap: split ? (figures ? 14 : SHEET.gap) : layout.columns > 1 && rows.length > 1 ? Math.max(gap, GAP.md) : gap, minWidth: 0 }}>
            {rows.map((row, r) => (
              <Fragment key={r}>
                {split && r > 0 ? <Hairline inset={0} /> : null}
                <View style={{ flexDirection: "row", gap: split ? (layout.gap - 1) / 2 : layout.gap, alignItems: "stretch" }}>
                  {Array.from({ length: layout.columns }, (_, c) => (
                    <Fragment key={row[c]?.id ?? `empty-${c}`}>
                      {split && c > 0 ? row[c] ? <Upright /> : <View style={{ width: 1 }} /> : null}
                      <View style={{ flex: 1, minWidth: 0 }}>{row[c] ? <UiNodeView node={row[c]!} /> : null}</View>
                    </Fragment>
                  ))}
                </View>
              </Fragment>
            ))}
          </View>
        </Width>
      </CardListContext.Provider>
    </StatContext.Provider>
  );
  return bare ? <Sheet pad={14}>{grid}</Sheet> : grid;
}

/** What a card stands on. Plain: a section of the sheet it is on, or a sheet of its own. In a tone: that tone's soft fill.
 *  `edge`: a box on the page to press, outlined. It fills its cell, so cards side by side share a height. */
export function Surface({ tone = "neutral", pad = 16, edge = false, style, children }: { tone?: UiTone; pad?: number; edge?: boolean; style?: ViewStyle; children: React.ReactNode }) {
  const { colors, dark } = useTheme();
  const width = useWidth();
  const sheet = useSheet();
  // A card in a card is one group: its title and its content, on the outer card's own edge.
  if (useInset()) return <View style={{ minWidth: 0 }}>{children}</View>;
  if (tone === "neutral" && !edge) return sheet ? <View style={[{ minWidth: 0 }, style]}><Deeper>{children}</Deeper></View> : <Sheet style={style}><Deeper>{children}</Deeper></Sheet>;
  return (
    <View style={[edge ? { borderWidth: 1, borderColor: alpha(colors.ink, dark ? 0.18 : 0.14) } : { backgroundColor: softColor(colors, tone) }, { borderRadius: radius.md, borderCurve: "continuous", padding: pad, minWidth: 0 }, style]}>
      <Width value={width - pad * 2}>
        <Body value="callout">
          <Deeper>{children}</Deeper>
        </Body>
      </Width>
    </View>
  );
}

/** A sketch beside a card's title: large enough to tell three layouts apart. */
const SKETCH = 148;
/** A card that is one figure (or one small drawing) and at most two texts, which stand side by side when it has the
 *  whole width. */
function besideFigure(node: UiElement): { figure: UiElement; words: UiNode[] } | null {
  const parts = drawn(node.children);
  const words = parts.filter((c) => c.kind === "element" && c.type === "Text");
  const [figure, ...more] = parts.filter((c) => !words.includes(c));
  if (figure?.kind !== "element" || more.length || words.length > 2) return null;
  return figure.type === "Stat" || (figure.type === "Drawing" && num(figure.props, "width", 320) <= 240) ? { figure, words } : null;
}

export const Card = memo(function Card({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const title = str(node.props, "title");
  const gap = gapOf(node, "md");
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "neutral");
  const figure = useContext(CardListContext) && title ? besideFigure(node) : null;
  const subtitle = str(node.props, "subtitle");
  const icon = iconName(str(node.props, "icon"));
  const send = useSend(node, "onClick");
  const press = handler(node.props, "onClick") !== undefined;
  const selected = press && bool(node.props, "selected");
  const more = drawn(node.children).length > 0;
  const name = title ? (
    <T variant="label" style={{ fontWeight: "600", ...(icon || subtitle ? {} : { marginBottom: figure ? GAP.xs : more ? GAP.sm : 0 }) }} accessibilityRole={press ? undefined : "header"}>
      {title}
    </T>
  ) : null;
  const heading = icon || subtitle || selected ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: GAP.md, marginBottom: more && !figure ? 14 : 0 }}>
      {icon ? <IconTile name={icon} hue={uiIconHue(str(node.props, "icon"))} tone={tone} /> : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        {name}
        {subtitle ? <T variant="footnote" tone="secondary">{subtitle}</T> : null}
      </View>
      {selected ? <Mark on size={20} /> : null}
    </View>
  ) : name;
  // One card under another reads down its trailing edge: the figures stand in one line there.
  if (figure)
    return (
      <Surface tone={tone} pad={14}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: GAP.md }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {heading}
            <Column nodes={figure.words} gap={GAP.xs} />
          </View>
          {figure.figure.type === "Drawing" ? (
            <Width value={SKETCH}>
              <UiNodeView node={figure.figure} />
            </Width>
          ) : (
            <StatContext.Provider value={{ size: 24, labelLines: 1, end: true }}>
              <UiNodeView node={figure.figure} />
            </StatContext.Provider>
          )}
        </View>
      </Surface>
    );
  const card = (
    <Surface tone={icon ? "neutral" : tone} edge={press && (tone === "neutral" || !!icon)} pad={press ? 14 : 16} style={{ flexGrow: 1 }}>
      {heading}
      <Column nodes={node.children} gap={gap} even={gap !== GAP.md} />
    </Surface>
  );
  if (!press) return card;
  return (
    <View style={{ flexGrow: 1, borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden" }}>
      <PressRow accessibilityRole="button" accessibilityLabel={[title, subtitle].filter(Boolean).join(", ") || undefined} accessibilityState={{ selected }} onPress={() => { if (!selected) tick(); void send(); }} bleed={0} style={{ flexGrow: 1 }}>
        {card}
      </PressRow>
      {selected ? <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, borderRadius: radius.md, borderCurve: "continuous", borderWidth: 1.5, borderColor: colors.accent, backgroundColor: alpha(colors.accent, dark ? 0.1 : 0.04) }} /> : null}
    </View>
  );
});

export function Divider() {
  const { hair } = useLines();
  return <View style={{ height: 1, backgroundColor: hair, alignSelf: "stretch" }} />;
}

export function Spacer({ node }: { node: UiElement }) {
  const size = str(node.props, "size");
  return size && size in GAP ? <View style={{ height: GAP[size as GapWord], width: GAP[size as GapWord] }} /> : <View style={{ flexGrow: 1 }} />;
}

/** `Tabs` with `Tab title` children: the segmented control over the chosen tab, whose content swaps at once. */
export const Tabs = memo(function Tabs({ node }: { node: UiElement }) {
  const tabs = node.children.filter((child): child is UiElement => child.kind === "element" && child.type === "Tab");
  const [picked, setPicked] = useKept(node.id, () => Math.max(0, Math.round(num(node.props, "selected", 0))));
  if (!tabs.length) return <Column nodes={node.children} />;
  const index = Math.min(picked, tabs.length - 1);
  return (
    <View style={{ gap: GAP.lg, minWidth: 0 }}>
      <Segments role="tab" label={str(node.props, "label", "Tabs")} segments={tabs.map((tab, i) => ({ key: tab.id, label: str(tab.props, "title") || `Tab ${i + 1}` }))} index={index} onChange={setPicked} />
      <Tab key={tabs[index]!.id} node={tabs[index]!} />
    </View>
  );
});

export const Tab = ({ node }: { node: UiElement }) => <Column nodes={node.children} />;

/** Disclosures one under another: one grouped list, each a whole-width target that opens in place. */
export function DetailsList({ nodes }: { nodes: UiElement[] }) {
  return (
    <GroupSurface>
      {nodes.map((node, i) => (
        <Arrive key={node.id} id={i === 0 ? "" : node.id}>
          {i > 0 ? <GroupLine /> : null}
          <Disclosure node={node} />
        </Arrive>
      ))}
    </GroupSurface>
  );
}

export const Details = ({ node }: { node: UiElement }) => <DetailsList nodes={[node]} />;

const Disclosure = memo(function Disclosure({ node }: { node: UiElement }) {
  const width = useWidth();
  const pad = useRowPad();
  const [open, setOpen] = useKept(node.id, () => bool(node.props, "open"));
  // Only a disclosure the reader opens fades its content in; one that was open when drawn is simply there.
  const first = useMemo(() => open, []);
  const summary = str(node.props, "summary") || str(node.props, "title", "Details");
  return (
    <View style={{ minWidth: 0 }}>
      <PressRow
        accessibilityRole="button"
        accessibilityLabel={summary}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
      >
        <RowLine style={{ minHeight: TARGET }}>
        <Turn open={open} />
        <T variant="callout" style={{ flex: 1, fontWeight: "500" }}>
          {summary}
        </T>
        </RowLine>
      </PressRow>
      {open ? (
        <Animated.View entering={first ? undefined : FadeIn.duration(DURATION.enter)} style={{ paddingStart: pad + LEAD + LEAD_GAP, paddingEnd: pad, paddingBottom: GAP.md + 2, minWidth: 0 }}>
          <Width value={width - LEAD - LEAD_GAP - pad * 2}>
            <Body value="callout">
              <Column nodes={node.children} gap={GAP.md} />
            </Body>
          </Width>
        </Animated.View>
      ) : null}
    </View>
  );
});
