// A token in running text (`@image1`, `$review`, `@Release notes`): accent-coloured text led by its kind's glyph, never a
// tinted block, like the desktop's `InlineTokenIcon`. `markerWidth` keeps the marker's width for a paint layer that must line up
// with a native text field (the Android composer): the glyph takes the marker's own measured width.
import { View } from "react-native";
import { NOTE_MENTION_PREFIX } from "../../../../packages/kybern-client/src/userInput";
import type { ContentPart } from "../state/protocol";
import type { IconName } from "./icons";
import { Icon } from "./primitives";
import { Text } from "./Text";
import { useTheme } from "./theme";

/** The glyph a token leads with, by what it names. */
export function tokenIcon(part: ContentPart | null | undefined, text: string): IconName {
  switch (part?.type) {
    case "attachment":
      return part.media_type.startsWith("image/") ? "photo" : "doc.text";
    case "file_mention":
      return "doc.text";
    case "skill":
      return "book";
    case "thread_reference":
      return "text.bubble";
    case "mention":
      if (part.path.startsWith(NOTE_MENTION_PREFIX)) return "square.and.pencil";
      if (part.path.startsWith("kybern://task/")) return "checklist";
      if (part.path === "kybern://computer") return "laptopcomputer";
      return "puzzlepiece.extension";
  }
  return text.startsWith("@image") ? "photo" : text.startsWith("$") ? "book" : "doc.text";
}

/** The glyph's size for 17 pt body text: about one marker wide, sitting on the line. */
const GLYPH = 15;

export function InlineToken({ text, part, markerWidth }: { text: string; part?: ContentPart | null; markerWidth?: number }) {
  const { colors } = useTheme();
  const marker = /^[@$]/.test(text) ? text[0]! : "";
  const icon = <Icon name={tokenIcon(part, text)} size={GLYPH} color={colors.accent} />;
  // Over a native field (the Android composer) the glyph takes exactly the marker's measured width, so every
  // character after it stays where the field draws it.
  if (markerWidth !== undefined)
    return (
      <Text style={{ color: colors.accent }}>
        {marker ? (
          <View style={{ width: markerWidth, height: GLYPH, alignItems: "center", transform: [{ translateY: 2 }] }}>{icon}</View>
        ) : null}
        {text.slice(marker.length)}
      </Text>
    );
  return (
    <Text style={{ color: colors.accent }}>
      <View style={{ paddingEnd: 3, transform: [{ translateY: 2 }] }}>{icon}</View>
      {text.slice(marker.length)}
    </Text>
  );
}
