// `Gallery` and `Image` on the phone: pictures side by side at one height, wrapped to the width there is, each with its caption;
// `compare` puts two at one scale beside each other, or one over the other behind a divider the finger drags. Where everything
// stands is the desktop's arithmetic (`packages/kybern-client/src/ui/gallery.ts`); a tap opens the app's own viewer, which slides
// through the whole gallery. A picture comes from the thread's machine, or from an `https:` address the block may load
// (`uiImageAccess`); any other waits for a tap.
import { memo, useEffect, useMemo, useState } from "react";
import { Image as NativeImage, View, type ImageSourcePropType } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { leftOut, UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { shapeOf, uiCompareLabels, uiComparePair, uiComparePairs, uiFileName, uiGalleryParts, uiGuessShape, uiPicture, uiPictureName, uiPictureRows, uiPictureSize, type UiFrame, type UiGalleryPart, type UiPicture, type UiPictureSize } from "../../../../../packages/kybern-client/src/ui/gallery.ts";
import { uiImageAccess } from "../../../../../packages/kybern-client/src/ui/images.ts";
import { SELECT } from "../../components/liquid/motion";
import { Lightbox } from "../../features/Lightbox";
import { threadImageSource } from "../../state/machineRequests";
import { AuthedImage } from "../../ui/AuthedImage";
import { Button, Icon, T, Tap } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { alpha, useKept, useTextFactor, useUi, useWidth } from "./context";
import { fingerPan, useFinger } from "./gesture";
import { textWidth } from "./metrics";
import { UiNodeView } from "./Node";
import { bool, num, oneOf } from "./props";
import { Segments } from "./segments";

const GAP = 10, ROWS = 16, SECTIONS = 24;
const CORNER = 10;
/** How many load at a time, and how long the gallery keeps its first shape for the rest. */
const LOADS = 4, HOLD_MS = 900;
/** How tall a picture that cannot be shown stands where no other says how large it would be: a line about it, not a wall. */
const GONE = 160;
type Device = "none" | "phone" | "window";
const DEVICES = ["none", "phone", "window"] as const;
const FRAME: Record<Device, UiFrame> = { none: { x: 0, y: 0 }, phone: { x: 8, y: 8 }, window: { x: 2, y: 19 } };

/** The size of each picture once loaded, so one drawn again has its room at once. */
const sizes = new Map<string, UiPictureSize>();

type State = { kind: "loading"; source: ImageSourcePropType } | { kind: "ready"; source: ImageSourcePropType } | { kind: "waiting" } | { kind: "ask"; host: string } | { kind: "failed"; again: boolean };
/** Nothing to see here until the reader acts, if ever. */
const absent = (state: State) => state.kind === "ask" || state.kind === "failed";
interface Shown {
  picture: UiPicture;
  index: number;
  state: State;
  shape: number;
  most: number | undefined;
  laid: boolean;
}
interface Acts {
  open: (index: number) => void;
  again: (index: number) => void;
  loaded: (src: string, size: UiPictureSize | null) => void;
}

export const Gallery = memo(function Gallery({ node }: { node: UiElement }) {
  const parts = useMemo(() => uiGalleryParts(node.children), [node.children]);
  return <Pictures id={node.id} parts={parts} compare={bool(node.props, "compare")} device={oneOf(node.props, "device", DEVICES, "none")} />;
});

export const Image = memo(function Image({ node }: { node: UiElement }) {
  const picture = useMemo(() => uiPicture(node), [node]);
  const parts = useMemo<UiGalleryPart[]>(() => [{ kind: "pictures", id: node.id, pictures: [picture] }], [picture]);
  // `height` without `width` is how tall to draw it.
  const height = num(node.props, "height");
  return <Pictures id={node.id} parts={parts} compare={false} device="none" tallest={height && !picture.size ? Math.max(16, Math.min(480, height)) : undefined} />;
});

/** What each picture loads from and how far it is; at most `LOADS` start at once, in order. */
function useStates(pictures: readonly UiPicture[]) {
  const { threadId, source, interactive, kept, picture: fixture } = useUi();
  const [done, setDone] = useState<Readonly<Record<string, boolean>>>({});
  const [, allow] = useState(0);
  let running = 0;
  const states = pictures.map(({ src }): State => {
    const access = uiImageAccess(src, source());
    if (access.kind === "ask" && !kept.has(`load:${src}`)) return access;
    if (access.kind === "refused" || !src) return { kind: "failed", again: false };
    const local = fixture?.(src);
    const from = local ? { uri: local } : /^https:\/\//i.test(src) ? { uri: src } : threadId ? threadImageSource(threadId, src.replace(/^\.\//, "")) : undefined;
    if (!from || done[src] === false) return { kind: "failed", again: !!from };
    if (done[src] || sizes.has(src)) return { kind: "ready", source: from };
    return running++ < LOADS ? { kind: "loading", source: from } : { kind: "waiting" };
  });
  return {
    states,
    settled: running === 0,
    again: (index: number) => {
      const src = pictures[index]?.src;
      if (!interactive || src === undefined) return;
      if (states[index]?.kind === "ask") {
        kept.set(`load:${src}`, true);
        allow((n) => n + 1);
      } else setDone(({ [src]: _, ...rest }) => rest);
    },
    loaded: (src: string, size: UiPictureSize | null) => {
      if (size) {
        if (sizes.size > 300) sizes.clear();
        sizes.set(src, size);
      }
      setDone((now) => (now[src] === !!size ? now : { ...now, [src]: !!size }));
    },
  };
}

function Pictures({ id, parts, compare, device, tallest }: { id: string; parts: readonly UiGalleryPart[]; compare: boolean; device: Device; tallest?: number }) {
  const everything = useMemo(() => parts.flatMap((part) => (part.kind === "pictures" ? part.pictures : [])), [parts]);
  const [all, setAll] = useKept(`${id}:all`, () => false);
  const folded = !all && everything.length > UI_DRAW.picturesFirst + 4;
  const limit = folded ? UI_DRAW.picturesFirst : UI_DRAW.pictures;
  const pictures = useMemo(() => everything.slice(0, limit), [everything, limit]);
  const { states, settled, again, loaded } = useStates(pictures);
  // The gallery takes its shape once, when every size is here, not once a picture.
  const [late, setLate] = useState(settled);
  useEffect(() => {
    if (late) return;
    const timer = setTimeout(() => setLate(true), settled ? 0 : HOLD_MS);
    return () => clearTimeout(timer);
  }, [settled, late]);
  const laid = settled || late;
  const known = pictures.map((picture) => (laid ? sizes.get(picture.src) : undefined) ?? picture.size);
  const shapes = known.filter((size) => size !== undefined).map(shapeOf);
  const shown = pictures.map((picture, index): Shown => {
    const size = known[index];
    return { picture, index, state: states[index]!, laid, shape: size ? shapeOf(size) : uiGuessShape(picture, device, shapes), most: Math.min(size?.height ?? (absent(states[index]!) && !shapes.length ? GONE : Infinity), tallest ?? Infinity) };
  });
  const [open, setOpen] = useState<number | null>(null);
  const acts: Acts = { open: setOpen, again, loaded };
  const ready = shown.filter((s) => s.state.kind === "ready");
  const at = ready.findIndex((s) => s.index === open);
  const pages = ready.map((s) => ({ source: s.state.kind === "ready" ? s.state.source : undefined, label: uiPictureName(s.picture), caption: [s.picture.label, s.picture.caption].filter(Boolean).join(" · ") }));

  let from = 0;
  return (
    <View style={{ gap: SECTIONS, minWidth: 0 }}>
      {parts.map((part) => {
        if (part.kind === "node") return folded && from >= pictures.length ? null : <UiNodeView key={part.id} node={part.node} />;
        const mine = shown.slice(from, from + part.pictures.length);
        from += part.pictures.length;
        if (!mine.length) return null;
        return (
          <View key={part.id} style={{ gap: 10, minWidth: 0 }}>
            {part.title ? (
              <T variant="label" accessibilityRole="header">
                {part.title}
              </T>
            ) : null}
            {compare && mine.length > 1 ? <Compare id={part.id} shown={mine} acts={acts} device={device} /> : <Rows shown={mine} acts={acts} device={device} />}
          </View>
        );
      })}
      {folded ? (
        <View style={{ flexDirection: "row" }}>
          <Button size="medium" onPress={() => setAll(true)}>
            {everything.length > UI_DRAW.pictures ? `Show ${UI_DRAW.pictures} of ${everything.length} pictures` : `Show all ${everything.length} pictures`}
          </Button>
        </View>
      ) : everything.length > pictures.length ? (
        <T variant="footnote" tone="secondary">
          {leftOut(pictures.length, everything.length, "pictures")}
        </T>
      ) : null}
      {at >= 0 ? <Lightbox source={pages[at]!.source} label={pages[at]!.label} onClose={() => setOpen(null)} {...(pages.length > 1 ? { among: { pages, index: at, go: (next: number) => setOpen(ready[next]?.index ?? null) } } : {})} /> : null}
    </View>
  );
}

function Rows({ shown, acts, device }: { shown: readonly Shown[]; acts: Acts; device: Device }) {
  const width = useWidth();
  const factor = useTextFactor();
  const words = shown.map((s) => Math.max(0, ...`${s.picture.label} ${s.picture.caption}`.split(/\s+/).map((word) => textWidth(word, 13) * factor)));
  const rows = uiPictureRows(
    shown.map((s) => s.shape),
    { width, gap: GAP, frame: FRAME[device], most: shown.map((s) => s.most), words },
  );
  // One wrapping line of tiles with a break after each row, as tall as the space between two (a margin on the tiles is lost on the first row that wraps): a picture that changes rows once the sizes are known stays mounted.
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", columnGap: GAP, minWidth: 0 }}>
      {rows.flatMap((row, r) => {
        const tiles = shown.slice(row.from, row.to).map((s) => {
          // A hair under, so rounding to pixels never pushes the last one out of its row.
          const drawn = uiPictureSize(row, s.shape, width);
          const size = { width: Math.floor(drawn.width * 4) / 4 - 0.25, height: drawn.height };
          return (
            <View key={s.picture.id} style={{ width: size.width + FRAME[device].x }}>
              <Tile shown={s} acts={acts} device={device} size={size} />
              <Caption picture={s.picture} />
            </View>
          );
        });
        return r < rows.length - 1 ? [...tiles, <View key={`break:${r}`} style={{ width: "100%", height: ROWS }} />] : tiles;
      })}
    </View>
  );
}

