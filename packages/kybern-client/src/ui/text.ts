// Kybern UI: a block as plain text, for copy, previews, notes and any place that cannot draw it. The daemon and the CLI
// run no block code and have their own version of the static text (`crates/kybern-protocol/src/ui_text.rs`).

import type { UiElement, UiJson, UiNode, UiProp } from "./contract.ts";
import { coerceProps, uiTableModel, type UiOption } from "./catalog.ts";
import { hasUiFence, splitUiFences } from "./fence.ts";
import { jsxText, splitUiSource, type UiMarkupNode } from "./stream.ts";

const BLOCK = new Set([
  "Stack",
  "Grid",
  "Card",
  "Tabs",
  "Tab",
  "Details",
  "Heading",
  "Callout",
  "Code",
  "Table",
  "Row",
  "List",
  "Item",
  "Timeline",
  "Event",
  "Steps",
  "Step",
  "Text",
  "Divider",
  "Chart",
  "Stat",
  "Progress",
  "Meter",
  "Image",
  "Gallery",
  "QrCode",
  "Drawing",
  "Frame",
  "Slider",
  "Switch",
  "Checkbox",
  "Segmented",
  "Select",
  "TextField",
  "NumberField",
  "Choice",
  "File",
  "Diff",
  "Commit",
  "Pr",
  "Task",
  "Note",
  "Thread",
  "Terminal",
]);

