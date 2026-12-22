// How a composed answer is laid out, decided once for both apps. A block that opens with a title is a page of its own: it
// stands on one outlined sheet, and hairlines part its sections. A chart, a table or a sketch with no title stands in the
// reply as it is.
//
//   Title, the words and facts under it
//   ─────────────────────────────────────  before the first section
//   figure │ figure │ figure                a strip of `Stat`s
//   ─────────────────────────────────────
//   Card (its title, its content)           a plain card is a section, never a box on the sheet
//   ─────────────────────────────────────
//   Card            │ Card                  plain cards side by side are columns
//
// A card to press, a selected one, one washed in a tone and a callout keep their edge: they are things on the page.
import type { UiNode } from "./contract.ts";

const blank = (node: UiNode) => node.kind === "text" && !node.text.trim();
const drawn = (nodes: readonly UiNode[]) => nodes.filter((node) => !blank(node));
const every = (nodes: readonly UiNode[], test: (node: UiNode) => boolean) => { const list = drawn(nodes); return list.length > 0 && list.every(test); };
const isType = (type: string) => (node: UiNode) => node.kind === "element" && node.type === type;

/** Whether the block takes a sheet. Its first part tells, so a block that streams in is on its sheet from the first word. */
export function uiOpensWithTitle(nodes: readonly UiNode[]): boolean {
  const first = nodes.find((node) => !blank(node));
  if (!first || first.kind !== "element") return false;
  return first.type === "Heading" || (first.type === "Stack" && uiOpensWithTitle(first.children));
}

/** A card that only groups: nothing to press, no wash of its own (a tone beside an icon colours the icon). */
export const uiIsPlainCard = (node: UiNode): boolean =>
  node.kind === "element" && node.type === "Card" && !node.props.onClick && node.props.selected !== true && (!!node.props.icon || (node.props.tone ?? "neutral") === "neutral");

type Kind = "heading" | "lead" | "text" | "note" | "facts" | "section" | "other";
function kindOf(node: UiNode): Kind {
  if (node.kind === "text") return "text";
  if (node.kind === "error") return "other";
  if (node.type === "Heading") return "heading";
  if (node.type === "Text") {
    if (node.props.muted === true || node.props.size === "sm") return "note";
    return ["medium", "semibold", "bold"].includes(String(node.props.weight)) ? "lead" : "text";
  }
  if (uiIsPlainCard(node)) return "section";
  if (node.type !== "Stack" && node.type !== "Grid") return "other";
  const across = node.type === "Grid" || node.props.direction === "row";
  if (across && every(node.children, isType("Badge"))) return "facts";
  if (across && drawn(node.children).length > 1 && every(node.children, isType("Stat"))) return "section";
  if (every(node.children, uiIsPlainCard)) return "section";
  const first = drawn(node.children)[0];
  return first && kindOf(first) === "heading" ? "heading" : "other";
}

const TITLE: ReadonlySet<Kind> = new Set<Kind>(["heading", "text", "note", "facts"]);
/** For each part of a sheet, whether a hairline stands above it. A part that joins several nodes gives its first and last. */
export function uiSheetLines(parts: readonly { first: UiNode; last: UiNode }[]): boolean[] {
  const kinds = parts.map((part) => ({ first: kindOf(part.first), last: kindOf(part.last) }));
  // The title is the first heading and the words that hold to it.
  let title = kinds[0]?.first === "heading" ? 1 : 0;
  while (title && title < kinds.length && TITLE.has(kinds[title]!.first) && kinds[title]!.first !== "heading") title++;
  return kinds.map(({ first: below }, i) => {
    // A remark under a section belongs to it.
    if (i === 0 || below === "note" || below === "facts") return false;
    const above = kinds[i - 1]!.last;
    if (above === "heading" || above === "lead") return i === title && below === "section";
    return above === "section" || below === "section" || (below === "heading" && i !== title);
  });
}
