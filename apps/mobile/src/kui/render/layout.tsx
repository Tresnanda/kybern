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
import { alpha, Body, CardSetContext, Deeper, GAP, GAP_WORDS, softColor, StatContext, TONES, useKept, useLines, useTextFactor, useWidth, Width, type GapWord, type UiTone } from "./context";
import { besideFigure, CARD, cardEdge, cardHead, cardLines, CONTROL_GAP, figureCards, figuresBeside, fitColumns, isButtons, isControl, isFactsNode, isPickable, isProject, linesOf, minWidthOf, packRow, SKETCH } from "./metrics";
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

/** Figures that follow each other without a grid: side by side where they fit, else rows. */
export const Figures = ({ nodes }: { nodes: UiElement[] }) => <Cells cells={nodes} gap={GAP.md} asked={Math.min(4, nodes.length)} />;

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

/** A `Row` outside a table: a row of what it holds. */
export const LooseRow = ({ node }: { node: UiElement }) => (node.children.some((c) => c.kind === "element" && c.type === "Cell") ? <Column nodes={node.children} gap={GAP.sm} /> : <RowStack node={node} gap={GAP.sm} />);

/** Side by side while the content allows it. Cells that share the width are columns; marks and buttons keep theirs. */
function RowStack({ node, gap }: { node: UiElement; gap: number }) {
  const width = useWidth();
  const factor = useTextFactor();
  const cells = useMemo(() => drawn(node.children), [node]);
  // Project rows need a line each on a phone: they are one list there.
  if (cells.length && cells.every(isProject) && width < 320 * cells.length) return <ProjectList nodes={cells as UiElement[]} />;
  if (cells.length > 1 && cells.every(grows)) return <Cells cells={cells} gap={gap} asked={cells.length} />;
  const align: FlexAlignType = ALIGN[oneOf(node.props, "align", Object.keys(ALIGN) as (keyof typeof ALIGN)[], "center")];
  const justify = JUSTIFY[oneOf(node.props, "justify", Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], "start")];
  if (cells.some(pushes)) return <PushedRow cells={cells} gap={gap} align={align} />;
  const apart = cells.filter(isControl).length > 1 ? Math.max(gap, CONTROL_GAP) : gap;
  const lines = packRow(cells, width, apart, factor);
  if (lines)
    return (
      <View style={{ gap: Math.min(gap, GAP.md), minWidth: 0 }}>
        {lines.map((line) => (
          <View key={line[0]!.node.id} style={{ flexDirection: "row", gap: line.some((c) => c.width) ? apart : gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>
            {line.map(({ node: cell, width: own }) => (
              <View key={cell.id} style={own ? { width: own } : { flexShrink: grows(cell) ? 1 : 0, maxWidth: "100%", minWidth: 0 }}>
                {own ? <Width value={own}><UiNodeView node={cell} /></Width> : <UiNodeView node={cell} />}
              </View>
            ))}
          </View>
        ))}
      </View>
    );
  // One text takes what the line has left, so a button after it stands at its end. Several, or several lines, stay together.
  const whole = cells.filter(grows).length === 1 && cells.reduce((sum, cell) => sum + minWidthOf(cell, factor) + gap, -gap) <= width;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>
      {cells.map((cell) => (
        <View key={cell.id} style={grows(cell) ? { flexGrow: whole && justify === "flex-start" ? 1 : 0, flexShrink: 1, flexBasis: "auto", maxWidth: "100%", minWidth: 0 } : { flexShrink: 0, maxWidth: "100%" }}>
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
  const between = split ? SPLIT : cells.every(isControl) ? Math.max(gap, CONTROL_GAP) : gap;
  const room = bare ? width - SHEET.pad * 2 - 2 : width;
  // A plain card is a section wherever it stands on something; its own sheet has an edge.
  const flat = sheet || inset;
  const layout = useMemo(() => fitColumns(cells, room, between, asked, factor, flat, split ? SPLIT_LEAST : undefined), [cells, room, between, asked, factor, flat, split]);
  const stat = useMemo(() => {
    const labels = cells.flatMap((c) => (c.kind === "element" && c.type === "Stat" ? [str(c.props, "label") ?? str(c.props, "title", "")] : []));
    return { size: layout.statSize, labelLines: labels.some((l) => linesOf(l, 13, false, layout.width, factor) > 1) ? 2 : 1, rows: layout.statRows };
  }, [cells, layout, factor]);
  const set = useMemo(() => {
    const cards = cells.filter((c): c is UiElement => c.kind === "element" && c.type === "Card");
    if (!layout.head || !cards.length) return null;
    const marks = isPickable(cards);
    const head = layout.head;
    const list = layout.columns === 1 && cards.length > 1;
    const inner = layout.width - Math.max(...cards.map((c) => cardEdge(c, flat)));
    // Only what has something under it needs its words as tall as its neighbours'.
    const filled = !list && cards.some((c) => drawn(c.children).length > 0);
    const words = filled ? Math.max(...cards.map((c) => cardLines(c, head, inner, factor, marks)).map((l) => (l ? l.title * 21 + l.subtitle * 19 : 0))) * factor : 0;
    return { head, marks, list, figures: list && figuresBeside(cards, inner, factor, marks), words, rows: list ? figureCards(cards, inner, factor) : null };
  }, [cells, layout, factor, flat]);
  const rows: UiNode[][] = [];
  for (let i = 0; i < cells.length; i += layout.columns) rows.push(cells.slice(i, i + layout.columns));
  const grid = (
    <StatContext.Provider value={cells.length > 1 && (layout.columns > 1 || figures) ? stat : null}>
      <CardSetContext.Provider value={set}>
        <Width value={layout.width}>
          <View style={{ gap: split ? (figures ? (layout.statRows ? 10 : 14) : SHEET.gap) : set?.list ? GAP.sm : Math.min(gap, layout.gap), minWidth: 0 }}>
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
      </CardSetContext.Provider>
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
  // A card in a card is one group: its title and its content, on the outer card's own edge. One to press keeps its own.
  if (useInset() && !edge) return <View style={[{ minWidth: 0 }, style]}>{children}</View>;
  if (tone === "neutral" && !edge) return sheet ? <View style={[{ minWidth: 0 }, style]}><Deeper>{children}</Deeper></View> : <Sheet style={style}><Deeper>{children}</Deeper></Sheet>;
  return (
    <View style={[edge ? { borderWidth: 1, borderColor: alpha(colors.ink, dark ? 0.18 : 0.14) } : { backgroundColor: softColor(colors, tone) }, { borderRadius: radius.md, borderCurve: "continuous", padding: pad, minWidth: 0 }, style]}>
      <Width value={width - pad * 2 - (edge ? 2 : 0)}>
        <Body value="callout">
          <Deeper>{children}</Deeper>
        </Body>
      </Width>
    </View>
  );
}

/**
 * A card's icon, title and subtitle, in the form its set takes (`cardHead`). The mark has its place in every card of a
 * set that can be chosen from, so choosing one moves nothing.
 *
 *   beside  ▣ Title                 above  ▣            ✓
 *             Subtitle       ✓             Title
 *                                          Subtitle
 */
function CardHeading({ node, press, end }: { node: UiElement; press: boolean; end?: React.ReactNode }) {
  const width = useWidth();
  const factor = useTextFactor();
  const set = useContext(CardSetContext);
  const title = str(node.props, "title");
  const subtitle = str(node.props, "subtitle");
  const icon = iconName(str(node.props, "icon"));
  const marks = set ? set.marks : isPickable([node]);
  const head = set?.head ?? cardHead([node], width, factor, marks, true);
  if (!title && !subtitle && !icon) return null;
  const tile = icon ? <IconTile name={icon} hue={uiIconHue(str(node.props, "icon"))} tone={oneOf<UiTone>(node.props, "tone", TONES, "neutral")} size={CARD.tile} /> : null;
  // The tile and the mark stand level with a title and one line under it, and stay there when the words run on.
  const level = Math.max(icon ? CARD.tile : 0, Math.round((21 + (subtitle && head === "beside" ? 19 : 0)) * factor));
  const mark = marks ? (
    <View style={{ width: CARD.mark, minHeight: head === "above" ? CARD.tile : level, justifyContent: "center", flexShrink: 0 }}>
      <Mark on={press && bool(node.props, "selected")} quiet size={CARD.mark} />
    </View>
  ) : null;
  const words = (
    <>
      {title ? (
        <T variant="label" style={{ fontWeight: "600" }} accessibilityRole={press ? undefined : "header"}>
          {title}
        </T>
      ) : null}
      {subtitle ? <T variant="footnote" tone="secondary">{subtitle}</T> : null}
    </>
  );
  if (head === "above")
    return (
      <View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 10 }}>
          {tile ?? <View />}
          {mark}
        </View>
        <View style={{ minHeight: set?.words || undefined }}>{words}</View>
      </View>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: CARD.gap }}>
      {tile ? <View style={{ minHeight: level, justifyContent: "center" }}>{tile}</View> : null}
      <View style={{ flex: 1, minWidth: 0, minHeight: Math.max(level, set?.words ?? 0), justifyContent: (set?.words ?? 0) > level ? "flex-start" : "center" }}>{words}</View>
      {end}
      {mark ? <View style={{ marginStart: CARD.markGap - CARD.gap }}>{mark}</View> : null}
    </View>
  );
}

export const Card = memo(function Card({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const set = useContext(CardSetContext);
  const gap = gapOf(node, "md");
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "neutral");
  const title = str(node.props, "title");
  const subtitle = str(node.props, "subtitle");
  const icon = !!iconName(str(node.props, "icon"));
  const send = useSend(node, "onClick");
  const press = handler(node.props, "onClick") !== undefined;
  const selected = press && bool(node.props, "selected");
  // One card under another reads down its trailing edge: the figures stand in one line there.
  const beside = set?.figures ? besideFigure(node) : null;
  const content = drawn(beside ? beside.words : node.children);
  // Buttons that end cards side by side stand on one line.
  const last = content[content.length - 1];
  const foot = set && !set.list && content.length > 1 && isButtons(last!) ? last! : null;
  const end = !beside ? null : beside.figure.type === "Drawing" ? (
    <View style={{ width: SKETCH }}>
      <Width value={SKETCH}>
        <UiNodeView node={beside.figure} />
      </Width>
    </View>
  ) : (
    <StatContext.Provider value={{ size: 24, labelLines: 1, end: true }}>
      <UiNodeView node={beside.figure} />
    </StatContext.Provider>
  );
  const headed = !!(title || subtitle || icon);
  const card = (
    <Surface tone={icon ? "neutral" : tone} edge={press && (tone === "neutral" || icon)} pad={press ? CARD.pad : 16} style={{ flexGrow: 1 }}>
      <CardHeading node={node} press={press} end={end} />
      <CardSetContext.Provider value={null}>
        {set?.rows ? (
          <StatContext.Provider value={{ size: set.rows, labelLines: 1, rows: true }}>
            <UiNodeView node={content[0]!} />
          </StatContext.Provider>
        ) : content.length ? (
          <View style={{ marginTop: !headed ? 0 : beside ? GAP.xs : icon || subtitle ? 14 : GAP.sm, minWidth: 0 }}>
            <Column nodes={foot ? content.slice(0, -1) : content} gap={gap} even={gap !== GAP.md} />
          </View>
        ) : null}
        {foot ? <View style={{ flexGrow: 1, justifyContent: "flex-end", paddingTop: GAP.lg - 4 }}><UiNodeView node={foot} /></View> : null}
      </CardSetContext.Provider>
    </Surface>
  );
  if (!press) return card;
  return (
    <View style={{ flexGrow: 1, borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden" }}>
      <PressRow fill accessibilityRole="button" accessibilityLabel={[title, subtitle].filter(Boolean).join(", ") || undefined} accessibilityState={{ selected }} onPress={() => { if (!selected) tick(); void send(); }} bleed={0}>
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
