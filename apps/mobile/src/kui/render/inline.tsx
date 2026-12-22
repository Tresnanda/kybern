// A sentence with small marks in it. Code and weight are native text runs, so the sentence wraps and selects as prose.
// With a mark native text cannot hold (`Badge`, `Kbd`, `Icon`), its words are laid out one by one, so the line still
// breaks between words and not around whole runs.
import type { ReactNode } from "react";
import { View, type StyleProp, type TextStyle } from "react-native";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { T } from "../../ui/primitives";
import { Text } from "../../ui/Text";
import { MONO, useTheme, useType, type TypeRole } from "../../ui/theme";
import { alpha, useTextFactor } from "./context";
import { UiNodeView } from "./Node";
import { str, textOf } from "./props";

const MARKS = new Set(["Badge", "Kbd", "Icon"]);
/** One line of code, which a sentence can hold. */
const inlineCode = (node: UiNode): node is UiElement => node.kind === "element" && node.type === "Code" && !(str(node.props, "code") ?? textOf(node.children)).trim().includes("\n");
/** Whether these children are one sentence. */
export const isSentence = (nodes: readonly UiNode[]) => nodes.some((n) => n.kind === "text" && n.text.trim()) && nodes.some((n) => n.kind === "element") && fitsLine(nodes);
const fitsLine = (nodes: readonly UiNode[]) => nodes.every((n) => n.kind === "text" || (n.kind === "element" && (MARKS.has(n.type) || n.type === "Text" || inlineCode(n))));
/** Whether a table cell reads as text: a badge and its words are one line, and a piece of code alone is no code box. */
export const isCellLine = (nodes: readonly UiNode[]) => isSentence(nodes) || (nodes.some(inlineCode) && fitsLine(nodes));

const WEIGHT: Record<string, TextStyle["fontWeight"]> = { medium: "500", semibold: "600", bold: "700" };

export function Sentence({ nodes, variant, style }: { nodes: readonly UiNode[]; variant: TypeRole; style?: StyleProp<TextStyle> }) {
  const { colors, dark } = useTheme();
  const factor = useTextFactor();
  const size = useType()[variant].fontSize;
  const code: TextStyle = { backgroundColor: alpha(colors.ink, dark ? 0.12 : 0.06) };
  // Room beside the word inside its wash: a space at half size.
  const edge = <Text style={{ fontSize: size * 0.6 }}>{"\u00a0"}</Text>;
  const run = (node: UiNode, key: string | number): ReactNode => {
    if (node.kind === "error") return null;
    if (node.kind === "text") return node.text.replace(/\s+/g, " ");
    if (node.type === "Code")
      return (
        <Text key={key} style={code}>
          {edge}
          <Text style={{ fontFamily: MONO, fontSize: size * 0.88 }}>{(str(node.props, "code") ?? textOf(node.children)).trim().replace(/ /g, "\u00a0")}</Text>
          {edge}
        </Text>
      );
    return (
      <Text key={key} style={{ fontWeight: WEIGHT[str(node.props, "weight", "")] }}>
        {node.children.map(run)}
      </Text>
    );
  };
  if (!nodes.some((n) => n.kind === "element" && MARKS.has(n.type)))
    return (
      <T variant={variant} selectable style={style}>
        {nodes.map(run)}
      </T>
    );
  const parts: ReactNode[] = [];
  const space = 4.5 * factor;
  nodes.forEach((node, i) => {
    const next = nodes[i + 1];
    if (node.kind === "element" && (MARKS.has(node.type) || node.type === "Code")) {
      const gap = next?.kind === "text" ? /^\s/.test(next.text) : !!next;
      parts.push(
        <View key={node.id} style={{ marginEnd: gap ? space : 0, flexShrink: 1 }}>
          {node.type === "Code" ? <T variant={variant}>{run(node, 0)}</T> : <UiNodeView node={node} />}
        </View>,
      );
      return;
    }
    const weight = node.kind === "element" ? WEIGHT[str(node.props, "weight", "")] : undefined;
    const text = node.kind === "text" ? node.text : node.kind === "element" ? textOf(node.children) : "";
    for (const [w, word] of [...text.matchAll(/\S+\s*/g)].entries())
      parts.push(
        <T key={`${node.id}:${w}`} variant={variant} style={[style, weight ? { fontWeight: weight } : null, { marginEnd: /\s$/.test(word[0]) ? space : 0 }]}>
          {word[0].trimEnd()}
        </T>,
      );
  });
  return (
    <View accessible accessibilityLabel={textOf(nodes).replace(/\s+/g, " ").trim()} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
      {parts}
    </View>
  );
}
