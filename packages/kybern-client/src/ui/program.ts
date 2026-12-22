// Kybern UI: builds a block's program from the pieces the splitter found.
//
// The block is one function component: its scripts and elements, in source order, become one function body that
// runs on every render. Markup is emitted here as calls to the realm's `__ui_h`; JSX left inside scripts and
// `{expressions}` is turned into the same calls by the injected compiler. Every `{expression}` and attribute value
// is wrapped so a throw becomes an error node in its place instead of failing the block.

import { UI_REALM } from "./realm.ts";
import { jsxText, type UiMarkupNode, type UiSplit } from "./stream.ts";

export interface UiProgramPart {
  kind: "script" | "markup";
  /** JavaScript that may still contain JSX inside expressions and scripts. */
  source: string;
}

const H = UI_REALM.pragma;
const F = UI_REALM.fragment;

/** An expression with nothing but whitespace and comments (`{/* note *\/}`) renders nothing. */
export function isEmptyExpression(code: string): boolean {
  let i = 0;
  while (true) {
    while (i < code.length && /\s/.test(code[i]!)) i++;
    if (i >= code.length) return true;
    const close = code.startsWith("//", i) ? code.indexOf("\n", i) : code.startsWith("/*", i) ? code.indexOf("*/", i + 2) : -2;
    if (close === -2) return false;
    if (close === -1) return true;
    i = close + (code[i + 1] === "*" ? 2 : 1);
  }
}

function typeExpression(name: string): string {
  if (name === "") return F;
  if (/^[A-Z_$][\w$]*$/.test(name)) return `(typeof ${name}==="function"?${name}:${JSON.stringify(name)})`;
  return JSON.stringify(name);
}

function wrap(code: string): string {
  return `__ui_x(() => (${code}\n))`;
}

/** One markup node as a JavaScript expression (or "" when it renders nothing). */
export function emitMarkup(node: UiMarkupNode): string {
  switch (node.kind) {
    case "text": {
      const text = jsxText(node.raw);
      return text.trim() === "" && /[\r\n]/.test(node.raw) ? "" : text === "" ? "" : JSON.stringify(text);
    }
    case "expr":
      return isEmptyExpression(node.code) ? "" : wrap(node.code);
    case "element": {
      const props: string[] = [];
      for (const attr of node.attrs) {
        switch (attr.kind) {
          case "string":
            props.push(`${JSON.stringify(attr.name)}: ${JSON.stringify(attr.value)}`);
            break;
          case "bare":
            props.push(`${JSON.stringify(attr.name)}: true`);
            break;
          case "expr":
            if (!isEmptyExpression(attr.code)) props.push(`${JSON.stringify(attr.name)}: ${wrap(attr.code)}`);
            break;
          case "spread":
            props.push(`...__ui_xs(() => (${attr.code}\n))`);
            break;
        }
      }
      const args = [typeExpression(node.name), props.length ? `{${props.join(", ")}}` : "null"];
      for (const child of node.children) {
        const code = emitMarkup(child);
        if (code) args.push(code);
      }
      return `${node.open ? "__ui_ho" : H}(${args.join(", ")})`;
    }
  }
}

/** The program's parts in source order: scripts as written, each top-level markup piece as one push. */
export function programParts(split: UiSplit): UiProgramPart[] {
  const parts: UiProgramPart[] = [];
  for (const piece of split.pieces) {
    if (piece.kind === "script") {
      parts.push({ kind: "script", source: piece.code });
      continue;
    }
    for (const script of piece.scripts) parts.push({ kind: "script", source: script.code });
    const code = emitMarkup(piece.node);
    if (!code) continue;
    const top = piece.node.kind === "element" ? `__ui_x(() => ${code})` : code;
    parts.push({ kind: "markup", source: `__ui_push(${top});` });
  }
  return parts;
}

/**
 * After the compiler turned JSX into `__ui_h(Name, …)` calls: a capitalized name that is not a function defined by
 * the block (a helper component) becomes its string, so catalog names need no globals and an unknown name renders
 * its children instead of throwing a ReferenceError.
 */
export function resolveComponentRefs(compiled: string): string {
  return compiled.replace(/__ui_h\(\s*([A-Z_$][\w$]*)\s*,/g, (_whole, name: string) =>
    name === F ? `${H}(${F},` : `${H}((typeof ${name}==="function"?${name}:${JSON.stringify(name)}),`,
  );
}
