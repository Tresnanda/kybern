// `Frame` on the phone: a mockup of an app or a page on a canvas of its own (rules: the shared `frame.ts`; its parts:
// `frameParts.tsx`; sizes: `frameFit.ts`). Kybern draws only what is around the canvas: a device's edge, the caption, the ring of
// a chosen one. Nothing on the canvas leaves it.
//
//   Frame                 one mockup, scaled to the reply; its controls work there, and a tap beside them opens it
//   ├─ Scaled → Device    the device laid out at its own size, then scaled as one picture
//   └─ FrameViewer        the same nodes over the whole screen (`frameViewer.tsx`), mounted while open
//   FrameSetView          several phones side by side: a strip that pages, or a row where they fit
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import Animated, { useReducedMotion, type SharedValue } from "react-native-reanimated";
import { SvgXml } from "react-native-svg";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { FRAME, FRAME_INK, frameCanvas, frameInk, innerSize, type FrameSize } from "../../../../../packages/kybern-client/src/ui/frame.ts";
import { CSS_EASE_OUT, DURATION } from "../../components/liquid/motion";
import { INTER } from "../../ui/fontFamily";
import { T } from "../../ui/primitives";
import { Text } from "../../ui/Text";
import { useTheme } from "../../ui/theme";
import { alpha, useKept, useWidth, Width } from "./context";
import { BAR, BEZEL, canvasGround, deviceSize, fitFrame, frameLimits, frameOf, frameSet, RING, stripStops, tallest, type FrameCanvas, type Size } from "./frameFit";
import { Canvas, FrameChildren, layersOf, type CanvasContext, spare } from "./frameParts";
import { FrameViewer, type Rect } from "./frameViewer";
import { UiNodeView, type UiComponent } from "./Node";
import { bool, num, oneOf, str } from "./props";

/** What a set tells its mockups: how tall they may stand, and whether this one is still far off the screen's edge. */
const SetContext = createContext<{ tall: number; asleep: boolean } | null>(null);

