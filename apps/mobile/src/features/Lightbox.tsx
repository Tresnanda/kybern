// A full-screen image viewer for attached and agent images: pinch to zoom (about the fingers),
// drag when zoomed, double-tap to toggle 2.5×, flick down to close at 1×. Release carries the
// finger's velocity; scale past the limits rubber-bands and recoils (liquid-gooey weight).
// One of several (`among`) also slides to its neighbours at 1×, with its caption and two buttons below.
import { useEffect } from "react";
import { Modal, View, useWindowDimensions, type ImageSourcePropType } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, project, RECOIL, rubberBand, SELECT, SHEET, withMomentum } from "../components/liquid/motion";
import { IconButton, T } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import { AuthedImage } from "../ui/AuthedImage";

const MAX_SCALE = 5;
/** Between two pictures while one slides in for the other. */
const PAGE_GAP = 24;

export interface LightboxPage {
  source: ImageSourcePropType | undefined;
  label: string;
  caption?: string;
}

export function Lightbox({
  source,
  label,
  onClose,
  among,
}: {
  source: ImageSourcePropType | undefined;
  label: string;
  onClose: () => void;
  /** The set this picture is one of, where it stands in it, and how to show another. */
  among?: { pages: readonly LightboxPage[]; index: number; go: (index: number) => void };
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const scale = useSharedValue(1);
  const startScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const dismiss = useSharedValue(0);
  const pages: readonly LightboxPage[] = among?.pages ?? [{ source, label }];
  const index = among?.index ?? 0;
  const last = pages.length - 1;
  const stride = width + PAGE_GAP;
  /** Where the strip of pictures stands, which picture it is going to, and which way this drag goes (1 across, 2 down). */
  const track = useSharedValue(-index * stride);
  const aimed = useSharedValue(index);
  const axis = useSharedValue(0);
  const go = among?.go ?? (() => {});
  const wide = useSharedValue(stride);
  useEffect(() => {
    // Another picture starts whole.
    scale.set(1);
    x.set(0);
    y.set(0);
    const turned = wide.get() !== stride;
    wide.set(stride);
    if (!turned && aimed.get() === index) return;
    aimed.set(index);
    track.set(turned ? -index * stride : withSpring(-index * stride, SELECT));
  }, [index, stride]);
  const settle = (s: number) => {
    "worklet";
    const clamped = Math.min(MAX_SCALE, Math.max(1, s));
    scale.value = withSpring(clamped, RECOIL);
    if (clamped === 1) {
      x.value = withSpring(0, RECOIL);
      y.value = withSpring(0, RECOIL);
    }
  };
  const pinch = Gesture.Pinch()
    .onStart(() => {
      startScale.value = scale.value;
    })
    .onUpdate((event) => {
      const next = startScale.value * event.scale;
      // Past the limits the image follows at a third of the finger: it has weight.
      scale.value = next < 1 ? 1 - (1 - next) / 3 : next > MAX_SCALE ? MAX_SCALE + (next - MAX_SCALE) / 3 : next;
    })
    .onEnd(() => settle(scale.value));
  const pan = Gesture.Pan()
    .averageTouches(true)
    .onStart((event) => {
      startX.value = x.value;
      startY.value = y.value;
      axis.value = last > 0 && Math.abs(event.translationX) > Math.abs(event.translationY) ? 1 : 2;
    })
    .onUpdate((event) => {
      if (scale.value > 1.01) {
        x.value = startX.value + event.translationX;
        y.value = startY.value + event.translationY;
      } else if (axis.value === 1) {
        const past = (index === 0 && event.translationX > 0) || (index === last && event.translationX < 0);
        track.value = -index * stride + (past ? rubberBand(event.translationX, width) : event.translationX);
      } else dismiss.value = Math.max(0, event.translationY);
    })
    .onEnd((event) => {
      if (scale.value > 1.01) {
        const limitX = ((scale.value - 1) * width) / 2;
        const limitY = ((scale.value - 1) * height) / 2;
        x.value = withSpring(Math.max(-limitX, Math.min(limitX, x.value + event.velocityX * 0.15)), withMomentum(RECOIL, event.velocityX));
        y.value = withSpring(Math.max(-limitY, Math.min(limitY, y.value + event.velocityY * 0.15)), withMomentum(RECOIL, event.velocityY));
      } else if (axis.value === 1) {
        const rest = project(event.translationX, event.velocityX);
        const to = Math.max(0, Math.min(last, index - (Math.abs(rest) > stride / 2 ? Math.sign(rest) : 0)));
        aimed.value = to;
        track.value = withSpring(-to * stride, withMomentum(SELECT, event.velocityX));
        if (to !== index) scheduleOnRN(go, to);
      } else if (dismiss.value > 120 || event.velocityY > 900) {
        dismiss.value = withTiming(height, { duration: DURATION.exit }, () => scheduleOnRN(onClose));
      } else dismiss.value = withSpring(0, withMomentum(SHEET, event.velocityY));
    })
    .onFinalize((_, success) => {
      // A drag the system took (a call, a gesture bar) leaves nothing half way.
      if (success || scale.value > 1.01) return;
      track.value = withSpring(-aimed.value * stride, SELECT);
      dismiss.value = withSpring(0, SHEET);
    });
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => settle(scale.value > 1.01 ? 1 : 2.5));
  const gestures = Gesture.Simultaneous(pinch, pan, doubleTap);
  const stripStyle = useAnimatedStyle(() => ({ transform: [{ translateX: track.value }, { translateY: dismiss.value }] }));
  const imageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: 1 - Math.min(0.6, dismiss.value / 400) }));
  const several = pages.length > 1;
  const room = several ? { paddingTop: insets.top + 56, paddingBottom: insets.bottom + 88 } : null;
  const caption = pages[index]?.caption;
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.background }, backdropStyle]} />
        <View style={{ flex: 1 }} accessibilityViewIsModal>
          <GestureDetector gesture={gestures}>
            <Animated.View style={[{ flex: 1 }, stripStyle]}>
              {/* The one on screen and its neighbours; each keeps its place in the strip, so arriving moves nothing. */}
              {pages.map((page, i) =>
                Math.abs(i - index) > 1 ? null : (
                  <Animated.View key={i} style={[{ position: "absolute", top: 0, bottom: 0, left: i * stride, width }, room, i === index ? imageStyle : null]} importantForAccessibility={i === index ? "auto" : "no-hide-descendants"} accessibilityElementsHidden={i !== index}>
                    <AuthedImage source={page.source} accessibilityLabel={page.label} resizeMode="contain" fadeDuration={0} style={{ flex: 1, width: "100%" }} />
                  </Animated.View>
                ),
              )}
            </Animated.View>
          </GestureDetector>
          <View style={{ position: "absolute", top: insets.top + 8, right: 16 }}>
            <IconButton name="xmark" label="Close image" onPress={onClose} />
          </View>
          {several && (
            <View style={{ position: "absolute", left: 8, right: 8, bottom: insets.bottom + 12, height: 64, flexDirection: "row", alignItems: "center", gap: 8 }}>
              <IconButton name="chevron.left" label="Previous picture" disabled={index === 0} onPress={() => go(index - 1)} />
              <View style={{ flex: 1, alignItems: "center", minWidth: 0 }} accessible accessibilityLiveRegion="polite">
                {caption ? (
                  <T variant="footnote" numberOfLines={2} style={{ textAlign: "center" }}>
                    {caption}
                  </T>
                ) : null}
                <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>{`${index + 1} of ${pages.length}`}</T>
              </View>
              <IconButton name="chevron.right" label="Next picture" disabled={index === last} onPress={() => go(index + 1)} />
            </View>
          )}
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}
