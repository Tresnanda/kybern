// FloatingHeader: chrome without a bar. Left, centre and right slots float over
// the content (glass circles, a title pill), the content scrolls underneath,
// and a ProgressiveEdge softens it where it meets the chrome.
//
//   ┌ safe area ───────────────────────────────────────────┐
//   │ (‹)        ( ✳ Thread title… )              (…)      │  52 pt row, 16 pt sides
//   │ children: banners that belong to the header          │
//   └ edge: dense at the status bar, clear 24 pt below ────┘
//
// The header measures itself and reports its height (`onHeight`, and the
// ChromeProvider when there is one), so the list insets its content by the
// real height. The centre slot takes the room between the sides and centres
// its content there; a pill in it truncates instead of overlapping a button.
// iPad windows keep clear of the window controls.
import { useState, type PropsWithChildren, type ReactNode } from "react";
import { View } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useChromePublish, useWindowControlsInset } from "../ChromeBar";
import { ProgressiveEdge } from "./ProgressiveEdge";

/** How far the edge reaches below the header. */
export const HEADER_EDGE_SPILL = 24;
/** The header row: 44 pt controls with 4 pt above and below. */
export const HEADER_ROW = 52;

export function FloatingHeader({
  left,
  center,
  right,
  children,
  scrollY,
  edge = true,
  onHeight,
  avoidWindowControls = true,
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
}>) {
  const insets = useSafeAreaInsets();
  const windowControls = useWindowControlsInset();
  const publish = useChromePublish();
  const [height, setHeight] = useState(insets.top + HEADER_ROW);
  return (
    <>
      {edge && (
        <ProgressiveEdge
          edge="top"
          height={height + HEADER_EDGE_SPILL}
          solid={insets.top}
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
            paddingHorizontal: 16,
            gap: 8,
          }}
        >
          {left}
          <View pointerEvents="box-none" style={{ flex: 1, minWidth: 0, alignItems: "center" }}>
            {center}
          </View>
          {right}
        </View>
        {children}
      </View>
    </>
  );
}
