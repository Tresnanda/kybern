// An opened `Frame`: the same mockup over the whole screen, as large as it fits, still live. It grows out of its place in the
// reply and goes back there. The picture viewer's manners (`features/Lightbox.tsx`): pinch about the fingers, drag what is zoomed,
// tap twice beside the controls to read it at its real size, pull down to put it away. Controls take their own taps, and a list on
// the canvas its own drags; only a list at its top lets a pull through.
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Modal, Pressable, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, FADE, RECOIL, SELECT, SHEET, withMomentum } from "../../components/liquid/motion";
import { IconButton, T } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { dragIntent, mostZoom, openScale, reach, zoomedAt, type Size } from "./frameFit";

export type Rect = { x: number; y: number } & Size;
/** What the opened canvas is drawn with. */
export interface Opened {
  k: number;
  held: SharedValue<number>;
}

const BAR = 52, EDGE = 12;
/** Two taps this close together in time and place are one. */
const TWICE_MS = 300, TWICE_PT = 40;

export function FrameViewer({ size, title, from, onLift, onClose, children }: { size: Size; title: string; from: () => Rect | null; /** It is on the screen: its place in the reply may empty. */ onLift: () => void; onClose: () => void; children: (opened: Opened) => ReactNode }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const screen = useWindowDimensions();
  const reduced = useReducedMotion();
  const top = insets.top + BAR;
  const room: Size = { width: screen.width - EDGE * 2, height: Math.max(120, screen.height - top - insets.bottom - EDGE) };
  const middle = { x: screen.width / 2, y: top + room.height / 2 };
  const k = openScale(size, room), most = mostZoom(k);
  const width = size.width * k, height = size.height * k;
  /** One taller than the screen starts at its top. */
  const start = reach(height, room.height);

  const source = useRef<Rect | null>(null);
  source.current ??= from() ?? { x: middle.x - width / 2, y: middle.y - height / 2, width, height };
  const rect = useSharedValue<Rect>(source.current);
  /** 0 in the reply, 1 opened. */
  const open = useSharedValue(reduced ? 1 : 0);
  const shown = useSharedValue(reduced ? 0 : 1);
  const zoom = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(start);
  const pullX = useSharedValue(0);
  const pullY = useSharedValue(0);
  const held = useSharedValue(-1);
  /** What the drag does: 0 nothing yet, 1 moves the picture, 2 pulls it away, 3 it is going. */
  const mode = useSharedValue(0);
  const down = useSharedValue({ x: 0, y: 0 });
  const pinchStart = useSharedValue({ zoom: 1, x: 0, y: 0, fx: 0, fy: 0 });
  const closing = useRef(false);
  useEffect(() => {
    // Another size of screen (a turn, a split view): whole again.
    zoom.set(1);
    x.set(0);
    y.set(start);
  }, [width, height, start]);

  const appear = () => {
    onLift();
    if (reduced) shown.set(withTiming(1, FADE));
    else open.set(withSpring(1, SELECT));
  };
  const close = (speed = 0) => {
    if (closing.current) return;
    closing.current = true;
    const back = from();
    const gone = () => {
      "worklet";
      scheduleOnRN(onClose);
    };
    if (reduced) return shown.set(withTiming(0, { ...FADE, duration: DURATION.exit }, gone));
    if (!back || back.y > screen.height || back.y + back.height < 0 || back.x > screen.width || back.x + back.width < 0) {
      // Its place has left the screen.
      shown.set(withTiming(0, { duration: DURATION.enter }));
      return pullY.set(withTiming(screen.height, { duration: DURATION.enter }, gone));
    }
    rect.set(back);
    if (speed) pullY.set(withSpring(pullY.get(), withMomentum(SELECT, speed)));
    open.set(withSpring(0, SELECT, gone));
  };

  const gesture = useMemo(() => {
    /** Settles at a zoom with no empty edge. */
    const rest = (z: number, toX: number, toY: number, vx: number, vy: number) => {
      "worklet";
      const farX = reach(width * z, room.width), farY = reach(height * z, room.height);
      zoom.set(withSpring(z, RECOIL));
      x.set(withSpring(Math.max(-farX, Math.min(farX, toX)), withMomentum(RECOIL, vx)));
      y.set(withSpring(Math.max(-farY, Math.min(farY, toY)), withMomentum(RECOIL, vy)));
    };
    const pinch = Gesture.Pinch()
      .onStart((event) => {
        "worklet";
        pinchStart.set({ zoom: zoom.get(), x: x.get(), y: y.get(), fx: event.focalX - middle.x, fy: event.focalY - middle.y });
      })
      .onUpdate((event) => {
        "worklet";
        const was = pinchStart.get(), raw = was.zoom * event.scale;
        // Past the limits the picture follows at a third of the fingers: it has weight.
        const next = raw < 1 ? 1 - (1 - raw) / 3 : raw > most ? most + (raw - most) / 3 : raw;
        zoom.set(next);
        x.set(zoomedAt(was.x, was.fx, event.focalX - middle.x, next / was.zoom));
        y.set(zoomedAt(was.y, was.fy, event.focalY - middle.y, next / was.zoom));
      })
      .onEnd(() => {
        "worklet";
        rest(Math.min(most, Math.max(1, zoom.get())), x.get(), y.get(), 0, 0);
      });
    const pan = Gesture.Pan()
      .maxPointers(1)
      .manualActivation(true)
      .onTouchesDown((event) => {
        "worklet";
        const touch = event.allTouches[0];
        if (touch && event.numberOfTouches === 1) down.set({ x: touch.absoluteX, y: touch.absoluteY });
      })
      .onTouchesMove((event, state) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!touch || mode.get() !== 0) return;
        if (event.numberOfTouches > 1) return state.fail();
        const intent = dragIntent(touch.absoluteX - down.get().x, touch.absoluteY - down.get().y, { zoomed: zoom.get() > 1.01, tall: height > room.height + 1, top: y.get() >= start - 1, listTop: held.get() });
        if (intent === "wait") return;
        if (intent === "leave") return state.fail();
        mode.set(intent === "pan" ? 1 : 2);
        state.activate();
      })
      .onChange((event) => {
        "worklet";
        if (mode.get() === 1) {
          if (zoom.get() > 1.01) x.set(x.get() + event.changeX);
          y.set(y.get() + event.changeY);
        } else if (mode.get() === 2) {
          pullX.set(pullX.get() + event.changeX);
          pullY.set(Math.max(0, pullY.get() + event.changeY));
        }
      })
      .onEnd((event) => {
        "worklet";
        if (mode.get() === 1) rest(zoom.get(), x.get() + event.velocityX * 0.15, y.get() + event.velocityY * 0.15, event.velocityX, event.velocityY);
        else if (mode.get() === 2 && (pullY.get() > 120 || event.velocityY > 900)) {
          mode.set(3);
          scheduleOnRN(close, event.velocityY);
        }
      })
      .onFinalize((event) => {
        "worklet";
        // Not put away, or a drag the system took: back to the middle.
        if (mode.get() === 2) {
          pullX.set(withSpring(0, SHEET));
          pullY.set(withSpring(0, withMomentum(SHEET, event.velocityY || 0)));
        }
        mode.set(0);
        held.set(-1);
      });
    return Gesture.Simultaneous(pinch, pan);
  }, [width, height, room.width, room.height, middle.x, middle.y, most, start]);

  const tapped = useRef({ at: 0, x: 0, y: 0 });
  /** Only taps that no control took come here. */
  const onTap = (event: GestureResponderEvent) => {
    const { pageX, pageY } = event.nativeEvent, now = Date.now(), last = tapped.current;
    if (now - last.at > TWICE_MS || Math.hypot(pageX - last.x, pageY - last.y) > TWICE_PT) {
      tapped.current = { at: now, x: pageX, y: pageY };
      return;
    }
    tapped.current = { at: 0, x: 0, y: 0 };
    const was = zoom.get(), to = was > 1.01 ? 1 : Math.min(most, Math.max(2, 1 / k));
    const farX = reach(width * to, room.width), farY = reach(height * to, room.height);
    const spot = (offset: number, finger: number, far: number) => Math.max(-far, Math.min(far, zoomedAt(offset, finger, finger, to / was)));
    zoom.set(withSpring(to, SELECT));
    x.set(withSpring(spot(x.get(), pageX - middle.x, farX), SELECT));
    y.set(withSpring(to === 1 ? start : spot(y.get(), pageY - middle.y, farY), SELECT));
  };

  const stage = useAnimatedStyle(() => {
    const p = open.get(), was = rect.get(), pull = pullY.get();
    const scale = k * zoom.get() * (1 - Math.min(0.15, pull / 1600));
    const s = was.width / size.width + (scale - was.width / size.width) * p;
    const cx = was.x + was.width / 2, cy = was.y + was.height / 2;
    return {
      opacity: shown.get(),
      transform: [
        { translateX: cx + (middle.x + x.get() + pullX.get() - cx) * p - (size.width * s) / 2 },
        { translateY: cy + (middle.y + y.get() + pull - cy) * p - (size.height * s) / 2 },
        { scale: s },
      ],
    };
  });
  const ground = useAnimatedStyle(() => ({ opacity: Math.min(1, open.get()) * shown.get() * (1 - Math.min(0.6, pullY.get() / 400)) }));
  const bar = useAnimatedStyle(() => ({ opacity: Math.min(1, open.get()) * shown.get() * (1 - Math.min(1, pullY.get() / 80)) }));
  return (
    <Modal visible transparent animationType="none" onRequestClose={() => close()} onShow={appear} statusBarTranslucent navigationBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View style={[COVER, { backgroundColor: colors.background }, ground]} />
        <View style={{ flex: 1, overflow: "hidden" }} accessibilityViewIsModal onAccessibilityEscape={() => close()}>
          <GestureDetector gesture={gesture}>
            <View style={COVER} collapsable={false}>
              <Animated.View style={[{ position: "absolute", left: 0, top: 0, width: size.width, height: size.height, transformOrigin: "0 0" }, stage]}>
                <Pressable accessible={false} onPress={onTap}>
                  {children({ k, held })}
                </Pressable>
              </Animated.View>
            </View>
          </GestureDetector>
          {/* Solid, so its button and title read over a mockup zoomed under them. */}
          <Animated.View style={[{ position: "absolute", left: 0, right: 0, top: 0, height: insets.top + BAR - 4, paddingTop: insets.top, flexDirection: "row", alignItems: "center", paddingHorizontal: 8, backgroundColor: colors.background }, bar]}>
            <View style={{ width: 44 }} />
            <T variant="label" numberOfLines={1} accessibilityRole="header" style={{ flex: 1, textAlign: "center" }}>
              {title}
            </T>
            <IconButton name="xmark" label="Close mockup" onPress={() => close()} />
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}
const COVER = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;
