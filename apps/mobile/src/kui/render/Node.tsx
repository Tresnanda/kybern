// One Kybern UI node → its renderer. Nodes keep their object identity while unchanged (the runtime shares structure
// between commits), so `UiNodeView` is memoised on the node reference: a streaming update redraws only the nodes that
// changed and their ancestors. Unknown elements draw their children in place; a failed part is one quiet problem line;
// text between elements is a paragraph at the reply's own prose size.
import { memo, type ComponentType } from "react";
import { View } from "react-native";
import type { UiElement, UiNode, UiNodeError } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { Details } from "../../ui/Problem";
import { Icon, T } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";

export type UiComponent = ComponentType<{ node: UiElement }>;
const REGISTRY = new Map<string, UiComponent>();

/** Called once by `render/index.ts` with every catalog renderer. */
export function registerUiComponents(entries: Record<string, UiComponent>) {
  for (const [name, component] of Object.entries(entries)) REGISTRY.set(name, component);
}

export const UiNodeView = memo(function UiNodeView({ node }: { node: UiNode }) {
  if (node.kind === "text") return node.text.trim() ? <Paragraph text={node.text} /> : null;
  if (node.kind === "error") return <NodeProblem node={node} />;
  const Component = REGISTRY.get(node.type);
  // A misspelt wrapper loses nothing: its children take its place.
  return Component ? <Component node={node} /> : <UiChildren nodes={node.children} />;
});

export function UiChildren({ nodes }: { nodes: readonly UiNode[] }) {
  return (
    <>
      {nodes.map((node) => (
        <UiNodeView key={node.id} node={node} />
      ))}
    </>
  );
}

function Paragraph({ text }: { text: string }) {
  return (
    <T variant="prose" selectable>
      {text.trim()}
    </T>
  );
}

/** A part that failed: a small warning glyph and the plain sentence, the technical text behind Show details. */
function NodeProblem({ node }: { node: UiNodeError }) {
  const { colors } = useTheme();
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
      <View style={{ paddingTop: 1 }}>
        <Icon name="exclamationmark.triangle" size={16} color={colors.warning} />
      </View>
      <View style={{ flex: 1, gap: 2, alignItems: "flex-start" }}>
        <T variant="footnote" tone="secondary">
          {node.message}
        </T>
        {node.detail ? <Details text={node.detail} /> : null}
      </View>
    </View>
  );
}
