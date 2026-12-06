// EdgeScroll: a short scroller inside a card or panel (the composer's
// suggestions, a menu that scrolls, a capped list under a header) whose ends
// dissolve instead of being cut by the panel's edge or its header.
//
//   ┌ header (Skills            ✕) ┐
//   │ ░░░ fade, shown once scrolled │  top edge: clear at rest
//   │ row                           │
//   │ row                           │
//   │ ░░░ fade, while more below    │  bottom edge: clear at the end
//   └───────────────────────────────┘
//
// Two ways to dissolve, never a blur (the card is the one material layer):
//   fade (default)  `ProgressiveEdge` in the card's opaque colour, on the UI thread.
//   mask            an alpha mask over the content, for a card on glass, where a
//                   colour fade would read as a band. Its ends follow the scroll
//                   through state, which changes only when an end is reached.
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { useState, type PropsWithChildren } from "react";
import { ScrollView, StyleSheet, View, type NativeScrollEvent, type ScrollViewProps, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import { ProgressiveEdge } from "./ProgressiveEdge";
import type { Colors } from "../theme";

export const EDGE_SCROLL_FADE = 14;
/** How far past an end the content must be before that end dissolves. */
const SLACK = 2;

type Props = PropsWithChildren<
  Omit<ScrollViewProps, "onScroll" | "style"> & {
    /** The colour of the card the list sits on (fade mode). */
    tone?: keyof Pick<Colors, "background" | "grouped" | "surface">;
    color?: string;
    fade?: number;
    /** Dissolve through an alpha mask (a card on glass) instead of a colour fade. */
    mask?: boolean;
    /** The scroller's own box (`maxHeight`, `flex`). */
    style?: StyleProp<ViewStyle>;
  }
>;

export function EdgeScroll(props: Props) {
  return props.mask ? <MaskScroll {...props} /> : <FadeScroll {...props} />;
}

function FadeScroll({ children, tone = "surface", color, fade = EDGE_SCROLL_FADE, style, contentContainerStyle, mask: _mask, onContentSizeChange, ...props }: Props) {
  const top = useSharedValue(0);
  // Points left to scroll below the viewport: the bottom fade shows while there are any.
  const below = useSharedValue(0);
  const size = useSharedValue({ content: 0, frame: 0 });
  const onScroll = useAnimatedScrollHandler((event) => {
    top.set(event.contentOffset.y);
    below.set(Math.max(0, event.contentSize.height - event.layoutMeasurement.height - event.contentOffset.y));
  });
  const measure = (content: number, frame: number) => {
    size.set({ content, frame });
    below.set(Math.max(0, content - frame - top.get()));
  };
  return (
    <View style={style}>
      <Animated.ScrollView
        {...props}
        style={{ flexGrow: 0, flexShrink: 1 }}
        contentContainerStyle={contentContainerStyle}
        onScroll={onScroll}
        scrollEventThrottle={16}
        onContentSizeChange={(w, height) => {
          measure(height, size.get().frame);
          onContentSizeChange?.(w, height);
        }}
        onLayout={(event) => measure(size.get().content, event.nativeEvent.layout.height)}
      >
        {children}
      </Animated.ScrollView>
      <ProgressiveEdge edge="top" height={fade} tone={tone} color={color} blur={false} scrollY={top} />
      <ProgressiveEdge edge="bottom" height={fade} tone={tone} color={color} blur={false} scrollY={below} />
    </View>
  );
}

function MaskScroll({ children, fade = EDGE_SCROLL_FADE, style, contentContainerStyle, tone: _tone, color: _color, mask: _mask, onContentSizeChange, ...props }: Props) {
  const [frame, setFrame] = useState(0);
  const [content, setContent] = useState(0);
  const [ends, setEnds] = useState({ top: false, bottom: false });
  const update = (offset: number, contentHeight: number, frameHeight: number) => {
    const next = { top: offset > SLACK, bottom: contentHeight - frameHeight - offset > SLACK };
    setEnds((old) => (old.top === next.top && old.bottom === next.bottom ? old : next));
  };
  const onScroll = ({ nativeEvent: e }: { nativeEvent: NativeScrollEvent }) =>
    update(e.contentOffset.y, e.contentSize.height, e.layoutMeasurement.height);
  const scroller = (
    <ScrollView
      {...props}
      style={{ flexGrow: 0, flexShrink: 1 }}
      contentContainerStyle={contentContainerStyle}
      onScroll={onScroll}
      scrollEventThrottle={32}
      onContentSizeChange={(w, h) => {
        setContent(h);
        update(0, h, frame);
        onContentSizeChange?.(w, h);
      }}
      onLayout={(event) => {
        const h = event.nativeEvent.layout.height;
        setFrame(h);
        update(0, content, h);
      }}
    >
      {children}
    </ScrollView>
  );
  // Nothing to scroll: no mask, so a short list costs nothing.
  if (!frame || content <= frame + SLACK) return <View style={style}>{scroller}</View>;
  const f = Math.min(0.45, fade / frame);
  return (
    <View style={style}>
      <MaskedView
        style={{ flexGrow: 0, flexShrink: 1 }}
        maskElement={
          <LinearGradient
            colors={[ends.top ? "#0000" : "#000", "#000", "#000", ends.bottom ? "#0000" : "#000"]}
            locations={[0, f, 1 - f, 1]}
            style={StyleSheet.absoluteFill}
          />
        }
      >
        {scroller}
      </MaskedView>
    </View>
  );
}
