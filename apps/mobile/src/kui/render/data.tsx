// Data: Stat, Table (Row/Cell), List/Item, Progress, Meter, Timeline/Event, Steps/Step.
import { memo, useContext, useMemo } from "react";
import { ScrollView, View } from "react-native";
import Animated from "react-native-reanimated";
import type { UiElement, UiJson, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { uiTableModel } from "../../../../../packages/kybern-client/src/ui/catalog.ts";
import { uiIconHue } from "../../../../../packages/kybern-client/src/ui/hues.ts";
import { UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { DURATION } from "../../components/liquid/motion";
import { Button, T } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { alpha, BLOCK_GAP, Body, CountedContext, figures, GAP, INKS, inkColor, shapeColor, softColor, StatContext, TABULAR, TONES, useBody, useKept, useLeading, useLines, useMeasure, useTextFactor, useUi, useWidth, Width, type UiInk, type UiTone } from "./context";
import { LeftOut } from "./leftOut";
import { CARD, cellFile, cellNeed, fileLabel, fitTable, keepMark, rowWithNote, soloStatSize, splitQuantity, textWidth, unitSize, type TableFit } from "./metrics";
import { Column, UiNodeView } from "./Node";
import { bool, display, json, num, oneOf, onlyText, str, textOf, type Row } from "./props";
import { isCellLine, isSentence, Sentence } from "./inline";
import { LabelLine, LineMark, SHEET, useOnSheet, useTravel } from "./surface";
import { FileLink, ProjectList } from "./project";
import { iconName, IconTile } from "./text";


/**
 * A number worth a glance: its label, the number at display size with its unit small beside it, then what changed. One
 * row of stats shares one size (`StatContext`), so none shrinks beside its neighbours.
 */
export const Stat = memo(function Stat({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const row = useContext(StatContext);
  const leading = useLeading();
  const label = str(node.props, "label") || str(node.props, "title");
  const value = display(json(node.props, "value") ?? (textOf(node.children).trim() || undefined)) || "—";
  const hint = str(node.props, "hint");
  // No change is no news.
  const change = deltaOf(json(node.props, "delta"));
  const delta = change?.sign || (change && !/^0?$/.test(change.text)) ? change : null;
  const better = oneOf(node.props, "better", ["up", "down", "none"], "up");
  const good = delta && delta.sign !== 0 && better !== "none" ? delta.sign > 0 === (better === "up") : null;
  const quantity = splitQuantity(value);
  const width = useWidth();
  const factor = useTextFactor();
  const size = row?.size ?? soloStatSize(value, width, factor);
  const end = row?.end ? ({ textAlign: "right" } as const) : null;
  const line = Math.round(size * 1.22);
  const spoken = [label, value, delta ? `${delta.sign < 0 ? "down" : delta.sign > 0 ? "up" : "unchanged"} ${delta.sign ? delta.text.replace(/^[+−]/, "") : ""}` : "", hint].filter(Boolean).join(", ");
  const figure = (
    <T variant="headline" style={[figures(value), end, { fontSize: size, lineHeight: line, letterSpacing: -0.4, fontWeight: "700" }, leading]}>
      {quantity ? quantity.number : value}
      {quantity?.unit ? <T variant="subhead" style={[{ fontSize: unitSize(size), lineHeight: line, fontWeight: "500", color: colors.secondary }, leading]}>{`\u00a0${quantity.unit}`}</T> : null}
    </T>
  );
  const pill = delta ? (
    <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 11, backgroundColor: good === null ? alpha(colors.ink, dark ? 0.12 : 0.07) : softColor(colors, good ? "success" : "danger") }}>
      <T variant="caption" style={[TABULAR, { fontWeight: "600", color: good === null ? colors.secondary : inkColor(colors, good ? "success" : "danger", dark) }]}>{delta.text}</T>
    </View>
  ) : null;
  // In a list the values stand down one edge and compare; the hint keeps to its label.
  if (row?.rows)
    return (
      <View accessible accessibilityLabel={spoken} style={{ minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 12 }}>
          <T variant="subhead" tone="secondary" style={{ flex: 1, minWidth: 0 }}>
            {label}
          </T>
          <View style={{ flexShrink: 0 }}>{figure}</View>
        </View>
        {hint || pill ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <T variant="footnote" tone="secondary" style={[figures(hint), { flex: 1, minWidth: 0 }]}>
              {hint}
            </T>
            {pill}
          </View>
        ) : null}
      </View>
    );
  return (
    <View accessible accessibilityLabel={spoken} style={{ minWidth: 0 }}>
      {label ? (
        // Beside a label of two lines, a short one still stands on its figure.
        <View style={row && row.labelLines > 1 ? { minHeight: 38 * factor, justifyContent: "flex-end" } : null}>
          <T variant="footnote" tone="secondary" numberOfLines={2} style={end}>
            {label}
          </T>
        </View>
      ) : null}
      {figure}
      {pill ? <View style={{ flexDirection: "row", marginTop: 4, justifyContent: end ? "flex-end" : "flex-start" }}>{pill}</View> : null}
      {hint ? (
        <T variant="footnote" tone="secondary" style={[figures(hint), end, { marginTop: delta ? 4 : 0 }]}>
          {hint}
        </T>
      ) : null}
    </View>
  );
});