export const Frame = memo(function Frame({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const width = useWidth();
  const { height: screen } = useWindowDimensions();
  const set = useContext(SetContext);
  const canvas = useMemo(() => frameCanvas(node.props), [node.props]);
  const caption = str(node.props, "caption"), note = str(node.props, "note"), selected = bool(node.props, "selected");
  const k = fitFrame(canvas, width, set?.tall ?? tallest(screen));
  const device = deviceSize(canvas);
  const [tall, setTall] = useState(device.height ?? 0);
  const size: Size = { width: device.width, height: device.height ?? tall };
  const drawn = { width: size.width * k, height: size.height * k };
  const box = useRef<View>(null);
  const [down, setDown] = useState(false);
  const [open, setOpen] = useState(false);
  // While it is open it is over there, not here as well.
  const [lifted, setLifted] = useState(false);
  const lists = useRef<CanvasContext["lists"]>(new Map()).current;
  const reduced = useReducedMotion();
  const from = (): Rect | null => {
    const r = box.current?.getBoundingClientRect();
    return r && r.width > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  };
  const show = () => setOpen(true);
  const corner = cornerOf(canvas, k) * k;
  return (
    <View style={{ alignItems: "center", gap: 10, minWidth: 0, paddingVertical: RING }}>
      <Pressable accessible={false} onPress={show} onPressIn={() => setDown(true)} onPressOut={() => setDown(false)} pressRetentionOffset={16} style={drawn}>
        {/* A screen reader hears one way in, and reads the canvas after it: a pressable around it would hide what is on it. */}
        <Pressable accessibilityRole="button" accessibilityLabel={`Open ${caption ?? "the mockup"} at full size`} onPress={show} style={COVER} />
        <Animated.View ref={box as never} style={{ ...drawn, opacity: lifted ? 0 : 1, transform: [{ scale: down && !reduced ? 0.985 : 1 }], transitionProperty: "transform", transitionDuration: DURATION.press, transitionTimingFunction: CSS_EASE_OUT }}>
          <Scaled size={size} k={k} onTall={device.height === undefined ? setTall : undefined}>
            <Device node={node} canvas={canvas} k={k} lists={lists} asleep={set?.asleep} />
          </Scaled>
          {selected ? <View pointerEvents="none" style={{ position: "absolute", left: -RING, right: -RING, top: -RING, bottom: -RING, borderRadius: corner + RING, borderCurve: "continuous", borderWidth: 2, borderColor: colors.accent }} /> : null}
        </Animated.View>
      </Pressable>
      {caption || note ? (
        <View style={{ alignItems: "center", gap: 2, maxWidth: Math.min(width, Math.max(220, drawn.width)) }}>
          {caption ? (
            <T variant="subhead" style={{ fontWeight: "600", textAlign: "center", ...spare({}) }}>
              {caption}
            </T>
          ) : null}
          {note ? (
            <T variant="footnote" tone="secondary" style={{ textAlign: "center", ...spare({}) }}>
              {note}
            </T>
          ) : null}
        </View>
      ) : null}
      {open ? (
        <FrameViewer size={size} title={caption ?? "Mockup"} from={from} onLift={() => setLifted(true)} onClose={() => { setLifted(false); setOpen(false); }}>
          {({ k: scale, held }) => <Device node={node} canvas={canvas} k={scale} lists={lists} opened held={held} />}
        </FrameViewer>
      ) : null}
    </View>
  );
});

const COVER = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;
/** A phone's corners shrink with it; a window and a bare canvas keep theirs on the screen. In canvas px. */
const cornerOf = (canvas: FrameCanvas, k: number) => (canvas.device === "phone" ? canvas.radius + BEZEL : canvas.radius / k);

/**
 * The device at its own size, drawn at `k` of it. A canvas without a height says how tall it is before the first paint
 * (`onTall`), and again whenever what is on it changes.
 */
function Scaled({ size, k, onTall, children }: { size: Size; k: number; onTall?: (tall: number) => void; children: ReactNode }) {
  const ref = useRef<View>(null);
  useLayoutEffect(() => {
    if (!onTall) return;
    // `offsetHeight` leaves the scale out.
    const found = (ref.current as unknown as { offsetHeight?: number } | null)?.offsetHeight;
    if (found) onTall(found);
  });
  return (
    <View ref={ref} onLayout={onTall ? (e) => onTall(Math.round(e.nativeEvent.layout.height)) : undefined} style={{ position: "absolute", left: 0, top: 0, width: size.width, ...(onTall ? {} : { height: size.height }), transform: [{ scale: k }], transformOrigin: "0 0" }}>
      {children}
    </View>
  );
}

/** The device around the canvas, in canvas px. `k` only keeps its hairlines a point wide. */
function Device({ node, canvas, k, lists, opened = false, asleep = false, held }: { node: UiElement; canvas: FrameCanvas; k: number; lists: CanvasContext["lists"]; opened?: boolean; asleep?: boolean; held?: SharedValue<number> }) {
  const { colors, dark } = useTheme();
  const limits = useMemo(() => frameLimits(node, canvas), [node, canvas]);
  const context = useMemo<CanvasContext>(() => ({ opened, limits, lists, ...(held ? { held } : {}) }), [opened, limits, lists, held]);
  const line = { outlineWidth: 1 / k, outlineColor: alpha(colors.ink, dark ? 0.2 : 0.14), outlineStyle: "solid" as const };
  const corner = cornerOf(canvas, k);
  const surface = (
    <Canvas.Provider value={context}>
      <Surface node={node} canvas={canvas} corner={canvas.device === "phone" ? canvas.radius : corner} asleep={asleep} />
    </Canvas.Provider>
  );
  if (canvas.device === "phone") return <View style={{ padding: BEZEL, borderRadius: corner, borderCurve: "continuous", backgroundColor: "#050506", ...line }}>{surface}</View>;
  if (canvas.device === "none") return <View style={{ borderRadius: corner, borderCurve: "continuous", ...line }}>{surface}</View>;
  const { light } = canvasGround(node);
  return (
    <View style={{ borderRadius: corner, borderCurve: "continuous", ...line }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: BAR, paddingLeft: 14, borderTopLeftRadius: corner, borderTopRightRadius: corner, borderCurve: "continuous", backgroundColor: light ? "#ececee" : "#29292c" }}>
        {[0, 1, 2].map((i) => (
          <View key={i} style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: light ? "#c9c9cd" : "#4c4c51" }} />
        ))}
      </View>
      {surface}
    </View>
  );
}

