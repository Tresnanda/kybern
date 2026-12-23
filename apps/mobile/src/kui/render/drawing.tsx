// `Drawing`: a small SVG subset (Line, Rect, Circle, Ellipse, Path, Polyline, Polygon, Label, Group) in its own units,
// scaled to the block's width with react-native-svg. Colours are ink and tone words: `tone` strokes, `fill` fills,
// `width` is the stroke in screen points (it stays that thick whatever the scale), `dash` dashes it. Path data and
// transforms pass only when they are numbers and SVG commands.
import { memo, useRef, type ReactNode } from "react";
import { Platform, ScrollView, View } from "react-native";
import Svg, { Circle, Ellipse, G, Line, Path, Polygon, Polyline, Rect, Text as SvgText } from "react-native-svg";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { interFamily } from "../../ui/fontFamily";
import { radius, useTheme, type Colors } from "../../ui/theme";
import { alpha, inkColor, INKS, shapeColor, useTextFactor, useWidth, type UiInk } from "./context";
import { drawingShape, fitDrawing, labelSize, labelText } from "./drawingFit";
import { safePathData, safeTransform } from "./geometry";
import { bool, num, oneOf, str } from "./props";
import { useInset } from "./surface";

/** Android's app type is Inter; iOS draws the system's own. */
const LABEL_FONT = Platform.OS === "android" ? { fontFamily: interFamily("400") } : {};
/** A drawing says one thing beside the text about it, so it stops growing before it fills the screen: a dial at 232 pt,
 *  a drawing taller than wide (a flow, a stack) at 440. */
const MAX_HEIGHT = { wide: 232, tall: 440 };

/** Canvas past the drawing's edges, in points: labels keep their size in a drawing scaled down for a phone, so a first
 *  line can stand taller than the units left for it. It takes no room in the reply. */
const BLEED = 10;

export const Drawing = memo(function Drawing({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  // A drawing stands on a stage of its own, so its thin lines have a ground.
  const inset = useInset();
  const outer = useWidth();
  const units = { width: Math.max(1, num(node.props, "width", 320)), height: Math.max(1, num(node.props, "height", 200)) };
  // Never past twice its own size (a small dial stays small).
  const most = Math.min(2, (units.height > units.width * 1.2 ? MAX_HEIGHT.tall : MAX_HEIGHT.wide) / units.height);
  // A drawing that moves keeps the tightest fit it has needed, so its words never change size from frame to frame.
  const tightest = useRef({ of: "", room: Infinity });
  const of = `${units.width}:${units.height}`;
  if (tightest.current.of !== of) tightest.current = { of, room: Infinity };
  const shape = drawingShape(node.children, units.width);
  tightest.current.room = Math.min(tightest.current.room, shape.room);
  const factor = Math.min(1.3, useTextFactor());
  const fit = (pad: number) => ({ pad, ...fitDrawing({ width: units.width, box: Math.max(1, outer - pad * 2), pad, most, room: tightest.current.room, boxes: shape.boxes, factor }) });
  const roomy = fit(outer < 220 ? 10 : 16);
  const { pad, scale, text, pans } = roomy.pans ? fit(8) : roomy;
  const past = BLEED / scale;
  const picture = (
    <Svg
      width={units.width * scale + BLEED * 2}
      height={units.height * scale + BLEED * 2}
      viewBox={`${-past} ${-past} ${units.width + past * 2} ${units.height + past * 2}`}
      style={{ margin: -BLEED }}
    >
      {shapes(node.children, { colors, dark, scale, text }, 4 * Math.max(units.width, units.height))}
    </Svg>
  );
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={str(node.props, "label") ?? str(node.props, "alt") ?? spokenLabels(node)} style={{ alignItems: "center", minWidth: 0, paddingVertical: pad, paddingHorizontal: pans ? 0 : pad, overflow: "hidden", borderRadius: inset ? radius.sm : radius.md, borderCurve: "continuous", backgroundColor: inset ? alpha(colors.ink, dark ? 0.06 : 0.04) : colors.raised }}>
      {pans ? (
        // It runs under the stage's own edge, which says there is more.
        <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} style={{ width: "100%" }} contentContainerStyle={{ paddingHorizontal: pad }}>
          <View onStartShouldSetResponder={() => true} onResponderTerminationRequest={() => false}>{picture}</View>
        </ScrollView>
      ) : (
        picture
      )}
    </View>
  );
});

/** What a drawing says to someone who can't see it: the words in it. */
function spokenLabels(node: UiElement): string {
  const words: string[] = [];
  const walk = (nodes: readonly UiNode[]) => {
    for (const n of nodes) {
      if (n.kind !== "element") continue;
      if (n.type === "Label" || n.type === "Text") words.push(labelText(n));
      else walk(n.children);
    }
  };
  walk(node.children);
  const said = words.filter(Boolean).slice(0, 12).join(", ");
  return said ? `Drawing: ${said}` : "Drawing";
}

/** `text`: units to a point of label text. */
type Pen = { colors: Colors; dark: boolean; scale: number; text: number };

function shapes(nodes: readonly UiNode[], pen: Pen, reach: number): ReactNode[] {
  const out: ReactNode[] = [];
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    const shape = shape_(node, pen, reach);
    if (shape) out.push(shape);
  }
  return out;
}

