// A few mutually exclusive values on one capsule track. The chosen segment is a
// raised, solid thumb that slides to the new value on the `SELECT` spring (no
// recoil: a tap carries no energy) with a selection haptic. Same shape, shadow and
// motion on both platforms; no entrance animation, and Reduce Motion moves the
// thumb without travel. Every segment is a full-height touch target.
//
// The thumb is an absolute, childless layer, so moving it never lays out the
// labels; its width only changes when the track is resized.
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { SELECT } from "../components/liquid/motion";
import { haptics } from "./haptics";
import { Icon, T, Tap, type IconName } from "./primitives";
import { radius, useTheme } from "./theme";

const PAD = 3;
const GAP = 2;

export function Segmented<V extends string>({
  options,
  value,
  onChange,
  disabled,
  label,
  compact = false,
}: {
  /** `icon`: a 15 pt glyph before the label; `spoken`: the segment's name when the label is terse ("Agents, 18"). */
  options: readonly { value: V; label: string; disabled?: boolean; icon?: IconName; spoken?: string }[];
  value: V;
  onChange: (value: V) => void;
  disabled?: boolean;
  /** What the control chooses, for screen readers ("Before starting work"). */
  label: string;
  /** A 32 pt track for list filters under a header; each segment still answers a 44 pt touch. */
  compact?: boolean;
}) {
  const { colors, dark } = useTheme();
  const [width, setWidth] = useState(0);
  const index = options.findIndex((option) => option.value === value);
  const count = Math.max(1, options.length);
  const segment = width ? (width - PAD * 2 - GAP * (count - 1)) / count : 0;
  const x = useSharedValue(0);
  const placed = useRef(false);
  useEffect(() => {
    if (!segment || index < 0) return;
    const target = PAD + index * (segment + GAP);
    // The first placement (and a resize) lands without travel: no entrance animation.
    x.set(placed.current ? withSpring(target, SELECT) : target);
    placed.current = true;
  }, [index, segment, x]);
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));
  const height = compact ? 32 : 40;
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      onLayout={({ nativeEvent }) => {
        const next = nativeEvent.layout.width;
        if (next !== width) {
          placed.current = false;
          setWidth(next);
        }
      }}
      style={{ flexDirection: "row", padding: PAD, gap: GAP, borderRadius: radius.full, backgroundColor: colors.raised }}
    >
      {segment > 0 && index >= 0 && (
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: PAD,
              left: 0,
              width: segment,
              height,
              borderRadius: radius.full,
              backgroundColor: dark ? colors.line : colors.surface,
              // A drawn shadow, not elevation: the same soft lift on both platforms.
              boxShadow: dark ? undefined : "0 1px 3px #0000001f, 0 1px 1px #0000000a",
            },
            thumb,
          ]}
        />
      )}
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Tap
            key={option.value}
            label={option.spoken ?? option.label}
            selected={selected}
            disabled={disabled || option.disabled}
            feedback="none"
            hitSlop={compact ? { top: 6, bottom: 6 } : undefined}
            onPress={() => {
              if (selected) return;
              haptics.select();
              onChange(option.value);
            }}
            style={{
              flex: 1,
              minHeight: height,
              height,
              paddingHorizontal: 6,
              flexDirection: option.icon ? "row" : undefined,
              gap: option.icon ? 6 : undefined,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.full,
            }}
          >
            {option.icon ? <Icon name={option.icon} size={15} color={selected ? colors.ink : colors.secondary} /> : null}
            <T
              variant="caption"
              tone={selected ? "ink" : "secondary"}
              numberOfLines={1}
              style={[{ fontVariant: ["tabular-nums"] }, selected ? { fontWeight: "600" } : { fontWeight: "500" }]}
            >
              {option.label}
            </T>
          </Tap>
        );
      })}
    </View>
  );
}