function Caption({ picture: { label, caption } }: { picture: UiPicture }) {
  if (!label && !caption) return null;
  return (
    <View style={{ marginTop: 6 }}>
      {label ? <T variant="footnote" style={{ fontWeight: "600" }}>{label}</T> : null}
      {caption && caption !== label ? <T variant="footnote" tone="secondary">{caption}</T> : null}
    </View>
  );
}

function Outline({ corner }: { corner: number }) {
  const { dark } = useTheme();
  return <View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, borderRadius: corner, borderCurve: "continuous", borderWidth: 1, borderColor: alpha(dark ? "#FFFFFF" : "#000000", 0.1) }} />;
}

function Tile({ shown: { picture, index, state, laid }, acts, device, size }: { shown: Shown; acts: Acts; device: Device; size: UiPictureSize }) {
  const { colors, dark } = useTheme();
  const name = uiPictureName(picture);
  const screen = Math.round(Math.min(22, size.width * 0.13));
  const corner = device === "phone" ? screen : device === "window" ? 0 : Math.min(CORNER, size.height / 4);
  const again = state.kind === "ask" || (state.kind === "failed" && state.again);
  const words = state.kind === "ask" ? `Load ${name} from ${state.host}` : state.kind === "failed" ? `${name}. Picture unavailable${again ? ". Try again" : ""}` : state.kind === "ready" ? `Open ${name}` : `${name}, loading`;
  const box = (
    <Tap label={words} feedback={state.kind === "ready" ? "scale" : "highlight"} pressScale={0.98} dimWhenDisabled={false} disabled={state.kind !== "ready" && !again} onPress={() => (state.kind === "ready" ? acts.open(index) : acts.again(index))} style={{ width: size.width, height: size.height, minWidth: 0, minHeight: 0, borderRadius: corner, borderCurve: "continuous", overflow: "hidden", backgroundColor: colors.raised }}>
      {state.kind === "ready" || state.kind === "loading" ? (
        <Loaded picture={picture} source={state.source} acts={acts} size={size} hidden={!laid} />
      ) : state.kind === "waiting" ? null : (
        <Absent picture={picture} state={state} size={size} />
      )}
      <Outline corner={corner} />
    </Tap>
  );
  if (device === "phone") return <View style={{ width: size.width + 8, padding: 4, borderRadius: screen + 4, borderCurve: "continuous", backgroundColor: dark ? "#3A3A3A" : "#1C1C1C" }}>{box}</View>;
  if (device === "window")
    return (
      <View style={{ width: size.width + 2, borderRadius: CORNER, borderCurve: "continuous", borderWidth: 1, borderColor: alpha(colors.ink, dark ? 0.2 : 0.16), overflow: "hidden" }}>
        <View style={{ height: 17, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.raised }}>
          {[0, 1, 2].map((i) => (
            <View key={i} style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: alpha(colors.ink, 0.22) }} />
          ))}
        </View>
        {box}
      </View>
    );
  return box;
}

