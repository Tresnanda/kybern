// Search for list screens: September's in-content field on both platforms, a
// raised 15 pt-rounded capsule with the magnifier and a clear button.
import { useRef } from "react";
import { TextInput, View } from "react-native";
import { Icon, Tap } from "./primitives";
import { maxScale, space, useType, useTheme } from "./theme";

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

/** A list screen's search: the SearchField where you place it, above the list. */
export function ListSearch(props: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  onSubmit?: () => void;
}) {
  return <SearchField {...props} />;
}