const Surface = memo(function Surface({ node, canvas, corner, asleep }: { node: UiElement; canvas: FrameCanvas; corner: number; asleep: boolean }) {
  const { own, ground, fills, light } = useMemo(() => canvasGround(node), [node]);
  const written = frameInk(FRAME_INK, own);
  // With no colour named, words read on the ground.
  const ink = useMemo(() => (written.auto ? { ...written, color: light ? FRAME_INK.color : "rgba(245, 245, 247, 1)" } : written), [written, light]);
  const size: FrameSize = useMemo(() => ({ width: canvas.width, ...(canvas.height ? { height: canvas.height } : {}) }), [canvas]);
  const top = canvas.device === "window" ? 0 : corner;
  // Its style lays out what is on it; its place and size are the frame's.
  const inside = useMemo(() => ({ ...own, box: Object.fromEntries(Object.entries(own.box).filter(([key]) => /^(padding|rowGap|columnGap|alignItems|justifyContent|flexWrap)/.test(key))) }), [own]);
  return (
    <View collapsable={false} style={{ width: canvas.width, ...(canvas.height ? { height: canvas.height } : { maxHeight: FRAME.tallest }), overflow: "hidden", borderTopLeftRadius: top, borderTopRightRadius: top, borderBottomLeftRadius: corner, borderBottomRightRadius: corner, borderCurve: "continuous", backgroundColor: ground, ...layersOf(own) }}>
      {asleep ? null : (
        <View style={{ flexDirection: own.row ? "row" : "column", ...(canvas.height ? { flex: 1 } : {}), ...inside.box }}>
          <FrameChildren nodes={node.children} style={own} ink={ink} inner={innerSize(inside, size)} ground={ground} fills={fills} />
        </View>
      )}
      {canvas.device === "phone" && !asleep ? <Status light={light} look={oneOf(node.props, "status", ["auto", "light", "dark", "none"], "auto")} width={canvas.width} /> : null}
    </View>
  );
});