/** The picture, decoded at the size it is drawn (`resize` on Android; iOS does so by itself). */
function Loaded({ picture, source, acts, size, hidden = false }: { picture: UiPicture; source: ImageSourcePropType; acts?: Acts; size: UiPictureSize; hidden?: boolean }) {
  const props = {
    accessible: false,
    accessibilityIgnoresInvertColors: true,
    resizeMode: "contain" as const,
    resizeMethod: "resize" as const,
    style: { width: size.width, height: size.height, opacity: hidden ? 0 : 1 },
    onLoad: (event: { nativeEvent: { source?: { width: number; height: number } } }) => {
      const real = event.nativeEvent.source;
      acts?.loaded(picture.src, real?.width && real.height ? { width: real.width, height: real.height } : (picture.size ?? { width: 160, height: 100 }));
    },
    onError: () => acts?.loaded(picture.src, null),
  };
  return typeof source === "object" && "headers" in source ? <AuthedImage source={source} {...props} /> : <NativeImage source={source} {...props} />;
}

/** What stands in a picture's place when it cannot: its file's name, why, and what a tap does. */
function Absent({ picture, state, size }: { picture: UiPicture; state: Extract<State, { kind: "ask" | "failed" }>; size: UiPictureSize }) {
  const { colors } = useTheme();
  const act = state.kind === "ask" ? "Load" : state.again ? "Try again" : null;
  return (
    <View style={{ alignItems: "center", paddingHorizontal: 8, gap: 2 }}>
      {size.height > 130 ? <Icon name="photo" size={20} color={colors.secondary} /> : null}
      <T variant="footnote" numberOfLines={1} ellipsizeMode="middle">
        {uiFileName(picture.src) || uiPictureName(picture)}
      </T>
      <T variant="footnote" tone="secondary" numberOfLines={size.height > 130 ? 2 : 1} style={{ textAlign: "center" }}>
        {state.kind === "ask" ? `From ${state.host}` : "Unavailable"}
      </T>
      {act && size.height > 84 ? (
        <T variant="footnote" tone="accent">
          {act}
        </T>
      ) : null}
    </View>
  );
}

