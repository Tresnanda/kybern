// Data: Stat, Table (Row/Cell), List/Item, Progress, Meter, Timeline/Event, Steps/Step, Image.
import { useState, type ReactNode } from "react";
import { Image as NativeImage, ScrollView, View } from "react-native";
import type { UiElement, UiJson, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { threadImageSource } from "../../state/machineRequests";
import { AuthedImage } from "../../ui/AuthedImage";
import { Button, T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { alpha, GAP, inkColor, INKS, TONES, useUi, type UiInk, type UiTone } from "./context";
import { UiChildren, UiNodeView } from "./Node";
import { bool, display, json, num, oneOf, onlyText, str, textOf, type Row } from "./props";

const TABULAR = { fontVariant: ["tabular-nums" as const] };

export function Stat({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const label = str(node.props, "label") || str(node.props, "title");
  const value = display(json(node.props, "value") ?? (textOf(node.children).trim() || undefined));
  const hint = str(node.props, "hint");
  const delta = deltaOf(json(node.props, "delta"));
  const better = oneOf(node.props, "better", ["up", "down", "none"], "up");
  const good = delta && delta.sign !== 0 && better !== "none" ? delta.sign > 0 === (better === "up") : null;
  return (
    <View style={{ gap: 2, minWidth: 0 }}>
      {label ? (
        <T variant="footnote" tone="secondary" numberOfLines={1}>
          {label}
        </T>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "baseline", columnGap: 6, flexWrap: "wrap" }}>
        <T variant="headline" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={[TABULAR, { fontSize: 22, lineHeight: 28, flexShrink: 1 }]}>
          {value || "—"}
        </T>
        {delta ? (
          <T variant="footnote" style={[TABULAR, { fontWeight: "500", color: good === null ? colors.secondary : good ? colors.positive : colors.negative }]}>
            {delta.text}
          </T>
        ) : null}
      </View>
      {hint ? (
        <T variant="caption" tone="muted">
          {hint}
        </T>
      ) : null}
    </View>
  );
}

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

type Column = { key: string; label: string; end: boolean };
/** Columns narrower than this would wrap every cell: past it the table scrolls sideways inside the reply. */
const COLUMN_MIN = 104;

export function Table({ node }: { node: UiElement }) {
  const childRows = node.children.filter((child): child is UiElement => child.kind === "element" && child.type === "Row");
  if (childRows.length) return <ChildTable rows={childRows} />;
  const raw = json(node.props, "rows");
  const data = Array.isArray(raw) ? raw : [];
  const columns = columnsOf(json(node.props, "columns"), data);
  const cell = (row: UiJson, column: Column, i: number): UiJson | undefined =>
    Array.isArray(row) ? row[i] : row && typeof row === "object" ? (row as Row)[column.key] : undefined;
  // A column whose values are all numbers aligns to the end, with tabular figures.
  for (const [i, column] of columns.entries()) {
    const values = data.map((row) => cell(row, column, i)).filter((v) => v !== undefined && v !== null && v !== "");
    if (values.length && values.every((v) => typeof v === "number")) column.end = true;
  }
  return (
    <TableFrame columns={columns.length}>
      {(width) => (
        <>
          <TableRow header>
            {columns.map((c) => (
              <TableCell key={c.key} width={width} end={c.end}>
                <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }} numberOfLines={2}>
                  {c.label}
                </T>
              </TableCell>
            ))}
          </TableRow>
          {data.map((row, r) => (
            <TableRow key={r} last={r === data.length - 1}>
              {columns.map((c, i) => (
                <TableCell key={c.key} width={width} end={c.end}>
                  <CellText value={display(cell(row, c, i))} end={c.end} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </>
      )}
    </TableFrame>
  );
}

function columnsOf(value: UiJson | undefined, data: UiJson[]): Column[] {
  if (Array.isArray(value)) {
    return value.flatMap((c, i): Column[] =>
      typeof c === "string"
        ? [{ key: c, label: c, end: false }]
        : c && typeof c === "object" && !Array.isArray(c)
          ? [{ key: typeof c.key === "string" ? c.key : String(i), label: typeof c.label === "string" ? c.label : typeof c.key === "string" ? c.key : "", end: c.align === "end" || c.align === "right" }]
          : [],
    );
  }
  const first = data.find((row) => row && typeof row === "object" && !Array.isArray(row)) as Row | undefined;
  return first ? Object.keys(first).map((key) => ({ key, label: key, end: false })) : [];
}

function CellText({ value, end }: { value: string; end: boolean }) {
  return (
    <T variant="subhead" selectable style={end ? [TABULAR, { textAlign: "right" }] : undefined}>
      {value}
    </T>
  );
}

function ChildTable({ rows }: { rows: UiElement[] }) {
  const header = bool(rows[0]!.props, "header");
  const count = Math.max(...rows.map((row) => row.children.filter((c) => c.kind === "element").length), 1);
  return (
    <TableFrame columns={count}>
      {(width) =>
        rows.map((row, r) => {
          const head = r === 0 && header;
          const cells = row.children.filter((c): c is UiElement => c.kind === "element");
          return (
            <TableRow key={row.id} header={head} last={r === rows.length - 1}>
              {cells.map((cell) => {
                const align = oneOf(cell.props, "align", ["start", "end", "right", "left", "center"], "start");
                const end = align === "end" || align === "right";
                return (
                  <TableCell key={cell.id} width={width} end={end}>
                    {head ? (
                      <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
                        {textOf(cell.children).trim()}
                      </T>
                    ) : onlyText(cell.children) ? (
                      <CellText value={textOf(cell.children).trim()} end={end} />
                    ) : (
                      <UiChildren nodes={cell.children} />
                    )}
                  </TableCell>
                );
              })}
            </TableRow>
          );
        })
      }
    </TableFrame>
  );
}

/**
 * Fits the phone: columns share the width while each keeps `COLUMN_MIN`; a wider table scrolls sideways inside its own
 * frame (the reply never does), with the first column's edge on the reply's edge.
 */
function TableFrame({ columns, children }: { columns: number; children: (width: number | null) => ReactNode }) {
  const [width, setWidth] = useState(0);
  const fits = width === 0 || columns * COLUMN_MIN + (columns - 1) * GAP.md <= width;
  return (
    <View accessibilityRole="list" onLayout={(e) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ minWidth: 0 }}>
      {fits ? (
        children(null)
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View>{children(COLUMN_MIN + 16)}</View>
        </ScrollView>
      )}
    </View>
  );
}

function TableRow({ children, header = false, last = false }: { children: ReactNode; header?: boolean; last?: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: GAP.md, paddingTop: header ? 0 : 9, paddingBottom: header ? 7 : 9, borderBottomWidth: last ? 0 : 1, borderColor: colors.line, alignItems: "center" }}>
      {children}
    </View>
  );
}

function TableCell({ children, width, end }: { children: ReactNode; width: number | null; end: boolean }) {
  return <View style={[width ? { width } : { flex: 1, flexBasis: 0 }, { minWidth: 0, alignItems: end ? "flex-end" : "flex-start" }]}>{children}</View>;
}

/** `Row` and `Cell` outside a `Table` draw their content. */
export const RowElement = ({ node }: { node: UiElement }) => (
  <View style={{ flexDirection: "row", gap: GAP.md, flexWrap: "wrap" }}>
    <UiChildren nodes={node.children} />
  </View>
);

export function List({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const ordered = bool(node.props, "ordered");
  const items = node.children.filter((c) => c.kind !== "text" || c.text.trim());
  return (
    <View accessibilityRole="list" style={{ gap: GAP.sm, minWidth: 0 }}>
      {items.map((item, i) => (
        <View key={item.id} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start", minWidth: 0 }}>
          <View style={{ width: ordered ? 22 : 14, alignItems: ordered ? "flex-end" : "center", paddingTop: ordered ? 0 : 11 }}>
            {ordered ? (
              <T variant="prose" tone="secondary" style={TABULAR}>
                {`${i + 1}.`}
              </T>
            ) : (
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.secondary }} />
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>{item.kind === "element" && item.type === "Item" ? <Item node={item} /> : <UiNodeView node={item} />}</View>
        </View>
      ))}
    </View>
  );
}

export function Item({ node }: { node: UiElement }) {
  const title = str(node.props, "title");
  const detail = str(node.props, "detail");
  const text = textOf(node.children).trim();
  return (
    <View style={{ gap: 2, minWidth: 0 }}>
      {title ? (
        <T variant="prose" selectable style={{ fontWeight: "500" }}>
          {title}
        </T>
      ) : null}
      {onlyText(node.children) ? (
        text ? (
          <T variant="prose" tone={title ? "secondary" : "ink"} selectable>
            {text}
          </T>
        ) : null
      ) : (
        <UiChildren nodes={node.children} />
      )}
      {detail ? (
        <T variant="footnote" tone="secondary">
          {detail}
        </T>
      ) : null}
    </View>
  );
}

function Bar({ ratio, color }: { ratio: number; color: string }) {
  const { colors } = useTheme();
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
      <View style={{ width: `${clamped * 100}%`, height: 6, borderRadius: 3, backgroundColor: color }} />
    </View>
  );
}

function BarLabel({ label, value }: { label?: string; value: string }) {
  if (!label) return null;
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
      <T variant="subhead" numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
      <T variant="subhead" tone="secondary" style={TABULAR}>
        {value}
      </T>
    </View>
  );
}

export function Progress({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const max = num(node.props, "max", 100) || 100;
  const value = num(node.props, "value", 0);
  const tone = oneOf<UiTone>(node.props, "tone", TONES, "accent");
  const ratio = value / max;
  const percent = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  return (
    <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max, now: value }} style={{ gap: 8, minWidth: 0 }}>
      <BarLabel label={str(node.props, "label")} value={percent} />
      <Bar ratio={ratio} color={inkColor(colors, tone)} />
    </View>
  );
}

/** A value on a scale (`min`–`max`); `low`/`high` turn it amber/red past them. */
export function Meter({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const min = num(node.props, "min", 0);
  const max = num(node.props, "max", 100);
  const value = num(node.props, "value", min);
  const high = num(node.props, "high");
  const low = num(node.props, "low");
  const asked = oneOf<UiInk>(node.props, "tone", INKS, "accent");
  const tone: UiInk = high !== undefined && value >= high ? "danger" : low !== undefined && value >= low ? "warning" : asked;
  return (
    <View accessibilityRole="progressbar" accessibilityValue={{ min, max, now: value }} style={{ gap: 8, minWidth: 0 }}>
      <BarLabel label={str(node.props, "label")} value={str(node.props, "valueLabel") ?? display(value)} />
      <Bar ratio={(value - min) / (max - min || 1)} color={inkColor(colors, tone)} />
    </View>
  );
}

export function Timeline({ node }: { node: UiElement }) {
  const events = node.children.filter((c): c is UiElement => c.kind === "element");
  return (
    <View style={{ minWidth: 0 }}>
      {events.map((event, i) => (
        <TimelineEvent key={event.id} node={event} last={i === events.length - 1} />
      ))}
    </View>
  );
}

function TimelineEvent({ node, last }: { node: UiElement; last: boolean }) {
  const { colors } = useTheme();
  if (node.type !== "Event") return <UiNodeView node={node} />;
  const title = str(node.props, "title");
  const time = str(node.props, "time") ?? str(node.props, "date");
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "faint");
  return (
    <View style={{ flexDirection: "row", gap: 12, minWidth: 0 }}>
      <View style={{ alignItems: "center", width: 10 }}>
        <View style={{ width: 9, height: 9, borderRadius: 5, marginTop: 9, backgroundColor: inkColor(colors, tone === "neutral" ? "faint" : tone) }} />
        {!last ? <View style={{ width: 1.5, flexGrow: 1, marginTop: 4, backgroundColor: colors.line }} /> : null}
      </View>
      <View style={{ flex: 1, gap: 2, minWidth: 0, paddingBottom: last ? 0 : GAP.lg }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", columnGap: 8, flexWrap: "wrap" }}>
          {title ? (
            <T variant="prose" style={{ fontWeight: "500" }} selectable>
              {title}
            </T>
          ) : null}
          {time ? (
            <T variant="footnote" tone="muted" style={TABULAR}>
              {time}
            </T>
          ) : null}
        </View>
        <UiChildren nodes={node.children} />
      </View>
    </View>
  );
}

/** One step at a time with Back and Next. The open step is the reader's, starting at `current`. */
export function Steps({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const { interactive } = useUi();
  const steps = node.children.filter((c): c is UiElement => c.kind === "element" && c.type === "Step");
  const [index, setIndex] = useState(() => Math.max(0, Math.round(num(node.props, "current", 0))));
  if (!steps.length) return <UiChildren nodes={node.children} />;
  const at = Math.min(index, steps.length - 1);
  const step = steps[at]!;
  const title = str(step.props, "title", `Step ${at + 1}`);
  return (
    <View style={{ gap: GAP.md, minWidth: 0 }}>
      <View style={{ flexDirection: "row", gap: 4 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {steps.map((s, i) => (
          <View key={s.id} style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: i <= at ? colors.accent : colors.line }} />
        ))}
      </View>
      <View style={{ gap: 2 }}>
        <T variant="footnote" tone="muted" style={TABULAR}>{`${at + 1} of ${steps.length}`}</T>
        <T variant="sectionHeader" accessibilityRole="header" selectable>
          {title}
        </T>
      </View>
      <View style={{ gap: GAP.md, minWidth: 0 }}>
        <UiChildren nodes={step.children} />
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Button role="plain" size="medium" disabled={at === 0} onPress={() => interactive && setIndex(at - 1)}>
          Back
        </Button>
        {at < steps.length - 1 ? (
          <Button role="tinted" size="medium" onPress={() => interactive && setIndex(at + 1)}>
            Next
          </Button>
        ) : null}
      </View>
    </View>
  );
}

export const Step = ({ node }: { node: UiElement }) => (
  <View style={{ gap: GAP.md }}>
    <UiChildren nodes={node.children} />
  </View>
);

/** An `https:` picture or a workspace image (read through the thread's machine); anything else shows its alt text. */
export function Image({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const { threadId } = useUi();
  const src = str(node.props, "src");
  const alt = str(node.props, "alt", "");
  const height = num(node.props, "height", 200);
  const [failed, setFailed] = useState(false);
  const remote = !!src && /^https:\/\//.test(src);
  const local = !!src && !/^[a-z]+:/i.test(src);
  const source = remote ? { uri: src } : local && threadId ? threadImageSource(threadId, src.replace(/^\.\//, "")) : undefined;
  if (!source || failed) {
    return (
      <T variant="footnote" tone="secondary">
        {alt || "Image"}
      </T>
    );
  }
  const frame = { width: "100%" as const, height, borderRadius: radius.sm, backgroundColor: colors.raised };
  return (
    <View style={{ borderRadius: radius.sm, overflow: "hidden", borderWidth: 1, borderColor: alpha(dark ? "#FFFFFF" : "#000000", 0.1) }}>
      {remote ? (
        <NativeImage source={source} accessibilityLabel={alt} resizeMode="cover" style={frame} onError={() => setFailed(true)} />
      ) : (
        <AuthedImage source={source} accessibilityLabel={alt} resizeMode="cover" style={frame} onError={() => setFailed(true)} />
      )}
    </View>
  );
}

/** Plain text of nodes (copy, the failed-block note). */
export const nodeText = (nodes: readonly UiNode[]): string => nodes.map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? nodeText(n.children) : "")).join("");