function str(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function inline(nodes: readonly UiNode[]): string {
  return nodes
    .map((n) => (n.kind === "text" ? n.text : n.kind === "error" ? `[${n.message}]` : elementText(n, 0).trim()))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function options(el: UiElement): UiOption[] {
  return Array.isArray(el.props.options) ? (el.props.options as unknown as UiOption[]) : [];
}

function chartText(el: UiElement): string {
  const data = Array.isArray(el.props.data) ? (el.props.data as UiJson[]) : [];
  const x = typeof el.props.x === "string" ? el.props.x : undefined;
  const ys = Array.isArray(el.props.y) ? (el.props.y as string[]) : typeof el.props.y === "string" ? [el.props.y] : [];
  const rows = data.slice(0, 12).map((d) => {
    if (!d || typeof d !== "object" || Array.isArray(d)) return `- ${str(d)}`;
    const label = x ? str(d[x]) : "";
    const values = ys.map((y) => (ys.length > 1 ? `${y} ${str(d[y])}` : str(d[y]))).join(", ");
    return `- ${label}${label && values ? ": " : ""}${values}`;
  });
  if (data.length > 12) rows.push(`- … ${data.length - 12} more`);
  return [`Chart (${str(el.props.kind)}${ys.length ? `, ${ys.join(", ")}` : ""}${x ? ` by ${x}` : ""})`, ...rows].join("\n");
}

function elementText(el: UiElement, depth: number): string {
  const p = el.props;
  const kids = () => blocks(el.children, depth);
  switch (el.type) {
    case "Heading":
      return `${"#".repeat(Number(p.level) || 2)} ${inline(el.children)}`;
    case "Text":
    case "Badge":
    case "Kbd":
      return inline(el.children);
    case "Code":
      return "```" + str(p.lang) + "\n" + el.children.map((c) => (c.kind === "text" ? c.text : "")).join("") + "\n```";
    case "Callout":
      return `> ${p.title ? `${str(p.title)}: ` : ""}${blocks(el.children, depth).replace(/\n/g, "\n> ")}`;
    case "Card":
      return [[p.title, p.subtitle].filter(Boolean).map(str).join(": "), kids()].filter(Boolean).join("\n");
    case "Tab":
      return [`${str(p.title)}:`, kids()].join("\n");
    case "Details":
      return [str(p.summary), kids()].filter(Boolean).join("\n");
    case "Divider":
      return "---";
    case "Spacer":
    case "Icon":
      return "";
    case "Stat": {
      const delta = typeof p.delta === "number" ? ` (${p.delta > 0 ? "+" : ""}${p.delta})` : p.delta ? ` (${str(p.delta)})` : "";
      return `${str(p.label)}: ${str(p.value)}${delta}${p.hint ? ` — ${str(p.hint)}` : ""}`;
    }
    case "Progress":
    case "Meter":
      return `${p.label ? `${str(p.label)}: ` : ""}${str(p.value)} / ${str(p.max)}`;
    case "Chart":
      return chartText(el);
    case "Table": {
      if (el.children.length > 0) return kids();
      const model = uiTableModel(p);
      const lines = [model.columns.map((c) => c.label).join(" | ")];
      for (const row of model.rows) lines.push(row.join(" | "));
      return lines.join("\n");
    }
    case "Row":
      return el.children.map((c) => (c.kind === "element" ? inline(c.children) : c.kind === "text" ? c.text.trim() : "")).filter(Boolean).join(" | ");
    case "List":
      return el.children
        .filter((c) => c.kind === "element")
        .map((c, i) => `${p.ordered ? `${i + 1}.` : "-"} ${elementText(c as UiElement, depth + 1).replace(/\n/g, "\n  ")}`)
        .join("\n");
    case "Item":
      return [[p.title, p.detail].filter(Boolean).map(str).join(": "), kids()].filter(Boolean).join("\n");
    case "Timeline":
    case "Steps":
      return el.children
        .filter((c) => c.kind === "element")
        .map((c, i) => `${i + 1}. ${elementText(c as UiElement, depth + 1).replace(/\n/g, "\n   ")}`)
        .join("\n");
    case "Event":
      return [`${p.time ? `${str(p.time)} ` : ""}${str(p.title)}`, kids()].filter(Boolean).join("\n");
    case "Step":
      return [str(p.title), kids()].filter(Boolean).join("\n");
    case "Image":
      return `[Image: ${str(p.caption) || str(p.label) || str(p.alt) || str(p.src)}]`;
    case "QrCode":
      // What it encodes may be a secret, and is no use as text anyway.
      return p.label ? `[QR code: ${str(p.label)}]` : "[QR code]";
    case "Drawing":
      return "[Drawing]";
    // A mockup's words without its picture read as noise.
    case "Frame":
      return `[Mockup${p.caption ? `: ${str(p.caption)}` : ""}]${p.note ? ` ${str(p.note)}` : ""}`;
    case "Button":
      return `[${inline(el.children)}]`;
    case "Slider":
    case "NumberField":
      return `${str(p.label) || "Value"}: ${str(p.value)}`;
    case "Switch":
    case "Checkbox":
      return `[${p.checked ? "x" : " "}] ${str(p.label)}`;
    case "Segmented":
    case "Select":
    case "Choice":
      return [p.label ? str(p.label) : "", ...options(el).map((o) => `- ${o.label}${o.hint ? ` — ${o.hint}` : ""}`)].filter(Boolean).join("\n");
    case "TextField":
      return `${str(p.label)}${p.value ? `: ${str(p.value)}` : ""}`;
    case "File":
      return `${str(p.path)}${p.line ? `:${str(p.line)}${p.endLine ? `-${str(p.endLine)}` : ""}` : ""}`;
    case "Diff":
      return `Diff${p.path ? ` ${str(p.path)}` : ""}${p.base || p.head ? ` ${str(p.base)}..${str(p.head)}` : ""}`;
    case "Commit":
      return `Commit ${str(p.sha).slice(0, 12)}`;
    case "Pr":
      return `PR #${str(p.number)}`;
    case "Task":
    case "Note":
    case "Thread":
    case "Terminal":
      return `${el.type} ${str(p.id)}`;
    default:
      return kids();
  }
}

function blocks(nodes: readonly UiNode[], depth: number): string {
  const out: string[] = [];
  let line = "";
  const flush = () => {
    if (line.trim()) out.push(line.trim());
    line = "";
  };
  for (const node of nodes) {
    if (node.kind === "text") {
      line += node.text;
      continue;
    }
    if (node.kind === "error") {
      flush();
      out.push(`[${node.message}]`);
      continue;
    }
    if (depth > 40) continue;
    const text = elementText(node, depth + 1);
    if (!BLOCK.has(node.type) && !text.includes("\n")) {
      line += (line && !line.endsWith(" ") ? " " : "") + text;
      continue;
    }
    flush();
    if (text.trim()) out.push(text);
  }
  flush();
  return out.join("\n");
}

/** The block's content as plain text, one part per line. */
export function uiPlainText(nodes: readonly UiNode[]): string {
  return blocks(nodes, 0);
}

/** A block with no words of its own (a chart of computed data) where it cannot run. */
export const UI_BLOCK_FALLBACK = "Interactive reply";

const LITERAL = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|`(?:[^`\\]|\\[^])*`|([A-Za-z_$][\w$]*)(?=\s*(:)?)|-?\d[\d.eE]*|,(?=\s*[\]}])|[[\]{}:,\s]|[^]/g;

/**
 * A literal expression's value: strings, numbers, and arrays and objects of them as JavaScript writes them (bare keys, any
 * quotes, trailing commas). Anything that has to run is undefined.
 */
function literal(code: string): UiJson | undefined {
  let json = "";
  for (const match of code.matchAll(LITERAL)) {
    const [token, word, colon] = match;
    if (word) {
      if (colon) json += JSON.stringify(word);
      else if (word === "true" || word === "false" || word === "null") json += word;
      else return undefined;
    } else if (/^["'`]./s.test(token) && token.length > 1) {
      if (token[0] === "`" && /(^|[^\\])\$\{/.test(token)) return undefined;
      json += JSON.stringify(token.slice(1, -1).replace(/\\([^])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c)));
    } else if (/^(-?\d[\d.eE]*|[[\]{}:,\s])$/.test(token)) {
      // A comma before a closing bracket goes: JSON has none.
      if (!(token === "," && /^\s*[\]}]/.test(code.slice(match.index + 1)))) json += token;
    } else return undefined;
  }
  try {
    return JSON.parse(json) as UiJson;
  } catch {
    return undefined;
  }
}