const MODES = [{ key: "side", label: "Side by side" }, { key: "over", label: "Overlay" }];

function Compare({ id, shown, acts, device }: { id: string; shown: readonly Shown[]; acts: Acts; device: Device }) {
  const [mode, setMode] = useKept(`${id}:mode`, () => 0);
  const width = useWidth();
  const { pairs, rest } = uiComparePairs(shown.map((s) => s.picture));
  // A pair that lost a picture has nothing to lay over: it stays side by side, and with no other pair there is no choice to offer.
  const overlays = pairs.some((_, i) => !absent(shown[i * 2]!.state) && !absent(shown[i * 2 + 1]!.state));
  return (
    <View style={{ gap: 12, minWidth: 0 }}>
      {overlays ? <Segments segments={MODES} index={mode} onChange={setMode} label="How to compare" role="radio" /> : null}
      {pairs.map((pair, i) => {
        const a = shown[i * 2]!, b = shown[i * 2 + 1]!;
        const labels = uiCompareLabels(pair);
        const layout = uiComparePair(a.shape, b.shape, { width, gap: GAP, frame: FRAME[device], most: [a.most, b.most] });
        if (mode === 1 && a.state.kind === "ready" && b.state.kind === "ready") return <Overlay key={a.picture.id} id={a.picture.id} a={a} b={b} labels={labels} over={layout.over} />;
        return (
          <View key={a.picture.id} style={{ flexDirection: layout.stacked ? "column" : "row", alignItems: "flex-start", gap: layout.stacked ? ROWS : GAP }}>
            {[a, b].map((s, side) => (
              <View key={s.picture.id} style={{ width: layout.side[side]!.width + FRAME[device].x }}>
                <SideLabel text={labels[side]!} />
                <Tile shown={s} acts={acts} device={device} size={layout.side[side]!} />
                {s.picture.label && s.picture.caption ? <Caption picture={{ ...s.picture, label: "" }} /> : null}
              </View>
            ))}
          </View>
        );
      })}
      {rest.length ? <Rows shown={shown.slice(-1)} acts={acts} device={device} /> : null}
    </View>
  );
}
const SideLabel = ({ text }: { text: string }) => (
  <T variant="footnote" tone="secondary" style={{ marginBottom: 6, flexShrink: 1 }}>
    {text}
  </T>
);