const near = (v: number, reach: number) => Math.max(-reach, Math.min(reach, v));
/** Every number of a (safe) path or transform, kept near the drawing the same way. */
const nearNumbers = (text: string, reach: number) => text.replace(/-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g, (v) => (Math.abs(Number(v)) > reach ? String(near(Number(v), reach)) : v));
const MOST_POINTS = 2000;

function shape_(node: UiElement, pen: Pen, reach: number): ReactNode {
  const { colors, dark, scale } = pen;
  // Far outside the drawing is outside it: a dashed line a billion units long would keep the rasteriser busy for good.
  const n = (key: string, fallback = 0) => near(num(node.props, key, fallback), reach);
  if (node.type === "Group") {
    const safe = safeTransform(str(node.props, "transform", ""));
    const transform = safe && nearNumbers(safe, reach).replace(/scale\(([^)]*)\)/g, (_, by: string) => `scale(${nearNumbers(by, 50)})`);
    return (
      <G key={node.id} {...(transform ? { transform } : {})}>
        {shapes(node.children, pen, reach)}
      </G>
    );
  }
  if (node.type === "Label" || node.type === "Text") {
    const anchor = oneOf(node.props, "anchor", ["start", "middle", "end"], "start");
    const size = labelSize(node) * pen.text;
    return (
      <SvgText key={node.id} x={n("x")} y={n("y")} fontSize={size} {...LABEL_FONT} textAnchor={anchor} fill={inkColor(colors, oneOf<UiInk>(node.props, "tone", INKS, "ink"), dark)}>
        {labelText(node)}
      </SvgText>
    );
  }
  const open = node.type === "Line" || node.type === "Polyline";
  const fillWord = node.props.fill === undefined || node.props.fill === "none" || node.type === "Line" ? null : oneOf<UiInk>(node.props, "fill", INKS, "ink");
  const tone = oneOf<UiInk>(node.props, "tone", INKS, "ink");
  // `tone` is the stroke. A filled shape left on the default ink has no edge: `<Circle fill="warning" />` is a dot.
  const strokeWord = fillWord && tone === "ink" ? null : tone;
  // `width` is the stroke in screen points (a Rect's `width` is its size, so its edge keeps the default).
  const points = node.type === "Rect" ? 1 : n("width", 1);
  const paint = {
    // A closed shape that names no fill gets a faint body: an outline alone reads as a wireframe.
    fill: fillWord ? shapeColor(colors, fillWord, dark) : tone === "ink" && (node.type === "Rect" || node.type === "Circle") ? alpha(colors.ink, dark ? 0.08 : 0.05) : "none",
    ...(strokeWord && points > 0
      ? {
          stroke: shapeColor(colors, strokeWord, dark),
          strokeWidth: Math.max(strokeWord === "neutral" ? 1 : 1.5, points * (strokeWord === "neutral" ? 1 : 1.5)) / scale,
          strokeLinecap: "round" as const,
          strokeLinejoin: "round" as const,
          ...(bool(node.props, "dash") ? { strokeDasharray: [6 / scale, 4 / scale] } : {}),
        }
      : {}),
  };
  switch (node.type) {
    case "Line":
      return <Line key={node.id} x1={n("x1")} y1={n("y1")} x2={n("x2")} y2={n("y2")} {...paint} />;
    case "Rect":
      return <Rect key={node.id} x={n("x")} y={n("y")} width={Math.max(0, n("width"))} height={Math.max(0, n("height"))} rx={Math.max(0, n("rx", n("radius")))} {...paint} />;
    case "Circle":
      return <Circle key={node.id} cx={n("cx", n("x"))} cy={n("cy", n("y"))} r={Math.max(0, n("r", 4))} {...paint} />;
    case "Ellipse":
      return <Ellipse key={node.id} cx={n("cx")} cy={n("cy")} rx={Math.max(0, n("rx"))} ry={Math.max(0, n("ry"))} {...paint} />;
    case "Path": {
      const d = safePathData(str(node.props, "d", ""));
      return d ? <Path key={node.id} d={nearNumbers(d, reach)} {...paint} /> : null;
    }
    case "Polyline":
    case "Polygon": {
      const raw = node.props.points;
      const list = Array.isArray(raw)
        ? raw.slice(0, MOST_POINTS).flatMap((p) => (Array.isArray(p) && p.length >= 2 && typeof p[0] === "number" && typeof p[1] === "number" ? [`${near(p[0], reach)},${near(p[1], reach)}`] : [])).join(" ")
        : typeof raw === "string" && /^[\d.,\s\-eE]*$/.test(raw)
          ? nearNumbers(raw.slice(0, 20000), reach)
          : "";
      if (!list) return null;
      return open ? <Polyline key={node.id} points={list} {...paint} /> : <Polygon key={node.id} points={list} {...paint} />;
    }
    default:
      // A wrapper the drawing does not know: its shapes still draw.
      return <G key={node.id}>{shapes(node.children, pen, reach)}</G>;
  }
}

/** Shapes outside a `Drawing` draw nothing (they have no units to live in). */
export const Shape = () => null;
