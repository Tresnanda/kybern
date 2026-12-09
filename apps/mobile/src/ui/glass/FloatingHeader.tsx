// FloatingHeader: chrome without a bar. Left, centre and right slots float over
// the content (glass circles, a title pill), the content scrolls underneath,
// and a ProgressiveEdge softens it where it meets the chrome.
//
//   ┌ safe area ───────────────────────────────────────────┐
//   │ (‹)        ( ✳ Thread title… )              (…)      │  52 pt row, 16 pt sides
//   │ children: banners that belong to the header          │
//   └ edge: solid at the status bar, clear 32 pt below ────┘
//
// The header measures itself and reports its height (`onHeight`, and the
// ChromeProvider when there is one), so the list insets its content by the
// real height. The centre slot lives in the room between the side groups (plus
// CENTER_GAP each side) and is nudged toward the header's true centre as far as
// that room allows: centred on the screen when it fits, never squeezed by the
// wider side on both edges (Home's wordmark beside a three-button capsule), and a
// long title pill still hugs, truncates and keeps breathing room from the circles.
// iPad windows keep clear of the window controls.
import { useState, type PropsWithChildren, type ReactNode } from "react";
import { View } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useChromePublish, useWindowControlsInset } from "../ChromeBar";
import { ProgressiveEdge } from "./ProgressiveEdge";

/** How far the edge reaches below the header. */
export const HEADER_EDGE_SPILL = 32;
/** The header row: 44 pt controls with 4 pt above and below. */
export const HEADER_ROW = 52;
/** Room between the centre slot and the nearest side control. */
const CENTER_GAP = 16;
/** Side padding of the header row. */
const SIDE = 16;

export function FloatingHeader({
  left,
  center,
  right,
  children,
  scrollY,
  edge = true,
  onHeight,
  avoidWindowControls = true,
  solidRow = false,
}: PropsWithChildren<{
  left?: ReactNode;
  center?: ReactNode;
  right?: ReactNode;
  /** The list's scroll offset: the edge stays clear at rest and fills as content passes under. */
  scrollY?: SharedValue<number>;
  /** Draw the progressive edge (off when the screen draws its own). */
  edge?: boolean;
  onHeight?: (height: number) => void;
  avoidWindowControls?: boolean;
  /** Hold the edge solid through the header row too, so text scrolling under a centred title never shows through it. */
  solidRow?: boolean;
}>) {
  const insets = useSafeAreaInsets();
  const windowControls = useWindowControlsInset();
  const publish = useChromePublish();
  const [height, setHeight] = useState(insets.top + HEADER_ROW);
  // Measured side widths; a first guess of one 44 pt circle until they report.
  const [leftWidth, setLeftWidth] = useState(44);
  const [rightWidth, setRightWidth] = useState(44);
  const leading = (avoidWindowControls ? windowControls : 0) + SIDE + (left ? leftWidth : 0);
  const trailing = SIDE + (right ? rightWidth : 0);
  // The free room's width and the centre content's natural width (it truncates past the room).
  const [room, setRoom] = useState(0);
  const [content, setContent] = useState(0);
  // Shift from the room's centre to the header's centre, clamped so the content stays in the room.
  const want = (trailing - leading) / 2;
  const slack = Math.max(0, (room - content) / 2);
  const shift = Math.max(-slack, Math.min(slack, want));
  return (
    <>
      {edge && (
        <ProgressiveEdge
          edge="top"
          height={height + HEADER_EDGE_SPILL}
          solid={solidRow ? Math.max(insets.top, height - 8) : insets.top}
          scrollY={scrollY}
        />
      )}
      <View
        pointerEvents="box-none"
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.height);
          setHeight(next);
          publish("top", next);
          onHeight?.(next);
        }}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          paddingTop: insets.top + 4,
          paddingStart: avoidWindowControls ? windowControls : 0,
        }}
      >
        <View
          pointerEvents="box-none"
          style={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: HEADER_ROW - 4,
            paddingBottom: 4,
            paddingHorizontal: SIDE,
            gap: 8,
          }}
        >
          {left ? (
            <View pointerEvents="box-none" onLayout={(e) => setLeftWidth(Math.round(e.nativeEvent.layout.width))}>
              {left}
            </View>
          ) : null}
          <View pointerEvents="none" style={{ flex: 1 }} />
          {right ? (
            <View pointerEvents="box-none" onLayout={(e) => setRightWidth(Math.round(e.nativeEvent.layout.width))}>
              {right}
            </View>
          ) : null}
          {center ? (
            <View
              pointerEvents="box-none"
              style={{
                position: "absolute",
                top: 0,
                bottom: 4,
                // The row starts after the window-controls padding; measure from the header's edges.
                start: -(avoidWindowControls ? windowControls : 0) + leading + CENTER_GAP,
                end: trailing + CENTER_GAP,
                alignItems: "center",
                justifyContent: "center",
              }}
              onLayout={(e) => setRoom(Math.round(e.nativeEvent.layout.width))}
            >
              <View
                pointerEvents="box-none"
                style={{ maxWidth: "100%", opacity: room ? 1 : 0, transform: [{ translateX: shift }] }}
                onLayout={(e) => setContent(Math.round(e.nativeEvent.layout.width))}
              >
                {center}
              </View>
            </View>
          ) : null}
        </View>
        {children}
      </View>
    </>
  );
}
