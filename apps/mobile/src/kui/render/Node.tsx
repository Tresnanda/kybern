// One Kybern UI node → its renderer. Nodes keep their object identity while unchanged (the runtime shares structure
// between commits), so `UiNodeView` is memoised on the node reference: a streaming update redraws only the nodes that
// changed and their ancestors. Unknown elements draw their children in place; a failed part is one quiet problem line;
// text between elements is a paragraph at the reply's own prose size.
//
//   Column            siblings down the page: neighbours of one list kind join (`arrange`), a heading keeps to what it
//   │                 introduces (`spaceAbove`), a part that arrives while the reply streams fades in once (`Arrive`)
//   └─ UiNodeView     one node
import { createContext, memo, useContext, useMemo, type ComponentType, type PropsWithChildren } from "react";
import { View } from "react-native";
import Animated, { Keyframe, ReduceMotion, useReducedMotion } from "react-native-reanimated";
import type { UiElement, UiNode, UiNodeError } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { DURATION, EASE_OUT } from "../../components/liquid/motion";
import { Details } from "../../ui/Problem";
import { Icon, T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { BLOCK_GAP, CountedContext, useBody, useDepth, useMeasure } from "./context";
import { uiSheetLines } from "../../../../../packages/kybern-client/src/ui/sheet.ts";
import { arrange, ruled, spaceAbove, type Arranged } from "./metrics";
import { Hairline, SHEET, useSheet } from "./surface";

export type UiComponent = ComponentType<{ node: UiElement }>;
export type UiListComponent = ComponentType<{ nodes: UiElement[] }>;
const REGISTRY = new Map<string, UiComponent>();
const LISTS: { rows?: UiListComponent; details?: UiListComponent; figures?: UiListComponent } = {};

/** Called once by `render/index.ts` with every catalog renderer. */
export function registerUiComponents(entries: Record<string, UiComponent>, lists: { rows: UiListComponent; details: UiListComponent; figures: UiListComponent }) {
  for (const [name, component] of Object.entries(entries)) REGISTRY.set(name, component);
  Object.assign(LISTS, lists);
}

export const UiNodeView = memo(function UiNodeView({ node }: { node: UiNode }) {
  if (node.kind === "text") return node.text.trim() ? <Paragraph text={node.text} /> : null;
  if (node.kind === "error") return <NodeProblem node={node} />;
  const Component = REGISTRY.get(node.type);
  // A misspelt wrapper loses nothing: its children take its place.
  return Component ? <Component node={node} /> : <UiChildren nodes={node.children} />;
});

/** Children as they are, for a parent that lays them out itself. */
export function UiChildren({ nodes }: { nodes: readonly UiNode[] }) {
  return (
    <>
      {arrange(nodes).map((item) => (
        <ArrangedView key={item.id} item={item} />
      ))}
    </>
  );
}

const isType = (item: Arranged | undefined, type: string) => item?.kind === "node" && item.node.kind === "element" && item.node.type === type;

function ArrangedView({ item }: { item: Arranged }) {
  if (item.kind === "node") return <UiNodeView node={item.node} />;
  const ListView = LISTS[item.kind]!;
  return <ListView nodes={item.nodes} />;
}

/** Children down the page. `even`: an author who asked for a gap gets exactly that gap. */
export function Column({ nodes, gap = BLOCK_GAP, even = false }: { nodes: readonly UiNode[]; gap?: number; even?: boolean }) {
  const { items, lines: asked } = useMemo(() => ruled(arrange(nodes)), [nodes]);
  const sheet = useSheet();
  const lines = useMemo(() => {
    const own = sheet ? uiSheetLines(items.map((item) => (item.kind === "node" ? { first: item.node, last: item.node } : { first: item.nodes[0]!, last: item.nodes[item.nodes.length - 1]! }))) : [];
    return asked.map((line, i) => line || !!own[i]);
  }, [sheet, items, asked]);
  // On a sheet the line stands in the middle of its sections' space; elsewhere in the column's own.
  const part = sheet ? SHEET.gap : gap;
  return (
    <View style={{ minWidth: 0 }}>
      {items.map((item, i) => (
        <Arrive key={item.id} id={item.id} through={item.kind === "rows" || item.kind === "details"} style={{ marginTop: i === 0 ? 0 : lines[i] ? part : even ? gap : spaceAbove(items[i - 1], item, gap) }}>
          {lines[i] ? <View style={{ paddingBottom: part }}><Hairline inset={0} /></View> : null}
          {isType(item, "Steps") && (isType(items[i - 1], "Progress") || isType(items[i + 1], "Progress")) ? (
            <CountedContext.Provider value>
              <ArrangedView item={item} />
            </CountedContext.Provider>
          ) : (
            <ArrangedView item={item} />
          )}
        </Arrive>
      ))}
    </View>
  );
}

/** Which parts may fade in: set by the block while its reply streams, and only for its top level. */
export const ArrivalContext = createContext<{ fresh(id: string): boolean } | null>(null);
/** 200 ms of opacity and 4 points of rise; Reduce Motion keeps the fade. */
const rise = new Keyframe({ 0: { opacity: 0, transform: [{ translateY: 4 }] }, 100: { opacity: 1, transform: [{ translateY: 0 }], easing: EASE_OUT } }).duration(DURATION.enter);
const fade = new Keyframe({ 0: { opacity: 0 }, 100: { opacity: 1, easing: EASE_OUT } }).duration(DURATION.enter).reduceMotion(ReduceMotion.Never);

/** `through`: a joined list lets its own later rows arrive; anything else arrives whole. */
export function Arrive({ id, through = false, style, children }: PropsWithChildren<{ id: string; through?: boolean; style?: { marginTop: number } }>) {
  const arrival = useContext(ArrivalContext);
  const reduced = useReducedMotion();
  // Asked once, as the part mounts: a part that is already there never plays it.
  const fresh = useMemo(() => arrival?.fresh(id) ?? false, []);
  const content = arrival && !through ? <ArrivalContext.Provider value={null}>{children}</ArrivalContext.Provider> : children;
  if (!fresh) return <View style={[{ minWidth: 0 }, style]}>{content}</View>;
  return (
    <Animated.View entering={reduced ? fade : rise} style={[{ minWidth: 0 }, style]}>
      {content}
    </Animated.View>
  );
}

function Paragraph({ text }: { text: string }) {
  const body = useBody();
  const maxWidth = useMeasure(body);
  return (
    <T variant={body} selectable style={{ maxWidth }}>
      {text.replace(/\s+/g, " ").trim()}
    </T>
  );
}

/** A part that failed: a small warning glyph and the plain sentence on the block's own surface, the technical text
 *  behind Show details. */
function NodeProblem({ node }: { node: UiNodeError }) {
  const { colors } = useTheme();
  const inset = useDepth() > 0;
  return (
    <View accessibilityRole="alert" style={[{ flexDirection: "row", gap: 12, alignItems: "flex-start", minWidth: 0 }, inset ? null : { paddingHorizontal: 16, paddingVertical: 12, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: colors.raised }]}>
      <View style={{ width: 22, height: 22, alignItems: "center", justifyContent: "center" }}>
        <Icon name="exclamationmark.triangle" size={18} color={colors.warning} />
      </View>
      <View style={{ flex: 1, gap: 2, alignItems: "flex-start" }}>
        <T variant="subhead">{node.message}</T>
        {node.detail ? <Details text={node.detail} /> : null}
      </View>
    </View>
  );
}