const KNOB = 32;

/** The first picture over the second, up to a divider. A drag anywhere moves it as far as the finger goes; a tap sends it there. */
function Overlay({ id, a, b, labels, over }: { id: string; a: Shown; b: Shown; labels: [string, string]; over: [UiPictureSize, UiPictureSize] }) {
  const { colors } = useTheme();
  const [kept, keep] = useKept(`${id}:at`, () => 0.5);
  const width = Math.max(over[0].width, over[1].width), height = Math.max(over[0].height, over[1].height);
  const at = useSharedValue(kept);
  const from = useSharedValue(0);
  const grip = useSharedValue(0);
  const finger = useFinger();
  const gesture = useMemo(() => {
    const within = (value: number) => {
      "worklet";
      return Math.max(0, Math.min(1, value));
    };
    const pan = fingerPan(finger, {
      start: (x) => {
        "worklet";
        from.set(at.get());
        grip.set(x);
      },
      move: (x) => {
        "worklet";
        at.set(within(from.get() + (x - grip.get()) / width));
      },
      end: () => {
        "worklet";
        scheduleOnRN(keep, at.get());
      },
    });
    const tap = Gesture.Tap().onEnd((event) => {
      "worklet";
      const to = within(event.x / width);
      at.set(withSpring(to, SELECT));
      scheduleOnRN(keep, to);
    });
    return Gesture.Race(pan, tap);
  }, [width]);
  const step = (by: number) => {
    const to = Math.max(0, Math.min(1, Math.round((kept + by) * 10) / 10));
    at.set(withSpring(to, SELECT));
    keep(to);
  };
  const clip = useAnimatedStyle(() => ({ width: at.get() * width }));
  const line = useAnimatedStyle(() => ({ transform: [{ translateX: at.get() * width }] }));
  const source = (s: Shown) => (s.state.kind === "ready" ? s.state.source : undefined);
  const under = source(b), top = source(a);
  return (
    <View style={{ width }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: GAP }}>
        <SideLabel text={labels[0]} />
        <SideLabel text={labels[1]} />
      </View>
      <GestureDetector gesture={gesture}>
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`${labels[0]} over ${labels[1]}`}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(kept * 100), text: `${Math.round(kept * 100)}% ${labels[0]}` }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => step(event.nativeEvent.actionName === "increment" ? 0.1 : -0.1)}
          style={{ width, height, borderRadius: CORNER, borderCurve: "continuous", overflow: "hidden", backgroundColor: colors.raised }}
        >
          {under ? <Loaded picture={b.picture} source={under} size={over[1]} /> : null}
          <Animated.View style={[{ position: "absolute", left: 0, top: 0, height, overflow: "hidden", backgroundColor: colors.raised }, clip]}>{top ? <Loaded picture={a.picture} source={top} size={over[0]} /> : null}</Animated.View>
          <Outline corner={CORNER} />
          <Animated.View pointerEvents="none" style={[{ position: "absolute", left: -KNOB / 2, top: 0, width: KNOB, height, alignItems: "center", justifyContent: "center" }, line]}>
            <View style={{ position: "absolute", top: 0, bottom: 0, width: 2, backgroundColor: "#FFFFFF", boxShadow: "0 0 3px #00000073" }} />
            <View style={{ width: KNOB, height: KNOB, borderRadius: radius.full, backgroundColor: "#FFFFFF", boxShadow: "0 1px 5px #00000059", flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
              <Icon name="chevron.left" size={12} color="#333333" />
              <Icon name="chevron.right" size={12} color="#333333" />
            </View>
          </Animated.View>
        </View>
      </GestureDetector>
    </View>
  );
}
