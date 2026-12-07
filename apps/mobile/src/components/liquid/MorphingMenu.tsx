// Native adaptation of liquid-gooey's shape morph: leading mass, following size,
// a roundness envelope, and content painted separately from the silhouette.
// https://github.com/Jakubantalik/Libraries.dev/tree/main/packages/liquid-gooey
import MaskedView from "@react-native-masked-view/masked-view";
import { EdgeScroll } from "../../ui/glass/EdgeScroll";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, {
  Easing,
  measure,
  type AnimatedRef,
  useFrameCallback,
  ReduceMotion,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  useDerivedValue,
  useReducedMotion,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassFill } from "../../ui/glass/GlassSurface";
import { Icon } from "../../ui/primitives";
import type { IconName } from "../../ui/icons";
import { useTheme } from "../../ui/theme";

export type MenuOrigin = {
  x: number;
  y: number;
  width: number;
  height: number;
};
import { useOverlayOffset } from "../../ui/measure";
import { CORNER, DURATION, MASS, SIZE, TRAIL, gooeyLag } from "./motion";
import { useGlass } from "../../ui/glass/useGlass";
import { CHOSEN_EXIT_MS } from "../../ui/menuModel";
/**
 * Every themed menu's width: the thread "…" menu's, which the owner picked as
 * the one menu motion (round 16). Only the composer's attachment menu sets its own.
 */
export const MENU_WIDTH = 248;
/** Final corner radius of a menu surface (the September menus' 28). */
const MENU_RADIUS = 28;
/** Space between a trigger and the menu it opens. */
const MENU_GAP = 6;
/** How far a covering menu reaches past its button's edge. */
const COVER_INSET = 4;
/** A closing menu is the same liquid at the same tempo as its opening. */
// It keeps its recoil (the mass overshoots the trigger and comes back, the size
// dips under it and swells back), but it ends when the ringing is no longer
// visible (about 1 % of the travel) rather than Reanimated's near-zero default,
// which kept the modal and a copy of the trigger up for half a second.
const CLOSE_SETTLED = 1e-4;
function quicker<T extends { stiffness: number; damping: number }>(spring: T, open: boolean): T {
  return open
    ? spring
    : { ...spring, energyThreshold: CLOSE_SETTLED };
}
/** An item was chosen on Android: the menu fades away over the page its action opens (`menuChoice`). */
const CHOSEN_EXIT = {
  duration: CHOSEN_EXIT_MS,
  easing: Easing.bezier(0.23, 1, 0.32, 1),
  reduceMotion: ReduceMotion.Never,
};
const ATTACHMENT_EXIT = {
  duration: 220,
  easing: Easing.bezier(0.4, 0, 0.2, 1),
  reduceMotion: ReduceMotion.System,
};