/** A delta as written: numbers get a sign and a true minus; strings keep their own sign. */
export function deltaOf(value: UiJson | undefined): { text: string; sign: number } | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = Math.round(value * 100) / 100;
    return { text: rounded > 0 ? `+${rounded}` : rounded < 0 ? `−${Math.abs(rounded)}` : "0", sign: Math.sign(rounded) };
  }
  if (typeof value === "string" && value.trim()) {
    const text = value.trim().replace(/^-/, "−");
    return { text, sign: /^[−-]/.test(text) ? -1 : /^\+/.test(text) || (/^[0-9]/.test(text) && Number.parseFloat(text) > 0) ? 1 : 0 };
  }
  return null;
}

type Cell = { text: string; node?: UiElement };
const cellOf = (node: UiElement): Cell => {
  const file = cellFile(node.children);
  return { text: file ? fileLabel(file) : keepMark(textOf(node.children).replace(/\s+/g, " ").trim()), node };
};
/** `total` and `width`: how many rows and columns the block gave; what is drawn stops at `UI_DRAW`. */
type TableModel = { header: Cell[] | null; rows: Cell[][]; ends: boolean[]; total: number; width: number };

function modelOf(node: UiElement): TableModel {
  const childRows = node.children.filter((child): child is UiElement => child.kind === "element" && child.type === "Row");
  if (childRows.length) {
    const all = childRows.slice(0, UI_DRAW.tableRows + 1).map((row) => row.children.flatMap((c) => (c.kind === "element" ? [cellOf(c)] : [])));
    const header = bool(childRows[0]!.props, "header") ? all[0]! : null;
    const width = Math.max(1, ...all.map((r) => r.length));
    const count = Math.min(width, UI_DRAW.tableColumns);
    const rows = (header ? all.slice(1) : all).slice(0, UI_DRAW.tableRows).map((r) => r.slice(0, count));
    const shape = uiTableModel({ columns: Array.from({ length: count }, (_, i) => String(i)), rows: rows.map((r) => r.map((c) => c.text)) });
    const asked = (i: number) => all.map((r) => r[i]?.node?.props.align).find((a) => typeof a === "string");
    return { header: header?.slice(0, count) ?? null, rows, ends: Array.from({ length: count }, (_, i) => (asked(i) ? asked(i) === "end" || asked(i) === "right" : (shape.columns[i]?.numeric ?? false))), total: childRows.length - (header ? 1 : 0), width };
  }
  const raw = json(node.props, "rows");
  const given = json(node.props, "columns");
  const every = Array.isArray(raw) ? raw : [];
  const data = every.slice(0, UI_DRAW.tableRows);
  const asked = Array.isArray(given) ? given : [];
  const shape = uiTableModel({ rows: data, ...(asked.length ? { columns: asked.slice(0, UI_DRAW.tableColumns) } : {}) });
  const width = Math.max(shape.columns.length, asked.length);
  const columns = shape.columns.slice(0, UI_DRAW.tableColumns);
  const end = (i: number) => {
    const c = asked[i];
    return !!c && typeof c === "object" && !Array.isArray(c) && (c.align === "end" || c.align === "right");
  };
  const cell = (row: UiJson, i: number) => display(Array.isArray(row) ? row[i] : row && typeof row === "object" ? (row as Row)[columns[i]!.key] : i === 0 ? row : undefined);
  return {
    header: columns.some((c) => c.label) ? columns.map((c) => ({ text: c.label })) : null,
    rows: data.map((row) => columns.map((_, i) => ({ text: keepMark(cell(row, i)) }))),
    ends: columns.map((c, i) => c.numeric || end(i)),
    total: every.length,
    width,
  };
}

