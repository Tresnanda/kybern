// Search for list screens: September's in-content field on both platforms, a
// raised 15 pt-rounded capsule with the magnifier and a clear button.
import { useRef } from "react";
import { View } from "react-native";
import { Icon, Tap } from "./primitives";
import { maxScale, radius, space, useType, useTheme } from "./theme";
import { TextInput } from "./Text";

/** An in-content search field: magnifier, text, clear button. */
export function SearchField({
  value,
  onChangeText,
  placeholder,
  onSubmit,
  autoFocus,
  fill,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  onSubmit?: () => void;
  autoFocus?: boolean;
  /** Field fill; on a `grouped` page use `surface` so it reads as a field. */
  fill?: string;
}) {
  const { colors } = useTheme();
  const typography = useType();
  const input = useRef<TextInput>(null);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        paddingStart: 13,
        borderRadius: 15,
        backgroundColor: fill ?? colors.raised,
      }}
    >
      <Icon name="magnifyingglass" size={18} color={colors.secondary} />
      <TextInput
        ref={input}
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmit}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        selectionColor={colors.accent}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="never"
        accessibilityLabel={placeholder}
        maxFontSizeMultiplier={maxScale("body")}
        underlineColorAndroid="transparent"
        style={[
          typography.body,
          { flex: 1, color: colors.ink, paddingVertical: 10, letterSpacing: 0 },
        ]}
      />
      {value ? (
        <Tap
          label="Clear search"
          feedback="none"
          onPress={() => {
            onChangeText("");
            input.current?.focus();
          }}
          style={{ alignItems: "center" }}
        >
          <Icon name="xmark.circle" size={17} color={colors.muted} />
        </Tap>
      ) : (
        <View style={{ width: space.md }} />
      )}
    </View>
  );
}

/**
 * The compact search at the top of a sheet or a short list: a 36 pt capsule (34
 * in the model sheet) with the magnifier and a clear button, no label above it;
 * the placeholder is its spoken name. The clear button keeps a 44 pt target.
 */
export function SheetSearch({
  value,
  onChangeText,
  placeholder,
  onSubmit,
  onFocus,
  autoFocus,
  height = 36,
  fill,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  onSubmit?: () => void;
  onFocus?: () => void;
  autoFocus?: boolean;
  height?: number;
  fill?: string;
}) {
  const { colors } = useTheme();
  const typography = useType();
  const input = useRef<TextInput>(null);
  const slop = Math.max(0, (44 - height) / 2);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        height,
        paddingStart: 12,
        borderRadius: radius.full,
        backgroundColor: fill ?? colors.raised,
      }}
    >
      <Icon name="magnifyingglass" size={15} color={colors.secondary} />
      <TextInput
        ref={input}
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmit}
        onFocus={onFocus}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        selectionColor={colors.accent}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="never"
        accessibilityLabel={placeholder}
        maxFontSizeMultiplier={maxScale("body")}
        underlineColorAndroid="transparent"
        style={[typography.subhead, { flex: 1, color: colors.ink, paddingVertical: 0, letterSpacing: 0 }]}
      />
      {value ? (
        <Tap
          label="Clear search"
          feedback="none"
          hitSlop={{ top: slop, bottom: slop }}
          onPress={() => {
            onChangeText("");
            input.current?.focus();
          }}
          style={{ alignItems: "center" }}
        >
          <Icon name="xmark.circle" size={16} color={colors.muted} />
        </Tap>
      ) : (
        <View style={{ width: space.md }} />
      )}
    </View>
  );
}

/** A list screen's search: the SearchField where you place it, above the list. */
export function ListSearch(props: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  onSubmit?: () => void;
}) {
  return <SearchField {...props} />;
}
