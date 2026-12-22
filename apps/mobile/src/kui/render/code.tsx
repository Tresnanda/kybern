// Code in a block: `CodeLines` are lines on whatever surface holds them (a project row's excerpt), one line each, long
// lines scrolling sideways together; `CodeBox` is a `Code` part, the same lines on the code surface with Copy where the
// eye ends. A command is one row, wrapped so all of it is read before it is copied; no header says what it is.
import * as Clipboard from "expo-clipboard";
import { useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { codeTokens } from "../../ui/codeTokens";
import { IconButton, T } from "../../ui/primitives";
import { Text } from "../../ui/Text";
import { radius, useTheme, useType } from "../../ui/theme";
import { alpha, useTextFactor } from "./context";
import { LeftOut } from "./leftOut";
import { textWidth } from "./metrics";
import { useInset } from "./surface";

export type CodeLine = { text: string; number?: number; kind?: "add" | "del" | "hunk" | "plain" };

export function CodeLines({ lines, language, pad, more = 0, wrap = false }: { lines: readonly CodeLine[]; language: string; pad: number; more?: number; wrap?: boolean }) {
  const { colors, dark } = useTheme();
  const { mono } = useType();
  const factor = useTextFactor();
  const numbered = lines.some((l) => l.number !== undefined);
  const gutter = numbered ? Math.ceil(textWidth(String(Math.max(...lines.map((l) => l.number ?? 0))), 12) * factor) + 12 : 0;
  const palette = { plain: colors.ink, comment: colors.secondary, string: dark ? "#A6D7A5" : "#286A38", keyword: dark ? "#C7B4FA" : "#6E3A9F", number: dark ? "#EBC08C" : "#945018" };
  const wash = { add: `${colors.positive}${dark ? "29" : "1A"}`, del: `${colors.negative}${dark ? "29" : "1A"}`, hunk: undefined, plain: undefined };
  const type = { ...mono, fontSize: mono.fontSize - 0.5, lineHeight: mono.lineHeight - 2 };
  if (wrap)
    return (
      <Text selectable maxFontSizeMultiplier={1.6} style={[type, { paddingStart: pad, color: colors.ink }]}>
        {codeTokens(lines.map((l) => l.text).join("\n") || " ", language).map((token, t) => (
          <Text key={t} style={{ color: palette[token.kind] }}>
            {token.text}
          </Text>
        ))}
      </Text>
    );
  return (
    <>
      <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} contentContainerStyle={{ minWidth: "100%" }}>
        <View onStartShouldSetResponder={() => true} onResponderTerminationRequest={() => false} style={{ flexGrow: 1 }}>
          {lines.map((line, i) => (
            <View key={i} style={{ flexDirection: "row", paddingHorizontal: pad, backgroundColor: wash[line.kind ?? "plain"] }}>
              {numbered ? (
                <Text maxFontSizeMultiplier={1.6} style={[type, { width: gutter, color: colors.muted, fontSize: 12 }]}>
                  {line.number ?? ""}
                </Text>
              ) : null}
              <Text selectable maxFontSizeMultiplier={1.6} style={[type, { color: line.kind === "hunk" ? colors.secondary : colors.ink }]}>
                {line.kind === "hunk" || !language
                  ? line.text || " "
                  : codeTokens(line.text || " ", language).map((token, t) => (
                      <Text key={t} style={{ color: palette[token.kind] }}>
                        {token.text}
                      </Text>
                    ))}
              </Text>
            </View>
          ))}
        </View>
      </ScrollView>
      {more > 0 ? (
        <T variant="footnote" tone="secondary" style={{ paddingHorizontal: pad, paddingTop: 6 }}>
          {more === 1 ? "1 more line" : `${more.toLocaleString("en-US")} more lines`}
        </T>
      ) : null}
    </>
  );
}

/** Patch lines without the file headers, each with its kind; the sign is the tint. */
export function patchLines(patch: string): CodeLine[] {
  return patch
    .split("\n")
    .filter((l) => l && !/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |\\ No newline)/.test(l))
    .map((l): CodeLine => {
      const text = l.replace(/\t/g, "  ");
      return l.startsWith("@@") ? { text: text.replace(/^@@ .*? @@ ?/, "") || "…", kind: "hunk" } : l[0] === "+" ? { text: text.slice(1), kind: "add" } : l[0] === "-" ? { text: text.slice(1), kind: "del" } : { text: text.replace(/^ /, ""), kind: "plain" };
    });
}

const PAD = 16;

export function CodeBox({ text, language }: { text: string; language: string }) {
  const { colors, dark } = useTheme();
  const inset = useInset();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const all = useMemo((): CodeLine[] => (/^(diff|patch)$/i.test(language) ? patchLines(text) : text.split("\n").map((line) => ({ text: line.replace(/\t/g, "  ") }))), [text, language]);
  const lines = all.length > UI_DRAW.codeLines ? all.slice(0, UI_DRAW.codeLines) : all;
  const one = lines.length === 1;
  return (
    <View style={{ flexDirection: "row", alignItems: one ? "center" : "flex-start", minWidth: 0, borderRadius: inset ? radius.sm : radius.md, borderCurve: "continuous", overflow: "hidden", backgroundColor: inset ? alpha(colors.ink, dark ? 0.07 : 0.05) : colors.code }}>
      <View style={{ flex: 1, minWidth: 0, paddingVertical: 13 }}>
        <CodeLines lines={lines} language={language.toLowerCase()} pad={PAD} wrap={one} />
        {lines.length < all.length ? (
          <View style={{ paddingHorizontal: PAD }}>
            <LeftOut shown={lines.length} total={all.length} noun="lines" />
          </View>
        ) : null}
      </View>
      <IconButton name={copied ? "checkmark" : "doc.on.doc"} label={copied ? "Copied" : "Copy code"} size={18} color={copied ? colors.accent : colors.secondary} onPress={() => void Clipboard.setStringAsync(text).then(() => setCopied(true), () => {})} />
    </View>
  );
}