/** A table longer than `LONG` opens at `FIRST` rows: the slack keeps "Show 1 more" from ever being the answer. */
const FIRST = 12;
const LONG = 16;
const COLUMN_GAP = 20;
const CELL = 15;
const HEAD = 13;
const HEAD_LINE = 19;
const CELL_LINE = 21;

/**
 * Fits the phone: numbers take the width they need and line up at the end, words share the rest and wrap. A table that
 * is wider than that scrolls sideways inside the reply with its first column in place, so a row never loses its name.
 */
export const Table = memo(function Table({ node }: { node: UiElement }) {
  const room = useWidth();
  const factor = useTextFactor();
  const edge = useOnSheet() ? SHEET.pad : EDGE;
  const full = useMemo(() => modelOf(node), [node]);
  // Rows that streamed in stay: a table never takes back what it showed.
  const [all, setAll] = useKept(`${node.id}:all`, () => !!node.open);
  const cut = !all && !node.open && full.rows.length > LONG;
  const model = useMemo(() => (cut ? { ...full, rows: full.rows.slice(0, FIRST) } : full), [full, cut]);
  const count = model.ends.length;
  const fit = useMemo(() => {
    return fitTable(
      model.ends.map((numeric, i) => {
        const head = model.header?.[i]?.text ?? "";
        const title = cellNeed(head, undefined, HEAD, false, factor);
        const cells = model.rows.map((r) => cellNeed(r[i]?.text ?? "", r[i]?.node?.children, CELL, i === 0 && model.ends.length > 1 && !numeric, factor));
        const body = Math.max(0, ...cells.map((c) => c.body)) + 2;
        return { numeric, body, natural: Math.max(body, title.body + 2), word: Math.max(title.word, ...cells.map((c) => c.word)) + 2 };
      }),
      room,
      COLUMN_GAP,
      edge,
    );
  }, [model, room, factor, edge]);
  // Sentences in columns a word or two wide, or cut at the end of a line, read better one row under another.
  const stacked = useMemo(
    () =>
      count > 1 &&
      (!fit.scrolls || count <= RECORD_CELLS) &&
      model.rows.some((r) => r.some((c, i) => !model.ends[i] && !cellFile(c.node?.children) && textWidth(c.text, CELL) * factor > fit.widths[i]! * (fit.scrolls ? 1.02 : fit.widths[i]! < NARROW * factor ? LINES : LINES * 2))),
    [model, fit, count, factor],
  );
  if (!count || (!model.rows.length && !model.header)) return null;
  const columns = model.ends.map((_, i) => i);
  const table = stacked ? (
    <Records model={model} />
  ) : !fit.scrolls ? (
    <TableRows model={model} fit={fit} columns={columns} />
  ) : (
    <View style={{ flexDirection: "row" }}>
      <TableRows model={model} fit={fit} columns={[0]} after={fit.gap} />
      <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} style={{ flex: 1, marginEnd: -edge }} contentContainerStyle={{ paddingEnd: edge }}>
        <View onStartShouldSetResponder={() => true} onResponderTerminationRequest={() => false}>
          <TableRows model={model} fit={fit} columns={columns.slice(1)} />
        </View>
      </ScrollView>
    </View>
  );
  return (
    <View style={{ minWidth: 0 }}>
      {table}
      {!model.rows.length && !node.open ? (
        <T variant="subhead" tone="secondary" style={{ paddingVertical: 10 }}>
          No rows
        </T>
      ) : null}
      {cut ? (
        <View style={{ flexDirection: "row", marginTop: 2 }}>
          <Button role="plain" size="medium" onPress={() => setAll(true)}>
            {full.total > full.rows.length ? `Show ${full.rows.length} of ${full.total.toLocaleString("en-US")} rows` : `Show all ${full.rows.length} rows`}
          </Button>
        </View>
      ) : (
        <LeftOut shown={full.rows.length} total={full.total} noun="rows" />
      )}
      <LeftOut shown={count} total={full.width} noun="columns" />
    </View>
  );
});
/** Lines a cell may take before the table turns into `Records`: a column wider than `NARROW` still reads as text beside
 *  its neighbour, which is what a comparison is for, and may take twice as many. */
