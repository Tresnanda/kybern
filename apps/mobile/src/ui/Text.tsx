// The app's `Text` and `TextInput`. iOS: React Native's own (the system SF
// font). Android: the same components with Inter mapped from each style's
// `fontWeight` and `fontSize` (`fontFamily.ts`), so no Roboto reaches the
// screen. Import these, never `Text`/`TextInput` from "react-native"
// (`tests/fonts.test.mjs` checks).
import { createContext, forwardRef, useContext, type ComponentRef } from "react";
import {
  Platform,
  Text as NativeText,
  TextInput as NativeTextInput,
  StyleSheet,
  type StyleProp,
  type TextInputProps,
  type TextProps,
  type TextStyle,
} from "react-native";
import { interFamily, interTracking } from "./fontFamily";
import { useTheme } from "./theme";

/** True inside a Text: a nested span inherits its parent's family unless it sets its own weight. */
const InText = createContext(false);

/**
 * The style with Inter applied. A family someone chose (MONO) stays. A nested
 * span changes family only when it sets a weight. The family carries the
 * weight, so `fontWeight` is reset and Android never synthesises a bold.
 * Headings (20 pt and up) take Inter's tracking in place of the tighter values
 * tuned for SF; an explicit 0 or positive spacing (inputs, labels) stays.
 */
export function withInter(style: StyleProp<TextStyle>, nested = false): StyleProp<TextStyle> {
  const flat = (StyleSheet.flatten(style) ?? {}) as TextStyle;
  // A chosen family (MONO) stays, and so does one this already set (its weight is reset to "normal").
  if (flat.fontFamily && (!flat.fontFamily.startsWith("Inter") || flat.fontWeight == null || flat.fontWeight === "normal"))
    return style;
  if (nested && flat.fontWeight == null) return style;
  const size = flat.fontSize ?? (nested ? undefined : 14);
  return [
    style,
    {
      fontFamily: interFamily(flat.fontWeight, size),
      fontWeight: "normal",
      ...(size && !nested && (flat.letterSpacing == null || flat.letterSpacing < 0)
        ? { letterSpacing: interTracking(size) }
        : null),
    },
  ];
}

const AndroidText = forwardRef<ComponentRef<typeof NativeText>, TextProps>(function AndroidText(props, ref) {
  const nested = useContext(InText);
  return (
    <InText.Provider value>
      <NativeText {...props} ref={ref} style={withInter(props.style, nested)} />
    </InText.Provider>
  );
});

const AndroidTextInput = forwardRef<ComponentRef<typeof NativeTextInput>, TextInputProps>(
  function AndroidTextInput(props, ref) {
    const { colors } = useTheme();
    // No Material underline, and the caret, handles and highlight in the app's accent rather than the system teal.
    return (
      <NativeTextInput
        underlineColorAndroid="transparent"
        selectionColor={colors.accent}
        {...props}
        ref={ref}
        style={withInter(props.style)}
      />
    );
  },
);

export const Text = (Platform.OS === "android" ? AndroidText : NativeText) as typeof NativeText;
export const TextInput = (Platform.OS === "android" ? AndroidTextInput : NativeTextInput) as typeof NativeTextInput;
/** The instance types, for refs (`useRef<TextInput>(null)`). */
export type Text = NativeText;
export type TextInput = NativeTextInput;