/** What every phone shows, drawn over the canvas so no mockup has to: the time and its signals above, the bar to swipe below. */
const SIGNALS = '<svg viewBox="0 0 69 12"><rect x="0" y="7" width="3" height="4" rx="1" fill="#000"/><rect x="4.7" y="5" width="3" height="6" rx="1" fill="#000"/><rect x="9.4" y="2.6" width="3" height="8.4" rx="1" fill="#000"/><rect x="14.1" y="0" width="3" height="11" rx="1" fill="#000"/><path d="M24 4.2a9.6 9.6 0 0 1 13 0M26.2 6.7a6.3 6.3 0 0 1 8.6 0M28.5 9.2a3 3 0 0 1 4 0" fill="none" stroke="#000" stroke-width="1.9" stroke-linecap="round"/><rect x="43.5" y=".5" width="22" height="10.4" rx="3.2" fill="none" stroke="#000" stroke-opacity=".45"/><rect x="45" y="2" width="19" height="7.4" rx="1.9" fill="#000"/><path d="M67 4v3.6a2 2 0 0 0 0-3.6z" fill="#000" fill-opacity=".5"/></svg>';
function Status({ light, look, width }: { light: boolean; look: string; width: number }) {
  if (look === "none") return null;
  const color = look === "light" ? "#ffffff" : look === "dark" ? "#000000" : light ? "#000000" : "#ffffff";
  const u = width / FRAME.phone.width;
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={COVER}>
      <View style={{ position: "absolute", left: 0, right: 0, top: 0, height: 54 * u, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 48 * u, paddingRight: 30 * u, paddingTop: 6 * u }}>
        <Text allowFontScaling={false} style={{ color, fontSize: 17 * u, lineHeight: 22 * u, ...(Platform.OS === "android" ? { fontFamily: INTER[600], fontWeight: "normal" } : { fontWeight: "600" }) }}>
          9:41
        </Text>
        <SvgXml xml={SIGNALS.replace(/#000/g, color)} width={69 * u} height={12 * u} />
      </View>
      <View style={{ position: "absolute", left: (width - 136 * u) / 2, bottom: 8 * u, width: 136 * u, height: 5 * u, borderRadius: 3 * u, backgroundColor: color, opacity: 0.85 }} />
    </View>
  );
}

// ---- Several ---------------------------------------------------------------------------------------------------------------

const cellsOf = (node: UiElement) => node.children.filter((child) => child.kind !== "text" || child.text.trim());

/** A row or grid whose every cell is about one mockup is a set of them; any other is drawn by `Other`. */
export function setOfFrames(Other: UiComponent): UiComponent {
  return memo(function FramesOr({ node }: { node: UiElement }) {
    const beside = node.type === "Grid" || str(node.props, "direction") === "row";
    const cells = useMemo(() => (beside ? cellsOf(node) : []), [node, beside]);
    const frames = useMemo(() => cells.map((cell) => frameOf(cell)), [cells]);
    // While the reply streams, a grid of several is a strip from its first phone on, so the second changes nothing.
    const coming = node.open ? Math.max(cells.length, node.type === "Grid" ? Math.min(3, Math.round(num(node.props, "columns", 2))) : 2) : cells.length;
    return coming > 1 && frames.length > 0 && frames.every((f) => f !== null) ? <FrameSetView id={node.id} cells={cells} frames={frames as UiElement[]} count={coming} /> : <Other node={node} />;
  });
}

function FrameSetView({ id, cells, frames, count }: { id: string; cells: readonly UiNode[]; frames: readonly UiElement[]; count: number }) {
  const width = useWidth();
  const { height: screen } = useWindowDimensions();
  const layout = useMemo(() => frameSet(frames.map((f) => frameCanvas(f.props)), width, screen, count), [frames, width, screen, count]);
  const [page, keepPage] = useKept(`${id}:page`, () => 0);
  // Mockups past the next one wait until the strip comes near them.
  const [seen, setSeen] = useState(page);
  if (layout.kind === "stack")
    return (
      <View style={{ gap: 24, minWidth: 0 }}>
        {cells.map((cell) => (
          <UiNodeView key={cell.id} node={cell} />
        ))}
      </View>
    );
  const strip = layout.kind === "strip";
  const pages = cells.map((cell, i) => (
    <View key={cell.id} style={{ width: layout.page }}>
      <Width value={layout.page}>
        <SetPage tall={layout.tall} asleep={strip && i > seen + layout.whole}>
          <UiNodeView node={cell} />
        </SetPage>
      </Width>
    </View>
  ));
  if (!strip) return <View style={{ flexDirection: "row", gap: layout.gap, justifyContent: "center" }}>{pages}</View>;
  const stops = stripStops(cells.length, layout.page, layout.gap, width);
  const near = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const x = e.nativeEvent.contentOffset.x;
    return stops.reduce((best, stop, i) => (Math.abs(stop - x) < Math.abs(stops[best]! - x) ? i : best), 0);
  };
  return (
    <ScrollView
      horizontal
      nestedScrollEnabled
      directionalLockEnabled
      showsHorizontalScrollIndicator={false}
      decelerationRate="fast"
      disableIntervalMomentum
      snapToOffsets={stops}
      contentOffset={{ x: stops[Math.min(page, stops.length - 1)] ?? 0, y: 0 }}
      scrollEventThrottle={64}
      onScroll={(e) => { const at = near(e); if (at > seen) setSeen(at); }}
      onMomentumScrollEnd={(e) => keepPage(near(e))}
      contentContainerStyle={{ gap: layout.gap, alignItems: "flex-start" }}
    >
      {pages}
    </ScrollView>
  );
}
function SetPage({ tall, asleep, children }: { tall: number; asleep: boolean; children: ReactNode }) {
  return <SetContext.Provider value={useMemo(() => ({ tall, asleep }), [tall, asleep])}>{children}</SetContext.Provider>;
}