const LINES = 5;
const NARROW = 104;
/** Past this many columns a row is data to scan across, and scrolls. */
const RECORD_CELLS = 6;

/** Whatever a cell holds is read at the cell's size. */
function CellNodes({ nodes, strong = false }: { nodes: readonly UiNode[]; strong?: boolean }) {
  const file = cellFile(nodes);
  if (file) return <FileLink node={file} strong={strong} />;
  if (isCellLine(nodes)) return <Sentence nodes={nodes} variant="subhead" />;
  return (
    <Body value="subhead">
      <Column nodes={nodes} gap={GAP.xs} />
    </Body>
  );
}

/** Each row on its own: its name, then every other cell under the name of its column. */
function Records({ model }: { model: TableModel }) {
  const { hair } = useLines();
  return (
    <View accessibilityRole="list">
      {model.rows.map((cells, r) => (
        <View key={r} style={{ paddingTop: r ? 14 : 0, paddingBottom: 14, gap: 10, borderBottomWidth: r === model.rows.length - 1 ? 0 : 1, borderColor: hair }}>
          {cells.map((cell, i) => {
            const label = model.header?.[i]?.text;
            const own = cell.node && !onlyText(cell.node.children) ? cell.node : null;
            if (!own && !cell.text) return null;
            const value = own ? (
              <CellNodes nodes={own.children} strong={!i} />
            ) : (
              <T variant={i ? "subhead" : "label"} selectable style={figures(cell.text)}>
                {cell.text}
              </T>
            );
            if (!i || !label) return <View key={i}>{value}</View>;
            return (
              <View key={i} style={model.ends[i] ? { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: GAP.md } : null}>
                <T variant="footnote" tone="secondary">
                  {label}
                </T>
                {value}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

/** The scrolling columns run on under the page's margin (on a sheet, up to its outline), which says there are more. */
const EDGE = 24;

function TableRows({ model, fit, columns, after = 0 }: { model: TableModel; fit: TableFit; columns: number[]; after?: number }) {
  const { hair } = useLines();
  const one = fit.scrolls;
  const factor = useTextFactor();
  // The pinned column and the rest are two views: a heading on two lines makes the row two lines high in both.
  const tall = one && !!model.header?.some((c, i) => textWidth(c.text, HEAD) * factor > fit.widths[i]!);
  // So does a badge, a little taller than a line: every row of the table keeps the room for one, and one height.
  const badged = one && model.rows.some((row) => row.some((cell) => cell.node && !onlyText(cell.node.children)));
  const least = one ? Math.max(44, Math.ceil(CELL_LINE * factor) + 24, badged ? Math.ceil(Math.max(26, 19 * factor + 6)) + 22 : 0) : 44;
  const line = (cells: Cell[], header: boolean, key: string, last: boolean) => (
    <View key={key} style={{ flexDirection: "row", gap: fit.gap, paddingEnd: after, alignItems: header ? "flex-end" : "center", ...(one && !header ? { height: least } : { minHeight: header ? (tall ? Math.ceil(HEAD_LINE * 2 * factor) + 11 : 0) : least }), paddingTop: header || one ? 0 : 10, paddingBottom: header ? 8 : one ? 0 : 10, borderBottomWidth: last ? 0 : 1, borderColor: hair }}>
      {columns.map((i) => {
        const cell = cells[i];
        const end = model.ends[i]!;
        const strong = !header && i === 0 && model.ends.length > 1 && !end;
        return (
          <View key={i} style={{ width: fit.widths[i], minWidth: 0, alignItems: end ? "flex-end" : "stretch" }}>
            {cell?.node && !onlyText(cell.node.children) && !header ? (
              <Width value={fit.widths[i]!}>
                <CellNodes nodes={cell.node.children} strong={strong} />
              </Width>
            ) : (
              <T
                variant={header ? "footnote" : "subhead"}
                tone={header ? "secondary" : "ink"}
                selectable={!header && !one}
                numberOfLines={one ? (header ? 2 : 1) : undefined}
                style={[figures(cell?.text), { textAlign: end ? "right" : "left" }, strong ? { fontWeight: "500" } : null]}
              >
                {cell?.text ?? ""}
              </T>
            )}
          </View>
        );
      })}
    </View>
  );
  return (
    <View accessibilityRole="grid">
      {model.header ? line(model.header, true, "head", model.rows.length === 0) : null}
      {model.rows.map((cells, r) => line(cells, false, String(r), r === model.rows.length - 1))}
    </View>
  );
}

/** `Row` and `Cell` outside a `Table` draw their content (a `Row` that holds no cells is a row: `layout.tsx`). */
export const RowElement = ({ node }: { node: UiElement }) => <Column nodes={node.children} gap={GAP.sm} />;

/**
 * A list. When every item opens with a project row the rows are the list: one group, each note inside its own row, no
 * markers. An item that opens with a card or a control has no marker either; the thing itself says where it starts.
 */
export const List = memo(function List({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const body = useBody();
  const width = useWidth();
  const ordered = bool(node.props, "ordered");
  const items = node.children.filter((c) => c.kind !== "text" || c.text.trim());
  const rows = items.map(rowWithNote);
  // One item's icon sets the column for all of them.
  const pictured = !ordered && items.some((item) => !!iconOf(item));
  if (items.length && !ordered && rows.every((r) => r !== null)) return <ProjectList nodes={rows.map((r) => r!.row)} notes={rows.map((r) => r!.note)} />;
  return (
    <View accessibilityRole="list" style={{ gap: items.some(isTitled) ? 14 : GAP.sm, minWidth: 0 }}>
      {items.map((item, i) => {
        const content = item.kind === "element" && item.type === "Item" ? <Item node={item} /> : <UiNodeView node={item} />;
        if (!ordered && opensWithBlock(item)) return <View key={item.id} style={{ marginTop: i ? 4 : 0 }}>{content}</View>;
        return (
          <View key={item.id} style={{ flexDirection: "row", gap: ordered ? 10 : 12, alignItems: "flex-start", minWidth: 0 }}>
            {ordered ? (
              <LineMark variant={body} width={24}>
                <View style={{ minWidth: 24, height: 24, borderRadius: 12, paddingHorizontal: 4, alignItems: "center", justifyContent: "center", backgroundColor: alpha(colors.ink, dark ? 0.12 : 0.07) }}>
                  <T variant="caption" tone="secondary" maxFontSizeMultiplier={1.2} style={[TABULAR, { fontWeight: "600" }]}>
                    {i + 1}
                  </T>
                </View>
              </LineMark>
            ) : iconOf(item) ? (
              <IconTile name={iconOf(item)!} hue={uiIconHue(str((item as UiElement).props, "icon"))} size={CARD.tile} />
            ) : (
              <LineMark variant={body} width={pictured ? CARD.tile : 5} style={pictured ? undefined : { marginStart: 4 }}>
                <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.muted }} />
              </LineMark>
            )}
            <View style={{ flex: 1, minWidth: 0, minHeight: iconOf(item) ? CARD.tile : 0, justifyContent: "center" }}>
              <Width value={width - (pictured ? CARD.tile + CARD.gap : ordered ? 34 : 26)}>{content}</Width>
            </View>
          </View>
        );
      })}
    </View>
  );
});

const iconOf = (item: UiNode) => (item.kind === "element" && item.type === "Item" ? iconName(str(item.props, "icon")) : undefined);
const isTitled = (item: UiNode) => item.kind === "element" && item.type === "Item" && !!str(item.props, "title");
const INLINE = new Set(["Text", "Badge", "Kbd", "Icon", "Heading"]);
/** An item whose first content is a surface or a control of its own. */
function opensWithBlock(item: UiNode): boolean {
  if (item.kind !== "element") return false;
  if (item.type !== "Item") return !INLINE.has(item.type);
  const first = item.children.find((c) => c.kind !== "text" || c.text.trim());
  return first?.kind === "element" && !INLINE.has(first.type) && !str(item.props, "title");
}

export function Item({ node }: { node: UiElement }) {
  const body = useBody();
  const text = textOf(node.children).replace(/\s+/g, " ").trim();
  const title = str(node.props, "title");
  const detail = str(node.props, "detail");
  const maxWidth = useMeasure("subhead");
  if (title || detail)
    return (
      <View style={{ minWidth: 0 }}>
        {title ? <T variant={body} selectable style={{ fontWeight: "600" }}>{title}</T> : null}
        {detail ? <T variant="subhead" tone="secondary" selectable style={{ maxWidth }}>{detail}</T> : null}
        {text || node.children.some((c) => c.kind !== "text") ? <View style={{ marginTop: GAP.sm }}><Column nodes={node.children} gap={GAP.sm} /></View> : null}
      </View>
    );
  if (isSentence(node.children)) return <Sentence nodes={node.children} variant={body} />;
  if (onlyText(node.children))
    return text ? (
      <T variant={body} selectable>
        {text}
      </T>
    ) : null;
  return <Column nodes={node.children} gap={GAP.xs} />;
}

/** A fill that grows from the leading edge with a transform; it moves only when the value changes. */
function Bar({ ratio, color, height = 6 }: { ratio: number; color: string; height?: number }) {
  const { dark } = useTheme();
  const travel = useTravel(DURATION.enter);
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return (
    <View style={{ height, borderRadius: height / 2, backgroundColor: alpha(color, dark ? 0.24 : 0.16), overflow: "hidden" }}>
      <Animated.View
        style={{ width: "100%", height, borderRadius: height / 2, backgroundColor: color, transform: [{ translateX: `${(clamped - 1) * 100}%` }], ...travel }}
      />
    </View>
  );
}

export const Progress = memo(function Progress({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const max = num(node.props, "max", 100) || 100;
  const value = num(node.props, "value", 0);
  const label = str(node.props, "label");
  const ratio = value / max;
  const percent = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label ?? "Progress"} accessibilityValue={{ min: 0, max: 100, now: Math.round(Math.max(0, Math.min(1, ratio)) * 100), text: percent }} style={{ gap: 8, minWidth: 0 }}>
      {/* "3 of 6 done" already counts: a percentage beside it says it twice. */}
      {label ? <LabelLine label={label} value={/\d/.test(label) ? "" : percent} /> : null}
      <Bar ratio={ratio} color={shapeColor(colors, oneOf<UiTone>(node.props, "tone", TONES, "accent"), dark)} />
    </View>
  );
});

/** A value on a scale (`min`–`max`); `low`/`high` turn it amber/red past them. */
export const Meter = memo(function Meter({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const min = num(node.props, "min", 0);
  const max = num(node.props, "max", 100);
  const value = num(node.props, "value", min);
  const high = num(node.props, "high");
  const low = num(node.props, "low");
  const label = str(node.props, "label");
  const asked = oneOf<UiInk>(node.props, "tone", INKS, "accent");
  const tone: UiInk = high !== undefined && value >= high ? "danger" : low !== undefined && value >= low ? "warning" : asked;
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label ?? "Level"} accessibilityValue={{ text: `${display(value)} of ${display(max)}` }} style={{ gap: 8, minWidth: 0 }}>
      {label ? <LabelLine label={label} value={str(node.props, "valueLabel") ?? display(value)} /> : null}
      <Bar ratio={(value - min) / (max - min || 1)} color={shapeColor(colors, tone, dark)} />
    </View>
  );
});

export const Timeline = memo(function Timeline({ node }: { node: UiElement }) {
  const events = node.children.filter((c): c is UiElement => c.kind === "element");
  return (
    <View style={{ minWidth: 0 }}>
      {events.map((event, i) => (
        <TimelineEvent key={event.id} node={event} last={i === events.length - 1} />
      ))}
    </View>
  );
});

function TimelineEvent({ node, last }: { node: UiElement; last: boolean }) {
  const { colors, dark } = useTheme();
  const { track } = useLines();
  const width = useWidth();
  if (node.type !== "Event") return <UiNodeView node={node} />;
  const title = str(node.props, "title");
  const time = str(node.props, "time") ?? str(node.props, "date");
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "neutral");
  return (
    <View style={{ flexDirection: "row", gap: GAP.md, minWidth: 0 }}>
      <View style={{ alignItems: "center", width: 10 }}>
        <LineMark variant="callout" width={10}>
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: tone === "neutral" ? colors.muted : shapeColor(colors, tone, dark) }} />
        </LineMark>
        {!last ? <View style={{ width: 1.5, flexGrow: 1, marginTop: -2, marginBottom: -2, backgroundColor: track }} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : GAP.lg }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", columnGap: 12, flexWrap: "wrap" }}>
          {title ? (
            <T variant="callout" style={{ fontWeight: "600", flexShrink: 1 }} selectable>
              {title}
            </T>
          ) : null}
          {time ? (
            <T variant="footnote" tone="secondary" style={TABULAR}>
              {time}
            </T>
          ) : null}
        </View>
        <Width value={width - 22}>
          <Body value="callout">
            <Column nodes={node.children} gap={GAP.sm} />
          </Body>
        </Width>
      </View>
    </View>
  );
}

/** Back and Next with the gap before them. */
const STEP_BUTTONS = 124;

/**
 * One step at a time. One bar says where you are; Back and Next stand beside the title and not under the content, so
 * they stay under the thumb whatever a step holds. The open step is the reader's, starting at `current`.
 */
export const Steps = memo(function Steps({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const { track } = useLines();
  const { interactive } = useUi();
  const room = useWidth();
  const factor = useTextFactor();
  const counted = useContext(CountedContext);
  const leading = useLeading();
  const steps = node.children.filter((c): c is UiElement => c.kind === "element" && c.type === "Step");
  const travel = useTravel(DURATION.enter);
  const [index, setIndex] = useKept(node.id, () => Math.max(0, Math.round(num(node.props, "current", 0))));
  if (!steps.length) return <Column nodes={node.children} />;
  const at = Math.min(index, steps.length - 1);
  const step = steps[at]!;
  // "1. Prepare" under "Step 1 of 10" would count twice.
  const named = (i: number) => str(steps[i]?.props ?? {}, "title", "").replace(/^(\d+)[.):]\s+(?=\S)/, (own, n) => (Number(n) === i + 1 ? "" : own));
  const title = named(at) || `Step ${at + 1}`;
  const name = (i: number) => named(i) || `step ${i + 1}`;
  const go = (to: number) => interactive && setIndex(to);
  // One title too long for the space beside the buttons puts every title under them, so they never move between steps.
  const under = steps.some((_, i) => textWidth(named(i), 20, true) * factor > room - STEP_BUTTONS * Math.min(factor, 1.4));
  const heading = (
    <T variant="headline" accessibilityRole="header" selectable style={[{ fontWeight: "700" }, leading]}>
      {title}
    </T>
  );
  return (
    <View style={{ gap: BLOCK_GAP - 4, minWidth: 0 }}>
      <View style={{ gap: GAP.md }}>
        {counted || steps.length < 2 ? null : (
          <View style={{ flexDirection: "row", gap: 4 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            {steps.map((s, i) => (
              <View key={s.id} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: track, overflow: "hidden" }}>
                <Animated.View
                  style={{ width: "100%", height: 4, borderRadius: 2, backgroundColor: shapeColor(colors, "accent", dark), transform: [{ translateX: i <= at ? "0%" : "-101%" }], ...travel }}
                />
              </View>
            ))}
          </View>
        )}
        <View style={{ flexDirection: "row", alignItems: under ? "center" : "flex-end", gap: GAP.md }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="footnote" tone="secondary" style={TABULAR}>{`Step ${at + 1} of ${steps.length}`}</T>
            {under ? null : heading}
          </View>
          {steps.length > 1 ? (
            <View style={{ flexDirection: "row", gap: GAP.xs, flexShrink: 0 }}>
              <Button role="plain" size="medium" disabled={at === 0} label={at > 0 ? `Back: ${name(at - 1)}` : "Back"} onPress={() => go(at - 1)}>
                Back
              </Button>
              <Button role="prominent" size="medium" disabled={at === steps.length - 1} label={at < steps.length - 1 ? `Next: ${name(at + 1)}` : "Next"} onPress={() => go(at + 1)}>
                Next
              </Button>
            </View>
          ) : null}
        </View>
        {under ? heading : null}
      </View>
      {step.children.some((c) => c.kind !== "text" || c.text.trim()) ? <Column key={step.id} nodes={step.children} gap={GAP.md} /> : null}
    </View>
  );
});

export const Step = ({ node }: { node: UiElement }) => <Column nodes={node.children} gap={GAP.md} />;