export function MorphingMenu({
  origin: anchor,
  anchorRef,
  open,
  onClose,
  onClosed,
  onReturned,
  children,
  placement = "below",
  sourceIcon = "ellipsis",
  dismissLabel = "Dismiss thread menu",
  preferredWidth = MENU_WIDTH,
  closingMotion = "spring",
  exit = "morph",
  point: touch,
  originRadius,
  scrim = false,
  source,
  bare = false,
  lifted,
}: {
  origin: MenuOrigin;
  anchorRef?: AnimatedRef<View>;
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
  /** The closing menu has shrunk home: show the real trigger again (the menu still draws it for two frames). */
  onReturned?: () => void;
  children: ReactNode;
  /**
   * `below`/`above`: the thread and composer menus' fixed placements. `auto`:
   * below the trigger when it fits, else above; a row origin (wider than the
   * menu) opens next to the row at the touch point, a button origin grows out of
   * the button, aligned to the side of the screen it sits on.
   */
  placement?: "above" | "below" | "auto";
  /** Drawn at the origin while the surface leaves it; null for row origins. */
  sourceIcon?: IconName | null;
  /** A custom trigger's content (a chip, a value), redrawn at the origin like `sourceIcon`. */
  source?: ReactNode;
  /**
   * The trigger draws no surface of its own (a value in a row, a plain icon button): the material
   * condenses out of it on open and thins back into it on close, cross-fading with the redrawn
   * trigger, so the return never ends on an opaque block the page doesn't have (the close blink).
   */
  bare?: boolean;
  /** Where a long press landed, in window coordinates. */
  point?: { x: number; y: number };
  /** The trigger's own corner radius; defaults to a capsule. */
  originRadius?: number;
  /** Dim the screen behind the menu (20 %). */
  scrim?: boolean;
  /**
   * A long-pressed row, redrawn at the origin above the dim layer so it stays
   * lifted over the dimmed list (iOS's context menu). It fades with the dim, so
   * it hands back to the real row exactly as the dim clears.
   */
  lifted?: ReactNode;
  dismissLabel?: string;
  preferredWidth?: number;
  closingMotion?: "spring" | "attachment";
  /**
   * How the next close leaves: `morph` back into the trigger (a dismiss), or `fade` (Android, an item
   * was chosen): the open menu fades in 100 ms without moving, so it never holds up the page its
   * action pushes. Only on an opaque surface: glass never fades from or to 0.
   */
  exit?: "morph" | "fade";
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { colors, dark } = useTheme();
  const glass = useGlass();
  const reduced = useReducedMotion();
  const [contentHeight, setContentHeight] = useState(0);
  const [shown, setShown] = useState(false);
  const [visible, setVisible] = useState(true);
  const didClose = useRef(false);
  const finishDismissal = useCallback(() => {
    if (didClose.current) return;
    didClose.current = true;
    onClosed();
  }, [onClosed]);
  const returned = useRef(onReturned);
  returned.current = onReturned;
  const finishAnimation = useCallback(() => {
    // The shape is home. The trigger shows again first, under the menu's last
    // frame (which draws it in the same place); the menu's window goes two
    // frames later, once the page has painted it. Removing both in one commit
    // left a frame or two with neither on Android: the dialog window goes at
    // once, the page repaints after (the close blink).
    returned.current?.();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        // A completed shape animation does not mean UIKit has dismissed the modal.
        // Keep it mounted until onDismiss so the next picker gets a live presenter.
        if (Platform.OS === "ios") setVisible(false);
        else finishDismissal();
      }),
    );
  }, [finishDismissal]);
  // Triggers are measured inside the app's root view; the Modal draws from the
  // screen's top. Shift into the Modal's space (a no-op on iOS and edge to edge).
  const rootY = useOverlayOffset();
  const origin = { ...anchor, y: anchor.y + rootY };
  const point = touch && { x: touch.x, y: touch.y + rootY };
  const top = insets.top + rootY + 8;
  const bottom = height - insets.bottom - 16;
  const menuWidth = Math.min(width - 32, preferredWidth);
  const clampX = (x: number) => Math.max(16, Math.min(x, width - 16 - menuWidth));
  // A row is wider than the menu: open at the finger (or under the row when
  // opened by a tap). A button: drop from it, aligned to the edge on its side.
  const fromRow = origin.width > menuWidth;
  // A trigger becomes the menu: the surface grows out of the button, chip or
  // value and covers it, its corner on the trigger's corner (liquid-gooey's plus
  // menu, iOS pull-down menus), while the trigger's glyph or content is redrawn
  // in place and dissolves into the liquid. A long-pressed row stays visible:
  // the menu grows from under the finger.
  const hasSource = !!sourceIcon || source != null;
  const cover = !fromRow && hasSource && placement !== "above";
  const target =
    fromRow && point ? { y: point.y - 22, height: 44 } : { y: origin.y, height: origin.height };
  const autoTop = cover ? origin.y - COVER_INSET : target.y + target.height + MENU_GAP;
  const autoBottom = cover ? origin.y + origin.height + COVER_INSET : target.y - MENU_GAP;
  const roomBelow = bottom - Math.max(top, autoTop);
  const roomAbove = autoBottom - top;
  const resolved =
    placement === "above"
      ? "above"
      : placement === "below" || roomBelow >= contentHeight || roomBelow >= roomAbove
        ? "below"
        : "above";
  const anchorX = point?.x ?? origin.x + origin.width / 2;
  const menuX = fromRow
    ? clampX(anchorX - 24)
    : placement === "above"
      ? clampX(origin.x)
      : anchorX > width / 2
        ? clampX(origin.x + origin.width + (cover ? COVER_INSET : 0) - menuWidth)
        : clampX(origin.x - (cover ? COVER_INSET : 0));
  const belowY = Math.max(top, autoTop);
  const maxHeight = Math.max(
    44,
    resolved === "below" ? bottom - belowY : (placement === "above" ? origin.y - MENU_GAP : autoBottom) - top,
  );
  const menuHeight = Math.min(contentHeight, maxHeight);
  const menuY =
    resolved === "below"
      ? belowY
      : placement === "above"
        ? Math.max(top, origin.y - menuHeight - MENU_GAP)
        : Math.max(top, autoBottom - menuHeight);
  // Where the silhouette starts and ends: the trigger, or for a long-pressed
  // row a 44 pt capsule under the finger, so a menu never swells out of a
  // whole row or message.
  const seed =
    fromRow && point
      ? {
          x: Math.max(origin.x, Math.min(point.x - 22, origin.x + origin.width - 44)),
          y: point.y - 22,
          width: 44,
          height: 44,
        }
      : origin;
  const startRadius =
    seed === origin
      ? Math.min(originRadius ?? origin.width / 2, origin.width / 2, origin.height / 2)
      : 22;
  // A native modal can dismiss the keyboard underneath it. Follow the actual
  // trigger rather than keeping the screen coordinates captured before opening.
  const anchorOffset = useSharedValue({ x: 0, y: 0 });
  useFrameCallback(() => {
    if (!anchorRef) return;
    const live = measure(anchorRef);
    if (live)
      anchorOffset.set({
        x: live.pageX - anchor.x,
        y: live.pageY - anchor.y,
      });
  });
  /** The whole menu's opacity: 1, until a chosen item fades it away (`exit="fade"`). */
  const leave = useSharedValue(1);
  const anchorStyle = useAnimatedStyle(() => ({
    opacity: leave.get(),
    transform: [
      { translateX: anchorOffset.get().x },
      { translateY: anchorOffset.get().y },
    ],
  }));
  const destinationHeight = useSharedValue(0);
  const measured = useRef(false);
  useEffect(() => {
    if (!menuHeight) return;
    destinationHeight.set(
      measured.current ? withSpring(menuHeight, SIZE) : menuHeight,
    );
    measured.current = true;
  }, [menuHeight, destinationHeight]);
  const blurLeft = Math.max(0, Math.min(origin.x, menuX) - 32);
  const blurTop = Math.max(0, Math.min(origin.y, menuY) - 32);
  const blurRegion = {
    position: "absolute" as const,
    left: blurLeft,
    top: blurTop,
    width:
      Math.min(
        width,
        Math.max(origin.x + origin.width, menuX + menuWidth) + 32,
      ) - blurLeft,
    height:
      Math.min(
        height,
        Math.max(origin.y + origin.height, menuY + menuHeight) + 32,
      ) - blurTop,
  };
  const center = useSharedValue(0);
  const size = useSharedValue(0);
  const corners = useSharedValue(0);
  const fade = useSharedValue(0);
  const dim = useSharedValue(0);
  /** 1 while opening, 0 while closing: which way the content and material fade. */
  const opening = useSharedValue(1);
  const ready = shown && contentHeight > 0;
  const attachmentExit = closingMotion === "attachment";
  useEffect(() => {
    if (!ready) return;
    // The attachment menu needs a bounded return before opening its picker.
    // Other menus retain their original leading-mass/following-size springs.
    if (!open && exit === "fade") {
      // Leave the shape where it is: no morph runs on the UI thread over the next page's first frames.
      const timing = reduced ? { ...CHOSEN_EXIT, duration: 0 } : CHOSEN_EXIT;
      dim.set(withTiming(0, timing));
      leave.set(
        withTiming(0, timing, (finished) => {
          if (finished) scheduleOnRN(finishAnimation);
        }),
      );
      return;
    }
    const boundedExit = !open && attachmentExit;
    opening.set(open ? 1 : 0);
    // The mass leads, the size follows on a softer spring, and the corners
    // settle on their own timeline.
    center.set(
      boundedExit
        ? withTiming(0, ATTACHMENT_EXIT)
        : withSpring(open ? 1 : 0, quicker(MASS, open)),
    );
    corners.set(
      boundedExit
        ? withTiming(0, ATTACHMENT_EXIT)
        : withTiming(open ? 1 : 0, CORNER),
    );
    size.set(
      boundedExit
        ? withTiming(0, ATTACHMENT_EXIT, (finished) => {
            if (finished && !reduced) scheduleOnRN(finishAnimation);
          })
        : withSpring(open ? 1 : 0, quicker(SIZE, open), (finished) => {
            if (finished && !open && !reduced) scheduleOnRN(finishAnimation);
          }),
    );
    dim.set(
      withTiming(open ? 1 : 0, {
        duration: DURATION.scrim,
        reduceMotion: ReduceMotion.Never,
      }),
    );
    fade.set(
      withTiming(
        open ? 1 : 0,
        {
          duration: boundedExit && !reduced ? ATTACHMENT_EXIT.duration : 140,
          ...(attachmentExit ? { easing: ATTACHMENT_EXIT.easing } : {}),
          reduceMotion: ReduceMotion.Never,
        },
        (finished) => {
          if (finished && !open && reduced) scheduleOnRN(finishAnimation);
        },
      ),
    );
  }, [
    open,
    ready,
    reduced,
    attachmentExit,
    exit,
    leave,
    center,
    size,
    corners,
    fade,
    dim,
    opening,
    finishAnimation,
  ]);
  const geometry = useDerivedValue(() => {
    const p = reduced ? 1 : size.get();
    const c = reduced ? 1 : center.get();
    const w = Math.max(1, seed.width + (menuWidth - seed.width) * p);
    const h = Math.max(
      1,
      seed.height + (destinationHeight.get() - seed.height) * p,
    );
    const x =
      seed.x +
      seed.width / 2 +
      (menuX + menuWidth / 2 - seed.x - seed.width / 2) * c;
    const y =
      seed.y +
      seed.height / 2 +
      (menuY + destinationHeight.get() / 2 - seed.y - seed.height / 2) * c;
    // Corners (the September menus): the seed's radius grows to the menu's on
    // the corner timeline, with a bulge mid-travel so the surface reads as liquid.
    const round = Math.sin(Math.PI * Math.max(0, Math.min(1, p)));
    const r = Math.min(
      w / 2,
      h / 2,
      startRadius + (MENU_RADIUS - startRadius) * (reduced ? 1 : corners.get()) + round * Math.min(w, h) * 0.22,
    );
    return { width: w, height: h, radius: r, x: x - w / 2, y: y - h / 2 };
  });
  const shape = useAnimatedStyle(() => {
    const g = geometry.get();
    return {
      width: g.width,
      height: g.height,
      borderRadius: g.radius,
      transform: [{ translateX: g.x }, { translateY: g.y }],
    };
  });
  // Gooey: the outline (shadow and hairline) trails the surface on liquid-gooey's
  // MOVE spring and stretches toward where the surface came from, so the menu
  // pulls a short tail out of its trigger on open and swells around itself as
  // it drains back on close. Only the outline lags; the content never scales.
  const trailLeft = useDerivedValue(() => withSpring(geometry.get().x, TRAIL));
  const trailTop = useDerivedValue(() => withSpring(geometry.get().y, TRAIL));
  const trailRight = useDerivedValue(() => withSpring(geometry.get().x + geometry.get().width, TRAIL));
  const trailBottom = useDerivedValue(() => withSpring(geometry.get().y + geometry.get().height, TRAIL));
  const gooShape = useAnimatedStyle(() => {
    const g = geometry.get();
    if (reduced) return { width: g.width, height: g.height, borderRadius: g.radius, transform: [{ translateX: g.x }, { translateY: g.y }] };
    const left = g.x + Math.min(0, gooeyLag(trailLeft.get(), g.x));
    const top = g.y + Math.min(0, gooeyLag(trailTop.get(), g.y));
    const right = g.x + g.width + Math.max(0, gooeyLag(trailRight.get(), g.x + g.width));
    const bottom = g.y + g.height + Math.max(0, gooeyLag(trailBottom.get(), g.y + g.height));
    const w = right - left;
    const h = bottom - top;
    const stretch = Math.max(w - g.width, h - g.height);
    return {
      width: w,
      height: h,
      borderRadius: Math.min(w / 2, h / 2, g.radius + stretch * 0.5),
      transform: [{ translateX: left }, { translateY: top }],
    };
  });
  // Keep labels at their final screen position while the native clipping view
  // morphs around them. No text scaling or software mask bitmap on Android.
  const inversePosition = useAnimatedStyle(() => {
    const g = geometry.get();
    return { transform: [{ translateX: -g.x }, { translateY: -g.y }] };
  });
  // Content is never scaled: the liquid clips it. Opening, the labels arrive as
  // the body settles; closing, they stay until the shrinking body has closed
  // over them, so no blank surface is ever left behind.
  const contentStyle = useAnimatedStyle(() => ({
    opacity: reduced
      ? fade.get()
      : Math.min(
          attachmentExit && open ? fade.get() : 1,
          opening.get()
            ? interpolate(size.get(), [0.2, 0.6], [0, 1], "clamp")
            : interpolate(size.get(), [0.1, 0.45], [0, 1], "clamp"),
        ),
  }));
  // One handoff for every trigger, the thread "…" menu's: the material stays
  // opaque from the trigger to the open menu and back, and the trigger (its
  // glyph, or a chip's or value's own content) is redrawn on it, fading in over
  // the last quarter of the return as the real trigger hides under it. (Custom
  // triggers used to drop the material at a fifth of the way home, so the
  // surface vanished mid-contract and the chip popped in.) A long-pressed row,
  // which has no trigger to return to, and a bare trigger (a row's value, a
  // plain icon button), whose page shows through it, let the material condense
  // out of it and thin back into it; the attachment return fades at its source
  // before its picker.
  const dissolve = !hasSource || bare;
  const materialStyle = useAnimatedStyle(() => ({
    opacity: reduced
      ? fade.get()
      : dissolve
        ? opening.get()
          ? interpolate(size.get(), [0.05, 0.35], [0, 1], "clamp")
          : interpolate(size.get(), [0.15, 0.5], [0, 1], "clamp")
        : open || !attachmentExit
          ? 1
          : interpolate(size.get(), [0, 0.12], [0, 1], "clamp"),
  }));
  // The menu's shadow and hairline belong to the open surface; at the trigger's
  // size they would ring the redrawn trigger as a second outline.
  const outlineStyle = useAnimatedStyle(() => ({
    opacity: reduced ? 1 : interpolate(size.get(), [0.05, 0.35], [0, 1], "clamp"),
  }));
  const scrimStyle = useAnimatedStyle(() => ({ opacity: dim.get() }));
  const dotStyle = useAnimatedStyle(() => ({
    opacity: bare
      ? // A bare trigger is back in full before the thinning material is gone, so the two cross-fade.
        reduced
        ? 1 - fade.get()
        : interpolate(size.get(), opening.get() ? [0, 0.25] : [0.15, 0.4], [1, 0], "clamp")
      : reduced
      ? 0
      : (attachmentExit
          ? open
            ? fade.get()
            : interpolate(size.get(), [0, 0.12], [0, 1], "clamp")
          : 1) * interpolate(size.get(), [0, 0.25], [1, 0], "clamp"),
  }));
  // The trigger redrawn at the origin. A bare one is drawn above the clipping
  // shape, never inside it: the closing spring dips the shape under the
  // trigger's size, which would shave its edges for a few frames.
  const sourceBox = {
    position: "absolute" as const,
    left: origin.x,
    top: origin.y,
    width: origin.width,
    height: origin.height,
    justifyContent: "center" as const,
  };
  const sourceLayer = sourceIcon ? (
    <Animated.View pointerEvents="none" style={[sourceBox, { alignItems: "center" }, dotStyle]}>
      <Icon name={sourceIcon} />
    </Animated.View>
  ) : source != null ? (
    <Animated.View pointerEvents="none" style={[sourceBox, dotStyle]}>
      {source}
    </Animated.View>
  ) : null;
  const menuContents = (
    <>
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, materialStyle]}
      >
        {/* The kit's glass material (blur + tint on iOS; opaque `surface` on
            Android and with Reduce Transparency / Increase Contrast, so
            transcript text never bleeds through). A native GlassView cannot be
            drawn through the morphing mask, so the menu uses the fill. */}
        <View style={blurRegion}>
          <GlassFill intensity={70} />
        </View>
      </Animated.View>
      {!bare && sourceLayer}
      <Animated.View
        pointerEvents={open ? "auto" : "none"}
        accessibilityElementsHidden={!open}
        style={[
          {
            position: "absolute",
            left: menuX,
            top: menuY,
            width: menuWidth,
            maxHeight,
          },
          contentStyle,
        ]}
      >
        {/* A menu taller than the screen scrolls; its ends dissolve instead of
            being cut by the surface's edge (a mask on glass, a fade on the
            opaque Android surface). */}
        <EdgeScroll
          keyboardShouldPersistTaps="handled"
          bounces={false}
          mask={Platform.OS === "ios"}
          tone="surface"
          style={{ maxHeight }}
          onContentSizeChange={(_, h) => setContentHeight(h)}
          contentContainerStyle={{ padding: 6 }}
        >
          {children}
        </EdgeScroll>
      </Animated.View>
    </>
  );
  return (
    <Modal
      transparent
      visible={visible}
      animationType="none"
      hardwareAccelerated
      statusBarTranslucent
      navigationBarTranslucent
      onShow={() => setShown(true)}
      onRequestClose={onClose}
      onDismiss={finishDismissal}
    >
      <View
        style={{ flex: 1 }}
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={dismissLabel}
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        >
          {scrim && (
            <Animated.View
              pointerEvents="none"
              style={[
                StyleSheet.absoluteFill,
                { backgroundColor: colors.scrimLight },
                scrimStyle,
              ]}
            />
          )}
        </Pressable>
        <Animated.View
          pointerEvents="box-none"
          style={[StyleSheet.absoluteFill, anchorStyle]}
        >
          {lifted != null && (
            <Animated.View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[
                {
                  position: "absolute",
                  left: origin.x,
                  top: origin.y,
                  width: origin.width,
                  height: origin.height,
                  borderRadius: originRadius ?? 0,
                  overflow: "hidden",
                },
                scrimStyle,
              ]}
            >
              {lifted}
            </Animated.View>
          )}
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, materialStyle, outlineStyle]}
          >
            <Animated.View
              style={[
                {
                  position: "absolute",
                  top: 0,
                  left: 0,
                  boxShadow: "0 8px 36px #00000025",
                  borderWidth: 0.5,
                  borderColor: colors.line,
                  // Opaque material (Android, Reduce Transparency): the tail is
                  // the same surface, so it reads as the liquid itself.
                  backgroundColor: glass.mode === "solid" ? colors.surface : undefined,
                },
                gooShape,
              ]}
            />
          </Animated.View>
          {Platform.OS === "android" ? (
            <Animated.View
              style={[
                { position: "absolute", top: 0, left: 0, overflow: "hidden" },
                shape,
              ]}
            >
              <Animated.View
                style={[
                  { position: "absolute", top: 0, left: 0, width, height },
                  inversePosition,
                ]}
              >
                {menuContents}
              </Animated.View>
            </Animated.View>
          ) : (
            <MaskedView
              androidRenderingMode="software"
              pointerEvents="box-none"
              style={blurRegion}
              maskElement={
                <View
                  style={{
                    position: "absolute",
                    left: -blurLeft,
                    top: -blurTop,
                    width,
                    height,
                  }}
                >
                  <Animated.View
                    style={[
                      {
                        position: "absolute",
                        top: 0,
                        left: 0,
                        backgroundColor: "black",
                      },
                      shape,
                    ]}
                  />
                </View>
              }
            >
              <View
                style={{
                  position: "absolute",
                  left: -blurLeft,
                  top: -blurTop,
                  width,
                  height,
                }}
              >
                {menuContents}
              </View>
            </MaskedView>
          )}
          {bare && sourceLayer}
        </Animated.View>
      </View>
    </Modal>
  );
}
