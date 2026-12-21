// `Drawing`: a small SVG subset (Line, Rect, Circle, Ellipse, Path, Polyline, Polygon, Label, Group) in its own units,
// scaled to the block's width with react-native-svg. Colours are ink and tone words: `tone` strokes, `fill` fills,
// `width` is the stroke in screen points (it stays that thick whatever the scale), `dash` dashes it. Path data and
// transforms pass only when they are numbers and SVG commands.
import { memo, useState, type ReactNode } from "react";
import { View } from "react-native";
import Svg, { Circle, Ellipse, G, Line, Path, Polygon, Polyline, Rect, Text as SvgText } from "react-native-svg";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { useTheme, type Colors } from "../../ui/theme";
import { inkColor, INKS, type UiInk } from "./context";
import { safePathData, safeTransform } from "./geometry";
import { bool, num, oneOf, str, textOf } from "./props";

const LABEL_SIZE = { sm: 12, md: 14, lg: 16 } as const;
/** A square drawing in a phone-wide reply would fill the screen: it stops growing at this height. */
const MAX_HEIGHT = 320;

export const Drawing = memo(function Drawing({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const [box, setBox] = useState(0);
  const units = { width: Math.max(1, num(node.props, "width", 320)), height: Math.max(1, num(node.props, "height", 200)) };
  // Never past twice its own size (a small dial stays small).
  const scale = box > 0 ? Math.min(box / units.width, 2, MAX_HEIGHT / units.height) : 1;
  const w = units.width * scale;
  const h = units.height * scale;
  return (
    <View onLayout={(e) => setBox(Math.round(e.nativeEvent.layout.width))} accessibilityRole="image" accessibilityLabel={str(node.props, "label") ?? str(node.props, "alt", "Drawing")} style={{ alignItems: "center", minWidth: 0 }}>
      {box > 0 ? (
        <Svg width={w} height={h} viewBox={`0 0 ${units.width} ${units.height}`}>
          {shapes(node.children, colors, scale)}
        </Svg>
      ) : null}
    </View>
  );
});

function shapes(nodes: readonly UiNode[], colors: Colors, scale: number): ReactNode[] {
  const out: ReactNode[] = [];
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    const shape = shape_(node, colors, scale);
    if (shape) out.push(shape);
  }
  return out;
}

function shape_(node: UiElement, colors: Colors, scale: number): ReactNode {
  const n = (key: string, fallback = 0) => num(node.props, key, fallback);
  if (node.type === "Group") {
    const transform = safeTransform(str(node.props, "transform", ""));
    return (
      <G key={node.id} {...(transform ? { transform } : {})}>
        {shapes(node.children, colors, scale)}
      </G>
    );
  }
  if (node.type === "Label" || node.type === "Text") {
    const anchor = oneOf(node.props, "anchor", ["start", "middle", "end"], "start");
    const size = LABEL_SIZE[oneOf(node.props, "size", ["sm", "md", "lg"], "sm")] / scale;
    return (
      <SvgText key={node.id} x={n("x")} y={n("y")} fontSize={size} textAnchor={anchor} fill={inkColor(colors, oneOf<UiInk>(node.props, "tone", INKS, "ink"))}>
        {textOf(node.children).trim() || str(node.props, "text", "")}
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
    fill: fillWord ? inkColor(colors, fillWord) : "none",
    ...(strokeWord && points > 0
      ? {
          stroke: inkColor(colors, strokeWord),
          strokeWidth: Math.max(1.5, points * 1.5) / scale,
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
      return d ? <Path key={node.id} d={d} {...paint} /> : null;
    }
    case "Polyline":
    case "Polygon": {
      const raw = node.props.points;
      const list = Array.isArray(raw)
        ? raw.flatMap((p) => (Array.isArray(p) && p.length >= 2 && typeof p[0] === "number" && typeof p[1] === "number" ? [`${p[0]},${p[1]}`] : [])).join(" ")
        : typeof raw === "string" && /^[\d.,\s\-eE]*$/.test(raw)
          ? raw
          : "";
      if (!list) return null;
      return open ? <Polyline key={node.id} points={list} {...paint} /> : <Polygon key={node.id} points={list} {...paint} />;
    }
    default:
      // A wrapper the drawing does not know: its shapes still draw.
      return <G key={node.id}>{shapes(node.children, colors, scale)}</G>;
  }
}

/** Shapes outside a `Drawing` draw nothing (they have no units to live in). */
export const Shape = () => null;
