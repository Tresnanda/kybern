// What stands on a `Frame`'s canvas, drawn with the style its author wrote. What a style may say is the shared `frame.ts`; here it
// becomes React Native's own flexbox, gradients, shadows and text, in canvas px: the canvas is scaled as a whole around it, so
// nothing here knows how large it is drawn. Where React Native and CSS part (what shrinks in a row, frosted glass on Android) the
// CSS picture is what counts, as on the desktop.
//
//   FrameNode                 one node: memoised on the node and what is handed down, so a tap redraws what changed
//   ├─ Box                    a flex box; opened, one that scrolls is a list
//   ├─ Words                  text, and runs of it in more than one style
//   └─ Mark, Picture, Photo   a catalog icon, an inline `svg`, an image
import { createContext, memo, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { PixelRatio, Platform, Pressable, View, type ImageStyle, type TextStyle, type ViewStyle } from "react-native";
import { BlurView } from "expo-blur";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedScrollHandler, useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { SvgXml } from "react-native-svg";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { colorText, lightness, readColor } from "../../../../../packages/kybern-client/src/ui/frameColor.ts";
import { frameInk, frameRows, frameSize, frameStyle, groundOf, inkLine, innerSize, paintOrder, rowWidths, trackWidths, type FrameInk, type FrameLayer, type FrameSize, type FrameStyle } from "../../../../../packages/kybern-client/src/ui/frame.ts";
import type { FrameInkLayer } from "../../../../../packages/kybern-client/src/ui/frameParts.ts";
import { uiImageAccess } from "../../../../../packages/kybern-client/src/ui/images.ts";
import { threadImageSource } from "../../state/machineRequests";
import { AuthedImage } from "../../ui/AuthedImage";
import { INTER } from "../../ui/fontFamily";
import { Icon } from "../../ui/primitives";
import { Text } from "../../ui/Text";
import { MONO } from "../../ui/theme";
import { useKept, useUi, Width } from "./context";
import { frostless, scrolls, type FrameLimits } from "./frameFit";
import { besideWords, itemsOf, piecesOf, rowFloors, trimmed, wholePixels, wordsIn, type Item, type Piece } from "./frameText";
import { UiNodeView } from "./Node";
import { useSend } from "./optimistic";
import { str } from "./props";
import { iconName } from "./text";

export interface CanvasContext {
  /** In the viewer what scrolls, scrolls. In the reply a canvas is still, so a drag that starts on it moves the conversation. */
  opened: boolean;
  limits: FrameLimits;
  /** How far the list under the finger is scrolled, -1 for none: the viewer's own drags read it. */
  held?: SharedValue<number>;
  /** How far each list is scrolled, by node: the canvas in the reply shows it where the viewer left it. */
  lists: Map<string, SharedValue<number>>;
}
export const Canvas = createContext<CanvasContext>({ opened: false, limits: { without: new Set(), raster: new Map() }, lists: new Map() });

const android = Platform.OS === "android";
const COVER = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;

interface Place {
  ink: FrameInk;
  /** The room inside the parent, in canvas px. */
  room: FrameSize;
  /** The nearest solid colour underneath. */
  ground: string;
  /** The parent sets its children side by side. */
  row?: boolean;
  /** The parent does not stretch them. */
  fit?: boolean;
  /** The canvas's only box, or a grid's cell: it reaches the bottom edge. */
  fills?: boolean;
  /** The only child of a column that takes the room left over. */
  lone?: boolean;
  /** The width its row gives it, where that is known. */
  given?: number;
  /** Its row makes it no narrower than this. */
  floor?: number;
}

export function FrameChildren({ nodes, style, ink, inner, ground, fills }: { nodes: readonly UiNode[]; style: FrameStyle; ink: FrameInk; inner: FrameSize; ground: string; fills?: boolean }) {
  const items = useMemo(() => paintOrder(itemsOf(nodes, style.row || !!style.columns), (item) => item.style), [nodes, style]);
  if (style.columns) return <GridRows items={items} style={style} ink={ink} inner={inner} ground={ground} />;
  const place: Place = { ink, room: inner, ground, row: style.row, fit: !style.row && (style.box.alignItems ?? "stretch") !== "stretch", ...(fills ? { fills } : {}) };
  const flows = items.filter((item) => item.style?.box.position !== "absolute");
  const inRow = style.row && !style.box.flexWrap, gap = Number(style.box.columnGap ?? 0);
  const widths = inRow ? rowWidths(flows.map((item) => item.style), inner.width, gap) : null;
  const floors = inRow ? rowFloors(flows, ink, inner.width, gap) : null;
  const takers = style.row ? [] : flows.filter((item) => Number(item.style?.box.flexGrow ?? 0) > 0);
  return (
    <>
      {items.map((item) => {
        const at = flows.indexOf(item), lone = takers.length === 1 && takers[0] === item, given = widths?.[at], floor = floors?.[at];
        return <Child key={item.key} item={item} place={lone || given !== undefined || floor !== undefined ? { ...place, lone, given, floor } : place} />;
      })}
    </>
  );
}

const Child = ({ item, place }: { item: Item; place: Place }) => (item.run ? <Run nodes={item.nodes} {...place} /> : <FrameNode node={item.nodes[0]!} {...place} />);

/** A grid as rows of cells, as on the desktop: neither has CSS's. */
function GridRows({ items, style, ink, inner, ground }: { items: readonly Item[]; style: FrameStyle; ink: FrameInk; inner: FrameSize; ground: string }) {
  const gap = Number(style.box.columnGap ?? 0);
  const floating = (item: Item) => item.style?.box.position === "absolute";
  const { tracks, rows } = frameRows(style.columns!, items.filter((item) => !floating(item)).map((item) => ({ item, span: item.style?.span ?? 1 })), inner.width, gap);
  const widths = trackWidths(tracks, inner.width, gap);
  const align = (style.box.alignItems ?? "stretch") as ViewStyle["alignItems"];
  const middle = style.box.justifyContent === "center";
  return (
    <>
      {rows.map((row, r) => (
        <View key={row[0]!.item.key} style={{ flexDirection: "row", columnGap: gap, alignItems: align, ...(inner.height !== undefined && rows.length === 1 ? { flexGrow: 1 } : {}) }}>
          {row.map(({ item, from, span }) => {
            const mine = tracks.slice(from, from + span), wide = widths && widths.slice(from, from + span).reduce((a, b) => a + b, gap * (span - 1));
            const fr = mine.reduce((sum, t) => sum + ("fr" in t ? t.fr : 0), 0);
            const cell: ViewStyle = wide !== null ? { width: wide } : mine.some((t) => "auto" in t) ? {} : "px" in mine[0]! ? { width: mine[0]!.px } : { flexGrow: fr || 1, flexShrink: 1, flexBasis: 0 };
            return (
              <View key={item.key} style={{ minWidth: 0, ...cell, ...(middle ? { alignItems: "center" } : {}) }}>
                <Child item={item} place={{ ink, ground, room: wide !== null ? { width: wide } : {}, fit: middle, fills: align === "stretch" }} />
              </View>
            );
          })}
          {/* An unfinished last row keeps its columns. */}
          {!widths && r === rows.length - 1 ? tracks.slice(row.reduce((sum, c) => sum + c.span, 0)).map((t, i) => <View key={`rest-${i}`} style={"fr" in t ? { flexGrow: t.fr, flexBasis: 0 } : { width: "px" in t ? t.px : 0 }} />) : null}
        </View>
      ))}
      {items.filter(floating).map((item) => (
        <Child key={item.key} item={item} place={{ ink, ground, room: inner }} />
      ))}
    </>
  );
}

export const FrameNode = memo(
  function FrameNode({ node, ...place }: { node: UiNode } & Place) {
    if (node.kind === "text") return <Run nodes={[node]} {...place} />;
    if (node.kind === "error") return <UiNodeView node={node} />;
    const style = frameStyle(node.props.style);
    if (style.box.display === "none") return null;
    switch (node.type) {
      case "FrameBox":
        return <Box node={node} style={style} {...place} />;
      case "FrameText":
        return <Words node={node} style={style} {...place} />;
      case "FrameIcon":
        return <Mark node={node} style={style} {...place} />;
      case "FrameSvg":
        return <Picture node={node} style={style} {...place} />;
      case "FrameImage":
        return <Photo node={node} style={style} {...place} />;
      default:
        // A catalog part (a chart, a slider) keeps its own look.
        return (
          <View style={{ minWidth: 0, ...(place.row ? { flexGrow: 1, flexBasis: 0 } : {}) }}>
            <Width value={place.given ?? place.room.width ?? place.room.loose ?? place.room.under ?? 320}>
              <UiNodeView node={node} />
            </Width>
          </View>
        );
    }
  },
  (a, b) =>
    a.node === b.node && a.ink === b.ink && a.ground === b.ground && a.row === b.row && a.fit === b.fit && a.fills === b.fills && a.lone === b.lone && a.given === b.given && a.floor === b.floor &&
    a.room.width === b.room.width && a.room.height === b.room.height && a.room.loose === b.room.loose && a.room.under === b.room.under,
);

type PartProps = { node: UiElement; style: FrameStyle } & Place;

// ---- Boxes ---------------------------------------------------------------------------------------------------------------

/** The box in its parent, as CSS would lay it: everything but its paint. */
function boxStyle(node: UiElement, style: FrameStyle, { row, lone, fills, floor }: Place): ViewStyle {
  const { overflow, overflowX, overflowY, ...box } = style.box;
  const { push, place, move } = style;
  const out: Record<string, unknown> = { ...box };
  const clips = overflow ?? overflowX ?? overflowY;
  if (clips) out.overflow = "hidden";
  if (box.position === "absolute") {
    // A share of the parent as an offset; `left: 50%` with `translateX(-50%)` is the middle.
    for (const side of ["left", "right", "top", "bottom"] as const) if (place?.[side] !== undefined) out[side] = place[side];
  } else {
    if (push?.left) out.marginLeft = "auto";
    if (push?.right) out.marginRight = "auto";
    if (push?.top) out.marginTop = "auto";
    if (push?.bottom) out.marginBottom = "auto";
    const grows = Number(box.flexGrow ?? 0) > 0;
    if (row) {
      // CSS shrinks what stands in a row, but no narrower than its longest word, and never a disc into a pill.
      const disc = typeof box.width === "number" && typeof box.height === "number";
      out.flexShrink = box.flexShrink ?? (disc ? 0 : 1);
      if (floor && out.flexShrink !== 0 && !clips) out.minWidth = Math.max(floor, Number(box.minWidth ?? 0));
    } else if (grows && box.flexBasis === 0 && !clips && lone) {
      // Down a column it fills the room that is left, and is never shorter than what it holds.
      out.flexBasis = "auto";
      out.flexShrink = 0;
    } else out.flexShrink = clips || grows ? box.flexShrink ?? (grows ? 1 : 0) : 0;
    if (fills && box.height === undefined && box.aspectRatio === undefined) out.flexGrow ??= 1;
  }
  const turn: unknown[] = [];
  if (place?.middleX) turn.push({ translateX: "-50%" });
  if (place?.middleY) turn.push({ translateY: "-50%" });
  if (move?.x) turn.push({ translateX: move.x });
  if (move?.y) turn.push({ translateY: move.y });
  if (move && move.scale !== 1) turn.push({ scale: move.scale });
  if (move?.rotate) turn.push({ rotate: `${move.rotate}deg` });
  if (turn.length) out.transform = turn;
  return out as ViewStyle;
}

const at = (v: string | number) => (typeof v === "number" ? `${v}px` : v);
function gradient(layer: FrameLayer): string {
  const stops = layer.stops.map((s) => `${colorText(s.color)} ${Math.round(s.at * 1e4) / 100}%`).join(", ");
  if (layer.kind === "linear") return `linear-gradient(${layer.angle}deg, ${stops})`;
  const round = layer.circle && (layer.rx === undefined || typeof layer.rx === "number");
  const radii = layer.rx === undefined ? "farthest-corner" : round ? at(layer.rx) : `${at(layer.rx)} ${at(layer.ry ?? layer.rx)}`;
  return `radial-gradient(${round ? "circle" : "ellipse"} ${radii} at ${at(layer.x)} ${at(layer.y)}, ${stops})`;
}
/** Gradients, the one on top first, as CSS names them. */
export const layersOf = ({ layers }: FrameStyle): ViewStyle => (layers.length ? { backgroundImage: [...layers].reverse().map(gradient).join(", ") } : {});
const fillStyle = (style: FrameStyle): ViewStyle => ({ ...(style.fill ? { backgroundColor: style.fill } : {}), ...layersOf(style) });
function edgeStyle(style: FrameStyle, plain: boolean): ViewStyle {
  const shadows = [
    ...style.rings.map((r) => ({ offsetX: 0, offsetY: 0, blurRadius: 0, spreadDistance: r.to, color: r.color })),
    ...[...style.shadows].reverse().filter((s) => !plain || !s.blur).map((s) => ({ offsetX: s.x, offsetY: s.y, blurRadius: s.blur, spreadDistance: s.spread, color: s.color, ...(s.inset ? { inset: true } : {}) })),
  ];
  return {
    ...(shadows.length ? { boxShadow: shadows } : {}),
    ...(style.outline ? { outlineWidth: style.outline.width, outlineColor: style.outline.color, outlineOffset: style.outline.offset, outlineStyle: "solid" } : {}),
  };
}

const RADII = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius"] as const;
/** Frosted glass under a box's children: the system's blur with the box's own tint over it. Only iOS has a cheap one. */
function Glass({ style }: { style: FrameStyle }) {
  const corners = Object.fromEntries(RADII.flatMap((key) => (style.box[key] ? [[key, Math.max(0, Number(style.box[key]) - Number(style.box.borderTopWidth ?? 0))]] : [])));
  const light = lightness(readColor(groundOf(style) ?? style.fill) ?? [255, 255, 255, 1]) > 0.5;
  return (
    <View pointerEvents="none" style={{ ...COVER, ...corners, overflow: "hidden" }}>
      <BlurView tint={light ? "systemUltraThinMaterialLight" : "systemUltraThinMaterialDark"} intensity={Math.min(100, 12 + style.backdrop!.blur * 2.5)} style={COVER} />
      <View style={{ ...COVER, ...fillStyle(style) }} />
    </View>
  );
}
const frosted = (style: FrameStyle) => !!style.backdrop && style.backdrop.blur > 0;

/** The states a style may name: colours and opacity, which cost no layout. */
function pressed(raw: unknown): ViewStyle {
  const s = raw ? frameStyle(raw) : null;
  const out: ViewStyle = {
    ...(s?.fill ? { backgroundColor: s.fill } : {}),
    ...(typeof s?.box.opacity === "number" ? { opacity: s.box.opacity } : {}),
    ...(typeof s?.box.borderColor === "string" ? { borderColor: s.box.borderColor } : {}),
  };
  return Object.keys(out).length ? out : { opacity: 0.75 };
}

/** A tap on a part, or null where it does nothing: such a tap is the canvas's, and opens it. */
function useTap(node: UiElement): (() => void) | null {
  const send = useSend(node, "onClick");
  return node.props.onClick ? () => void send(...(node.props.send === undefined ? [] : [node.props.send as boolean])) : null;
}

/** The view of a part: plain, or one to press. */
function Shell({ node, style, children }: { node: UiElement; style: ViewStyle; children: ReactNode }) {
  const tap = useTap(node);
  const isSwitch = node.props.role === "switch";
  if (!tap) return <View style={style}>{children}</View>;
  return (
    <Pressable
      accessibilityRole={isSwitch ? "switch" : "button"}
      accessibilityLabel={str(node.props, "label") ?? (wordsIn(node.children).slice(0, 80) || undefined)}
      {...(isSwitch ? { accessibilityState: { checked: node.props.on === true } } : {})}
      onPress={tap}
      style={({ pressed: down }) => (down ? [style, pressed(node.props.press)] : style)}
    >
      {children}
    </Pressable>
  );
}

const SIDES = ["Top", "Right", "Bottom", "Left"] as const;
/** React Native dashes a border only when all four sides are alike; a dashed line along one side is a slice of such a box
 *  (with a hair of a corner, or Android forgets the dashes). */
const dashedSides = ({ box }: FrameStyle) => (box.borderStyle === "dashed" && SIDES.some((side) => box[`border${side}Width`] !== box.borderTopWidth) ? SIDES.filter((side) => Number(box[`border${side}Width`] ?? 0) > 0) : []);
function Dashes({ style, sides }: { style: FrameStyle; sides: readonly (typeof SIDES)[number][] }) {
  return (
    <>
      {sides.map((side) => {
        const w = Number(style.box[`border${side}Width`]), edge = side.toLowerCase() as "top", flat = side === "Top" || side === "Bottom";
        return (
          <View key={side} pointerEvents="none" style={{ ...COVER, ...(flat ? { [side === "Top" ? "bottom" : "top"]: undefined, height: w } : { [side === "Left" ? "right" : "left"]: undefined, width: w }), [edge]: -w, overflow: "hidden" }}>
            <View style={{ position: "absolute", [edge]: 0, ...(flat ? { left: -w, right: -w, height: w * 8 } : { top: -w, bottom: -w, width: w * 8 }), borderWidth: w, borderRadius: w, borderStyle: "dashed", borderColor: String(style.box.borderColor) }} />
          </View>
        );
      })}
    </>
  );
}

/** What a list keeps for its frame; the rest lays out what it holds. */
const INSIDE = ["flexDirection", "flexWrap", "alignItems", "justifyContent", "rowGap", "columnGap", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;

function Box({ node, style, ...place }: PartProps) {
  const { opened, limits } = useContext(Canvas);
  const { ink: above, room, row, fit, fills, given } = place;
  const ink = frameInk(above, style);
  const size = frameSize(style, room, !!row, !fit, given);
  if (fills && size.height === undefined && room.height !== undefined) size.height = room.height;
  const inner = innerSize(style, size);
  const glass = frosted(style), ground = groundOf(style) ?? place.ground;
  const without = limits.without.has(node.id);
  const own: ViewStyle = { flexDirection: style.row ? "row" : "column", ...boxStyle(node, style, place), ...edgeStyle(style, without), ...(!glass ? fillStyle(style) : android ? { backgroundColor: frostless(style.fill, place.ground, ink.color) } : {}) };
  const along = without ? null : scrolls(style);
  const children = <FrameChildren nodes={node.children} style={style} ink={ink} inner={inner} ground={ground} />;
  if (along) {
    // Only a list that is given a height fills it: Yoga would stretch any other to all the room around it.
    const full = style.box.height !== undefined || (!row && Number(style.box.flexGrow ?? 0) > 0);
    const inside: Record<string, unknown> = full ? { flexGrow: 1 } : {}, frame: Record<string, unknown> = { ...own };
    for (const key of INSIDE) {
      if (frame[key] !== undefined) inside[key] = frame[key];
      delete frame[key];
    }
    return (
      <Shell node={node} style={frame as ViewStyle}>
        {glass && !android ? <Glass style={style} /> : null}
        {opened ? (
          <Scroller id={node.id} across={along === "x"} full={full} style={inside as ViewStyle}>
            {children}
          </Scroller>
        ) : (
          <Still id={node.id} across={along === "x"} full={full} style={inside as ViewStyle}>
            {children}
          </Still>
        )}
      </Shell>
    );
  }
  const dashes = dashedSides(style);
  if (dashes.length) Object.assign(own, { borderColor: "transparent", borderStyle: "solid" });
  return (
    <Shell node={node} style={own}>
      {glass && !android ? <Glass style={style} /> : null}
      {dashes.length ? <Dashes style={style} sides={dashes} /> : null}
      {children}
    </Shell>
  );
}

type ListProps = { id: string; across: boolean; full: boolean; style: ViewStyle; children: ReactNode };
/** A list on the canvas in the reply: it does not scroll there. */
function Still({ id, across, style, children }: ListProps) {
  const { lists } = useContext(Canvas);
  const offset = useSharedValue(0);
  useLayoutEffect(() => {
    lists.set(id, offset);
  }, [lists, id, offset]);
  const moved = useAnimatedStyle(() => ({ transform: [across ? { translateX: -offset.get() } : { translateY: -offset.get() }] }));
  // Along its way it is as long as what it holds, as in the list it stands for.
  return <Animated.View style={[style, across ? { alignSelf: "flex-start", minWidth: "100%", flexShrink: 0 } : { flexShrink: 0 }, moved]}>{children}</Animated.View>;
}

/** A list on an opened canvas. It says how far it is scrolled when a finger lands on it, so pulling down at its top closes the viewer. */
function Scroller({ id, across, full, style, children }: ListProps) {
  const { held, lists } = useContext(Canvas);
  const own = useSharedValue(0);
  const offset = lists.get(id) ?? own;
  const start = useMemo(() => offset.get(), []);
  const onScroll = useAnimatedScrollHandler((event) => {
    offset.set(across ? event.contentOffset.x : event.contentOffset.y);
  });
  const native = useMemo(
    () =>
      Gesture.Native().onTouchesDown(() => {
        "worklet";
        held?.set(across ? 0 : Math.max(0, offset.get()));
      }),
    [held, offset, across],
  );
  return (
    <GestureDetector gesture={native}>
      <Animated.ScrollView horizontal={across} nestedScrollEnabled bounces={false} overScrollMode="never" showsVerticalScrollIndicator={false} showsHorizontalScrollIndicator={false} contentOffset={across ? { x: start, y: 0 } : { x: 0, y: start }} onScroll={onScroll} scrollEventThrottle={16} style={{ flexGrow: full ? 1 : 0 }} contentContainerStyle={style}>
        {children}
      </Animated.ScrollView>
    </GestureDetector>
  );
}

// ---- Words ---------------------------------------------------------------------------------------------------------------

const FAMILY = { mono: MONO, serif: android ? "serif" : "ui-serif" } as const;
/** The canvas scales as one picture, so its words do not follow the reader's text size; the caption under it does. */
function textStyle(ink: FrameInk): TextStyle {
  const { size, spacing } = android ? wholePixels(ink.size, PixelRatio.get()) : { size: ink.size, spacing: 0 };
  const weight = Math.min(900, Math.max(100, Math.round(ink.weight / 100) * 100));
  const sans = android ? { fontFamily: INTER[weight <= 400 ? 400 : weight >= 700 ? 700 : (weight as 500 | 600)], fontWeight: "normal" as const } : { fontWeight: String(weight) as TextStyle["fontWeight"] };
  return {
    color: ink.color, fontSize: size, lineHeight: inkLine(ink), textAlign: ink.align, letterSpacing: ink.spacing + spacing,
    ...(ink.family === "sans" ? sans : { fontFamily: FAMILY[ink.family], fontWeight: String(weight) as TextStyle["fontWeight"] }),
    ...(ink.italic ? { fontStyle: "italic" as const } : {}),
    ...(ink.underline ? { textDecorationLine: "underline" as const } : ink.line_through ? { textDecorationLine: "line-through" as const } : {}),
  };
}
/**
 * Android may draw a view one pixel narrower than its words were measured, by where it lands on the screen's grid; the last
 * word then wraps onto a line nobody left room for. A sliver after the words takes the loss.
 */
export const spare = (style: ViewStyle): ViewStyle => {
  const right = style.paddingRight ?? style.paddingHorizontal ?? style.padding ?? 0;
  return android && typeof right === "number" ? { paddingRight: right + 0.75 / PixelRatio.get() } : {};
};
const FIXED = { allowFontScaling: false, textBreakStrategy: "simple", lineBreakStrategyIOS: "none" } as const;

function Run({ nodes, ink, room, ground, row, style, extra }: { nodes: readonly UiNode[]; style?: FrameStyle; /** Set when the text is itself the part in the flow. */ extra?: ViewStyle } & Place) {
  const pieces = useMemo(() => trimmed(piecesOf(nodes, ink)), [nodes, ink]);
  if (!pieces.length || pieces.every((p) => "text" in p && !p.text)) return null;
  const lines = style?.clamp ?? (style?.ellipsis || ink.nowrap ? 1 : undefined);
  const flow = extra ?? (row ? besideWords(nodes, ink, room) : { flexShrink: 0 });
  const only = pieces.length === 1 ? pieces[0]! : null;
  return (
    <Text {...FIXED} {...(lines ? { numberOfLines: lines, ellipsizeMode: style?.ellipsis || style?.clamp ? ("tail" as const) : ("clip" as const) } : {})} style={[textStyle(only ? only.ink : ink), flow as TextStyle, spare(flow)]}>
      {only && "text" in only && !only.press ? only.text : pieces.map((piece) => <Span key={piece.key} piece={piece} within={ink} room={room} ground={ground} />)}
    </Text>
  );
}

function Span({ piece, within, room, ground }: { piece: Piece; within: FrameInk; room: FrameSize; ground: string }) {
  if ("node" in piece) return <FrameNode node={piece.node} ink={piece.ink} room={{ loose: room.width ?? room.loose ?? room.under ?? 390 }} ground={ground} row />;
  if (piece.press) return <TapSpan node={piece.press} style={textStyle(piece.ink)}>{piece.text}</TapSpan>;
  return piece.ink === within ? <>{piece.text}</> : <Text style={textStyle(piece.ink)}>{piece.text}</Text>;
}
function TapSpan({ node, style, children }: { node: UiElement; style: TextStyle; children: string }) {
  const tap = useTap(node);
  return (
    <Text accessibilityRole="link" onPress={tap ?? undefined} style={style}>
      {children}
    </Text>
  );
}

/** Style keys a text in the flow can carry itself; anything else (a fill, padding, a height) needs a box around it. */
const LIGHT = /^(margin|flex|alignSelf$|width$|minWidth$|maxWidth$|opacity$|position$|top$|right$|bottom$|left$)/;
function Words({ node, style, ...place }: PartProps) {
  const { limits } = useContext(Canvas);
  const { ink: above, room, row, fit, given } = place;
  const ink = frameInk(above, style);
  const inner = innerSize(style, frameSize(style, room, !!row, !fit, given));
  const box = boxStyle(node, style, place);
  const beside = row && !style.ellipsis && !style.clamp && style.box.flexBasis === undefined && style.box.width === undefined ? besideWords(node.children, ink, room) : row ? { minWidth: 0 } : null;
  Object.assign(box, beside);
  const glass = frosted(style);
  const bare = !node.props.onClick && !style.fill && !style.layers.length && !style.shadows.length && !style.rings.length && !style.outline && !glass && !style.flex && !style.columns && Object.keys(style.box).every((key) => LIGHT.test(key) || (key === "overflow" && !!(style.ellipsis || style.clamp)));
  if (bare) {
    delete box.overflow;
    return <Run nodes={node.children} {...place} ink={ink} room={inner} row={false} style={style} extra={box} />;
  }
  const dashes = dashedSides(style);
  if (dashes.length) Object.assign(box, { borderColor: "transparent", borderStyle: "solid" });
  return (
    <Shell node={node} style={{ flexDirection: style.row ? "row" : "column", ...box, ...edgeStyle(style, limits.without.has(node.id)), ...(!glass ? fillStyle(style) : android ? { backgroundColor: frostless(style.fill, place.ground, ink.color) } : {}) }}>
      {glass && !android ? <Glass style={style} /> : null}
      {dashes.length ? <Dashes style={style} sides={dashes} /> : null}
      <Run nodes={node.children} ink={ink} room={inner} ground={groundOf(style) ?? place.ground} row={style.row} style={style} />
    </Shell>
  );
}

// ---- Icons, pictures, images ---------------------------------------------------------------------------------------------

function Mark({ node, style, ...place }: PartProps) {
  const name = iconName(str(node.props, "name"));
  if (!name) return null;
  const { width = 20 } = frameSize(style, place.room, !!place.row);
  return (
    <Shell node={node} style={{ alignItems: "center", justifyContent: "center", ...boxStyle(node, style, place) }}>
      <Icon name={name} size={width} color={style.ink?.color ?? place.ink.color} />
    </Shell>
  );
}

const EMPTY: readonly FrameInkLayer[] = [];
/** An inline `svg`: the shared reader left numbers and `#000` in it, and each layer's colour takes the black's place. */
function Picture({ node, style, ...place }: PartProps) {
  const { limits } = useContext(Canvas);
  const { width = 24, height = 24 } = frameSize(style, place.room, !!place.row);
  const layers = Array.isArray(node.props.layers) ? (node.props.layers as unknown as readonly FrameInkLayer[]) : EMPTY;
  const view = str(node.props, "view", "0 0 24 24"), plain = style.ink?.color ?? place.ink.color;
  const share = limits.raster.get(node.id) ?? 1;
  const xml = useMemo(() => `<svg viewBox="${view}">${layers.map((l) => l.body.replace(/"#000"/g, `"${l.color ?? plain}"`)).join("")}</svg>`, [layers, view, plain]);
  return (
    <Shell node={node} style={{ ...boxStyle(node, style, place), width, height }}>
      {share > 0 && layers.length ? <SvgXml xml={xml} width={width * share} height={height * share} style={share < 1 ? { transform: [{ scale: 1 / share }], transformOrigin: "0 0" } : undefined} onError={ignore} /> : null}
    </Shell>
  );
}
const ignore = () => {};

function Photo({ node, style, ...place }: PartProps) {
  const { limits } = useContext(Canvas);
  const { width = 160, height } = frameSize(style, place.room, !!place.row, true, place.given);
  const src = str(node.props, "src"), alt = str(node.props, "label", "");
  const box = boxStyle(node, style, place);
  const tall: ViewStyle = typeof box.height === "string" ? { height: box.height } : height !== undefined ? { height } : { aspectRatio: 4 / 3 };
  delete box.aspectRatio;
  return (
    <Shell node={node} style={{ backgroundColor: "rgba(127, 127, 127, 0.18)", ...box, width: typeof box.width === "string" ? box.width : width, ...tall, overflow: "hidden", ...edgeStyle(style, limits.without.has(node.id)), ...fillStyle(style) }}>
      {src && !limits.without.has(node.id) ? <Shown src={src} alt={alt} fit={style.fit ?? "cover"} /> : null}
    </Shell>
  );
}

/** The picture in its box, by the rules every picture in a block loads by; nothing but the box's ground while it loads or when it cannot. */
function Shown({ src, alt, fit }: { src: string; alt: string; fit: "cover" | "contain" }) {
  const { threadId, source, interactive, picture } = useUi();
  const [allowed, allow] = useKept(`load:${src}`, () => false);
  const [failed, setFailed] = useState(false);
  const access = uiImageAccess(src, source());
  if (access.kind === "refused" || failed) return null;
  if (access.kind === "ask" && !allowed)
    return (
      <Pressable accessibilityRole="button" accessibilityLabel={`Load ${alt || "picture"} from ${access.host}`} disabled={!interactive} onPress={() => allow(true)} style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 8 }}>
        <Text {...FIXED} numberOfLines={2} style={{ fontSize: 13, lineHeight: 18, textAlign: "center", color: "rgba(127, 127, 127, 1)" }}>{`Load from ${access.host}`}</Text>
      </Pressable>
    );
  const local = picture?.(src);
  const from = local ? { uri: local } : /^https:\/\//i.test(src) ? { uri: src } : threadId ? threadImageSource(threadId, src.replace(/^\.\//, "")) : undefined;
  if (!from) return null;
  const props = { accessible: !!alt, accessibilityLabel: alt || undefined, accessibilityIgnoresInvertColors: true, resizeMode: fit, resizeMethod: "resize" as const, onError: () => setFailed(true), style: { width: "100%", height: "100%" } as ImageStyle };
  return <AuthedImage source={from} {...props} />;
}