function staticNode(node: UiMarkupNode, id: string): UiNode[] {
  if (node.kind === "text") return [{ kind: "text", id, text: jsxText(node.raw) }];
  if (node.kind === "expr") {
    const value = literal(node.code);
    return typeof value === "string" || typeof value === "number" ? [{ kind: "text", id, text: String(value) }] : [];
  }
  const children = node.children.flatMap((child, i) => staticNode(child, `${id}.${i}`));
  // A button says nothing where it cannot be pressed.
  if (node.name === "Button") return [];
  if (node.name === "") return children;
  const raw: Record<string, unknown> = {};
  for (const attr of node.attrs) {
    if (attr.kind === "string") raw[attr.name] = attr.value;
    else if (attr.kind === "expr") {
      const value = literal(attr.code);
      if (value !== undefined) raw[attr.name] = value;
    }
  }
  // What only running the block can fill in would read as empty or default values.
  const missing = (key: string) => raw[key] === undefined;
  if (node.name === "Chart" || node.name === "Drawing") return [];
  if ((node.name === "Progress" || node.name === "Meter" || node.name === "Slider" || node.name === "NumberField") && missing("value")) {
    return typeof raw.label === "string" ? [{ kind: "element", id, type: "Text", props: {}, children: [{ kind: "text", id: `${id}.l`, text: raw.label }] }] : [];
  }
  const props = (coerceProps(node.name, raw) ?? raw) as Record<string, UiProp>;
  return [{ kind: "element", id, type: node.name, props, children }];
}

/** The words written in a block's source, without running it: literal text, labels and options. */
export function uiStaticText(source: string): string {
  let text = "";
  try {
    const nodes = splitUiSource(source, true).pieces.flatMap((piece, i) => (piece.kind === "markup" ? staticNode(piece.node, String(i)) : []));
    text = uiPlainText(nodes).trim();
  } catch {
    // A source that cannot be read has no words to show.
  }
  return /[\p{L}\p{N}]/u.test(text) ? text : UI_BLOCK_FALLBACK;
}

/**
 * A reply as text for people: its Markdown with each ```ui fence as readable text. `block` gives a block's text when the
 * client has run it (`uiPlainText` of its nodes); without it, or for a block that has not run, the static text stands in.
 */
export function readableReply(markdown: string, block?: (source: string, index: number) => string | null | undefined): string {
  if (!hasUiFence(markdown)) return markdown;
  const parts = splitUiFences(markdown);
  if (!parts.some((part) => part.kind === "ui")) return markdown;
  return parts
    .map((part) => (part.kind === "text" ? part.text.replace(/^\n+|\s+$/g, "") : block?.(part.source, part.index)?.trim() || uiStaticText(part.source)))
    .filter(Boolean)
    .join("\n\n");
}
