// Kybern UI: splits a streaming ```ui fence body into the part that can run now.
//
// A block is markup (JSX-like elements, text and `{expressions}`) with `<script>` blocks between them. While it
// streams, the splitter keeps closed scripts and every element whose opening tag is complete; an element whose
// closing tag has not arrived is kept with the children it has so far and marked `open`. Anything half written (an
// opening tag, an attribute, an `{expression}`, a script) waits for more text.
//
// The scanner understands enough JavaScript to find where an expression ends: strings, template literals, comments,
// regular expressions and JSX inside expressions (`{items.map(i => <Stat label="}" />)}`), so a `<` or `}` inside
// any of them never ends an expression early.

export interface UiMarkupAttrString {
  kind: "string";
  name: string;
  /** Entities decoded. */
  value: string;
}
export interface UiMarkupAttrExpr {
  kind: "expr";
  name: string;
  code: string;
}
export interface UiMarkupAttrBare {
  kind: "bare";
  name: string;
}
export interface UiMarkupAttrSpread {
  kind: "spread";
  code: string;
}
export type UiMarkupAttr = UiMarkupAttrString | UiMarkupAttrExpr | UiMarkupAttrBare | UiMarkupAttrSpread;

export interface UiMarkupElement {
  kind: "element";
  /** `""` for a fragment. */
  name: string;
  attrs: UiMarkupAttr[];
  children: UiMarkupNode[];
  /** The closing tag has not streamed yet (always false once the source is complete). */
  open: boolean;
  start: number;
}
export interface UiMarkupText {
  kind: "text";
  /** Raw JSX text: whitespace rules and entities are applied when the program is built. */
  raw: string;
  start: number;
}
export interface UiMarkupExpr {
  kind: "expr";
  code: string;
  start: number;
}
export type UiMarkupNode = UiMarkupElement | UiMarkupText | UiMarkupExpr;

export interface UiScriptPiece {
  kind: "script";
  code: string;
  start: number;
}
export interface UiMarkupPiece {
  kind: "markup";
  node: UiMarkupNode;
  /** Scripts written inside this element: they run before it. */
  scripts: UiScriptPiece[];
  start: number;
}
export type UiPiece = UiScriptPiece | UiMarkupPiece;

export interface UiSplit {
  pieces: UiPiece[];
  /** Offset just past the last piece that is final (closed). */
  settled: number;
  /** Text after the complete pieces waits for more input. */
  pending: boolean;
  /** Only for a complete source: parts that could not be read (an unterminated tag or expression). */
  problems: string[];
}

/** Thrown when the source ends inside something that needs more text. */
class NeedMore {
  readonly at: number;
  constructor(at: number) {
    this.at = at;
  }
}
const NEED = (at: number): never => {
  throw new NeedMore(at);
};

/** The block nests past what the parser follows. */
class TooDeep extends Error {}

/** How deep elements, expressions and templates may sit inside each other: far past any real block (the tree itself
 *  stops at 32), and shallow enough that no block can run the parser, or the compiler after it, out of stack. */
const MAX_NESTING = 128;
let nesting = 0;
function nested<T>(parse: () => T): T {
  if (nesting >= MAX_NESTING) throw new TooDeep();
  nesting++;
  try {
    return parse();
  } finally {
    nesting--;
  }
}

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[\w$]/;
const TAG_NAME_PART = /[\w$.:-]/;
const SPACE = /\s/;

/** The most problems worth naming. */
const MAX_PROBLEMS = 8;

/** Words after which `/` starts a regular expression and `<` starts JSX. */
const EXPR_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/**
 * Scans JavaScript from `i` until the `}` that closes the enclosing `{`. Returns that brace's index, or throws
 * NeedMore when the source ends first.
 */
export function scanExpression(src: string, i: number): number {
  return scanJs(src, i, true);
}

function scanJs(src: string, i: number, untilBrace: boolean): number {
  return nested(() => scanJsBody(src, i, untilBrace));
}

function scanJsBody(src: string, i: number, untilBrace: boolean): number {
  const stack: string[] = [];
  let exprStart = true;
  const n = src.length;
  while (true) {
    if (i >= n) {
      if (!untilBrace) return n;
      NEED(i);
    }
    const c = src[i]!;
    if (SPACE.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl < 0) {
        if (!untilBrace) return n;
        NEED(i);
      }
      i = nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close < 0) NEED(i);
      i = close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = scanString(src, i);
      exprStart = false;
      continue;
    }
    if (c === "`") {
      i = scanTemplate(src, i);
      exprStart = false;
      continue;
    }
    if (c === "/" && exprStart) {
      i = scanRegex(src, i);
      exprStart = false;
      continue;
    }
    if (c === "<" && exprStart && (src[i + 1] === ">" || ID_START.test(src[i + 1] ?? (i + 1 >= n ? NEED(i) : "")))) {
      i = scanJsxElement(src, i);
      exprStart = false;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      stack.push(c);
      i++;
      exprStart = true;
      continue;
    }
    if (c === ")" || c === "]") {
      stack.pop();
      i++;
      exprStart = false;
      continue;
    }
    if (c === "}") {
      // A brace closes the nearest open brace; parentheses or brackets left open inside it are a typo the
      // compiler reports, not a reason to swallow the rest of the block.
      const open = stack.lastIndexOf("{");
      if (open < 0) {
        if (untilBrace) return i;
        stack.length = 0;
      } else stack.length = open;
      i++;
      exprStart = false;
      continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(src[j]!)) j++;
      exprStart = EXPR_KEYWORDS.has(src.slice(i, j));
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j]!)) j++;
      i = j;
      exprStart = false;
      continue;
    }
    if (c === "=" && src[i + 1] === ">") {
      i += 2;
      exprStart = true;
      continue;
    }
    if ((c === "+" || c === "-") && src[i + 1] === c) {
      // `a++ / b`: after a postfix update an operator follows; after a prefix one an operand follows.
      i += 2;
      continue;
    }
    if (c === "." && src[i + 1] === "." && src[i + 2] === ".") {
      i += 3;
      exprStart = true;
      continue;
    }
    i++;
    exprStart = c !== ".";
  }
}

function scanString(src: string, i: number): number {
  const q = src[i];
  i++;
  while (true) {
    if (i >= src.length) NEED(i);
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === q) return i + 1;
    i++;
  }
}

function scanTemplate(src: string, i: number): number {
  i++;
  while (true) {
    if (i >= src.length) NEED(i);
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i + 1;
    if (c === "$" && src[i + 1] === "{") {
      i = scanExpression(src, i + 2) + 1;
      continue;
    }
    i++;
  }
}

function scanRegex(src: string, i: number): number {
  i++;
  let inClass = false;
  while (true) {
    if (i >= src.length) NEED(i);
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "\n") return i; // not a regex after all; let the parser complain
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") inClass = true;
    else if (c === "/") {
      i++;
      while (i < src.length && ID_PART.test(src[i]!)) i++;
      return i;
    }
    i++;
  }
}

/** Skips a JSX element inside an expression; returns the index after it. */
function scanJsxElement(src: string, i: number): number {
  const parser = new MarkupParser(src, false);
  return parser.parseElement(i, () => {}).end;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  times: "×",
  rarr: "→",
  larr: "←",
  copy: "©",
  deg: "°",
};

export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,8});/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/**
 * JSX's whitespace rule: lines are trimmed where they meet a line break, empty lines go, and the rest join with
 * one space. `"  Hello\n    world  "` → `"  Hello world  "`.
 */
export function jsxText(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) return decodeEntities(raw);
  const lines = raw.split(/\r\n|\n|\r/);
  let out = "";
  for (let k = 0; k < lines.length; k++) {
    let line = lines[k]!.replace(/\t/g, " ");
    // Counted by hand: `/ +$/` takes quadratic time on a long run of spaces.
    let from = 0;
    let to = line.length;
    if (k > 0) while (from < to && line[from] === " ") from++;
    if (k < lines.length - 1) while (to > from && line[to - 1] === " ") to--;
    line = line.slice(from, to);
    if (!line) continue;
    out = out ? `${out} ${line}` : line;
  }
  return decodeEntities(out);
}

class MarkupParser {
  /** Nested scripts found in the current top-level piece. */
  scripts: UiScriptPiece[] = [];
  problems: string[] = [];

  readonly src: string;
  /** Top-level markup: lenient about stray or mismatched closing tags; expressions are strict. */
  readonly lenient: boolean;

  constructor(src: string, lenient: boolean) {
    this.src = src;
    this.lenient = lenient;
  }

  /**
   * Parses an element starting at `<`. `attach` receives the node as soon as its opening tag is complete, so a
   * caller still has it when the source ends inside its children (NeedMore propagates; the node stays `open`).
   */
  parseElement(i: number, attach: (node: UiMarkupElement) => void, ancestors: string[] = []): { end: number; closedBy?: string } {
    return nested(() => this.element(i, attach, ancestors));
  }

  private element(i: number, attach: (node: UiMarkupElement) => void, ancestors: string[]): { end: number; closedBy?: string } {
    const src = this.src;
    const start = i;
    i++; // <
    let name = "";
    if (src[i] === ">") {
      i++;
      const node: UiMarkupElement = { kind: "element", name: "", attrs: [], children: [], open: true, start };
      attach(node);
      return this.parseChildren(i, node, ancestors);
    }
    let j = i;
    while (j < src.length && TAG_NAME_PART.test(src[j]!)) j++;
    if (j >= src.length) NEED(j);
    name = src.slice(i, j);
    i = j;
    const attrs: UiMarkupAttr[] = [];
    while (true) {
      while (i < src.length && SPACE.test(src[i]!)) i++;
      if (i >= src.length) NEED(i);
      const c = src[i]!;
      if (c === "/") {
        if (i + 1 >= src.length) NEED(i);
        if (src[i + 1] === ">") {
          const node: UiMarkupElement = { kind: "element", name, attrs, children: [], open: false, start };
          attach(node);
          return { end: i + 2 };
        }
        i++; // stray slash
        continue;
      }
      if (c === ">") {
        i++;
        break;
      }
      if (c === "{") {
        // {...spread}
        const close = scanExpression(src, i + 1);
        const inner = src.slice(i + 1, close).trim();
        if (inner.startsWith("...")) attrs.push({ kind: "spread", code: inner.slice(3) });
        i = close + 1;
        continue;
      }
      let k = i;
      while (k < src.length && /[^\s=/>{}"'<]/.test(src[k]!)) k++;
      if (k >= src.length) NEED(k);
      const attrName = src.slice(i, k);
      if (!attrName) {
        // A character that cannot start an attribute (a quote, `<`): skip it.
        i++;
        continue;
      }
      i = k;
      while (i < src.length && SPACE.test(src[i]!)) i++;
      if (i >= src.length) NEED(i);
      if (src[i] !== "=") {
        attrs.push({ kind: "bare", name: attrName });
        continue;
      }
      i++;
      while (i < src.length && SPACE.test(src[i]!)) i++;
      if (i >= src.length) NEED(i);
      const v = src[i]!;
      if (v === '"' || v === "'") {
        const close = src.indexOf(v, i + 1);
        if (close < 0) NEED(i);
        attrs.push({ kind: "string", name: attrName, value: decodeEntities(src.slice(i + 1, close)) });
        i = close + 1;
      } else if (v === "{") {
        const close = scanExpression(src, i + 1);
        attrs.push({ kind: "expr", name: attrName, code: src.slice(i + 1, close) });
        i = close + 1;
      } else if (v === "<") {
        const vStart = i;
        i = scanJsxElement(src, i);
        attrs.push({ kind: "expr", name: attrName, code: src.slice(vStart, i) });
      } else {
        // Unquoted value (`size=lg`): accept it as a string.
        let e = i;
        while (e < src.length && /[^\s/>]/.test(src[e]!)) e++;
        if (e >= src.length) NEED(e);
        attrs.push({ kind: "string", name: attrName, value: src.slice(i, e) });
        i = e;
      }
    }
    const node: UiMarkupElement = { kind: "element", name, attrs, children: [], open: true, start };
    attach(node);
    return this.parseChildren(i, node, ancestors);
  }

  private parseChildren(i: number, node: UiMarkupElement, ancestors: string[]): { end: number; closedBy?: string } {
    const src = this.src;
    const inner = [...ancestors, node.name];
    while (true) {
      if (i >= src.length) NEED(i);
      const c = src[i]!;
      if (c === "<") {
        if (i + 1 >= src.length) NEED(i);
        if (src[i + 1] === "/") {
          const close = src.indexOf(">", i + 2);
          if (close < 0) NEED(i);
          const closing = src.slice(i + 2, close).trim();
          if (!this.lenient || closing === node.name) {
            node.open = false;
            return { end: close + 1 };
          }
          if (ancestors.includes(closing)) {
            // Closes an ancestor: this element ends here and the ancestor consumes the tag.
            node.open = false;
            return { end: i, closedBy: closing };
          }
          this.problems.push(`A closing </${closing}> has no matching opening tag.`);
          i = close + 1;
          continue;
        }
        if (src.startsWith("<!--", i)) {
          const close = src.indexOf("-->", i + 4);
          if (close < 0) NEED(i);
          i = close + 3;
          continue;
        }
        if (this.lenient && isScriptOpen(src, i)) {
          const script = parseScript(src, i);
          this.scripts.push(script.piece);
          i = script.end;
          continue;
        }
        if (src[i + 1] === ">" || ID_START.test(src[i + 1]!)) {
          const result = this.parseElement(i, (child) => node.children.push(child), inner);
          i = result.end;
          if (result.closedBy) {
            if (result.closedBy === node.name) {
              const close = src.indexOf(">", i);
              node.open = false;
              return { end: close + 1 };
            }
            node.open = false;
            return { end: i, closedBy: result.closedBy };
          }
          continue;
        }
        // A lone `<` in text (`a < b`): keep it as text.
        node.children.push({ kind: "text", raw: "<", start: i });
        i++;
        continue;
      }
      if (c === "{") {
        const close = scanExpression(src, i + 1);
        node.children.push({ kind: "expr", code: src.slice(i + 1, close), start: i });
        i = close + 1;
        continue;
      }
      let j = i;
      while (j < src.length && src[j] !== "<" && src[j] !== "{") j++;
      const text: UiMarkupText = { kind: "text", raw: src.slice(i, j), start: i };
      node.children.push(text);
      i = j;
    }
  }
}

function isScriptOpen(src: string, i: number): boolean {
  if (!src.startsWith("<script", i)) return false;
  const after = src[i + 7];
  return after === undefined || after === ">" || SPACE.test(after);
}

function parseScript(src: string, i: number): { piece: UiScriptPiece; end: number } {
  const open = src.indexOf(">", i);
  if (open < 0) NEED(i);
  let close = src.indexOf("</", open + 1);
  while (close >= 0 && src.slice(close + 2, close + 8).toLowerCase() !== "script") close = src.indexOf("</", close + 2);
  if (close < 0) NEED(i);
  const end = src.indexOf(">", close);
  if (end < 0) NEED(i);
  return { piece: { kind: "script", code: src.slice(open + 1, close), start: i }, end: end + 1 };
}

function clearOpen(node: UiMarkupNode): void {
  if (node.kind !== "element") return;
  node.open = false;
  for (const child of node.children) clearOpen(child);
}

export interface UiSplitter {
  split(src: string, complete: boolean): UiSplit;
}

/**
 * Splits a fence body into pieces in source order. With `complete` false, the last piece may be an open element
 * and anything half written is left out (`pending`). With `complete` true, open elements are closed, an
 * unterminated script takes the rest of the source, and anything unreadable is listed in `problems`.
 */
export function splitUiSource(src: string, complete: boolean): UiSplit {
  const { pieces, settled, pending, problems } = splitFrom(src, complete, 0, [], []);
  return { pieces, settled, pending, problems };
}

/**
 * Incremental splitter for a streaming block: when `src` extends the previous call past its `settled` offset,
 * only the unsettled tail is scanned and earlier pieces keep their object identity.
 */
export function createUiSplitter(): UiSplitter {
  let lastSrc = "";
  let lastComplete = false;
  let lastSplit: UiSplit | null = null;
  let settled = 0;
  let settledSrc = "";
  let settledPieces: UiPiece[] = [];
  let settledProblems: string[] = [];

  return {
    split(src: string, complete: boolean): UiSplit {
      if (lastSplit && src === lastSrc && complete === lastComplete) return lastSplit;
      const reuse = settled > 0 && src.length >= settled && src.startsWith(settledSrc);
      const start = reuse ? settled : 0;
      const basePieces = reuse ? settledPieces : [];
      const baseProblems = reuse ? settledProblems : [];
      const result = splitFrom(src, complete, start, basePieces, baseProblems);
      const split: UiSplit = { pieces: result.pieces, settled: result.settled, pending: result.pending, problems: result.problems };
      lastSrc = src;
      lastComplete = complete;
      lastSplit = split;
      if (!complete) {
        if (result.settled > start || !reuse) {
          settled = result.settled;
          settledSrc = settled > 0 ? src.slice(0, settled) : "";
          let count = basePieces.length;
          while (count < result.pieces.length && result.pieces[count]!.start < settled) count++;
          settledPieces = result.pieces.slice(0, count);
          // Only keep problems from settled pieces (problems thrown before NeedMore belong to the unsettled tail).
          settledProblems = result.settledProblems;
        }
      } else {
        settled = 0;
        settledSrc = "";
        settledPieces = [];
        settledProblems = [];
      }
      return split;
    },
  };
}

interface InternalSplit extends UiSplit {
  settledProblems: string[];
}

function splitFrom(src: string, complete: boolean, start: number, basePieces: readonly UiPiece[], baseProblems: readonly string[]): InternalSplit {
  const pieces: UiPiece[] = basePieces.slice();
  const problems: string[] = baseProblems.slice();
  let settled = start;
  let settledProblemCount = problems.length;
  let pending = false;
  let i = start;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (SPACE.test(c)) {
      i++;
      if (pieces.length === 0 || pieces[pieces.length - 1]!.kind === "script") {
        settled = i;
        settledProblemCount = problems.length;
      }
      continue;
    }
    try {
      if (c === "<") {
        if (i + 1 >= n) NEED(i);
        if (isScriptOpen(src, i) || (src.startsWith("<script", i) && i + 7 >= n)) {
          if (i + 7 >= n) NEED(i);
          const script = parseScript(src, i);
          pieces.push(script.piece);
          i = settled = script.end;
          settledProblemCount = problems.length;
          continue;
        }
        if (src.startsWith("<!--", i)) {
          const close = src.indexOf("-->", i + 4);
          if (close < 0) NEED(i);
          i = settled = close + 3;
          settledProblemCount = problems.length;
          continue;
        }
        if (src[i + 1] === "/") {
          const close = src.indexOf(">", i);
          if (close < 0) NEED(i);
          problems.push(`A closing ${src.slice(i, close + 1)} has no matching opening tag.`);
          i = settled = close + 1;
          settledProblemCount = problems.length;
          continue;
        }
        if (src[i + 1] === ">" || ID_START.test(src[i + 1]!)) {
          const parser = new MarkupParser(src, true);
          const piece: UiMarkupPiece = { kind: "markup", node: null as unknown as UiMarkupNode, scripts: parser.scripts, start: i };
          try {
            const result = parser.parseElement(i, (node) => {
              piece.node = node;
              pieces.push(piece);
            });
            problems.push(...parser.problems);
            i = settled = result.end;
            if (result.closedBy) {
              // A stray closing tag for something that never opened at the top level.
              const close = src.indexOf(">", i);
              i = settled = close + 1;
            }
            settledProblemCount = problems.length;
          } catch (e) {
            problems.push(...parser.problems);
            throw e;
          }
          continue;
        }
        // A `<` that starts nothing: text.
      }
      if (c === "{") {
        const close = scanExpression(src, i + 1);
        pieces.push({ kind: "markup", node: { kind: "expr", code: src.slice(i + 1, close), start: i }, scripts: [], start: i });
        i = settled = close + 1;
        settledProblemCount = problems.length;
        continue;
      }
      let j = i + 1;
      while (j < n && src[j] !== "<" && src[j] !== "{") j++;
      pieces.push({ kind: "markup", node: { kind: "text", raw: src.slice(i, j), start: i }, scripts: [], start: i });
      i = j;
      if (j < n) {
        settled = j;
        settledProblemCount = problems.length;
      }
    } catch (e) {
      if (e instanceof TooDeep) {
        // Nothing after this can be read; what came before it still draws.
        while (pieces.at(-1)?.start === i) pieces.pop();
        problems.push(`The block nests more than ${MAX_NESTING} levels deep.`);
        break;
      }
      if (!(e instanceof NeedMore)) throw e;
      pending = true;
      if (complete) finishIncomplete(src, i, e.at, pieces, problems);
      break;
    }
  }
  if (complete) {
    // Only pieces parsed from `start` onward can still be open; settled pieces are already closed.
    for (let k = basePieces.length; k < pieces.length; k++) {
      const piece = pieces[k]!;
      if (piece.kind === "markup") clearOpen(piece.node);
    }
    pending = false;
    settled = n;
  }
  return {
    pieces,
    settled,
    pending,
    problems: problems.slice(0, MAX_PROBLEMS),
    settledProblems: problems.slice(0, Math.min(settledProblemCount, MAX_PROBLEMS)),
  };
}

/** The source ended inside something: decide what a complete block makes of it. */
function finishIncomplete(src: string, start: number, at: number, pieces: UiPiece[], problems: string[]): void {
  if (isScriptOpen(src, start)) {
    const open = src.indexOf(">", start);
    pieces.push({ kind: "script", code: open < 0 ? "" : src.slice(open + 1), start });
    return;
  }
  const last = pieces[pieces.length - 1];
  const what = last && last.kind === "markup" && last.start === start ? "element" : "part";
  const line = src.slice(0, at).split("\n").length;
  problems.push(`The block ends inside an unfinished ${what === "element" ? "tag or expression" : "tag or expression"} (line ${line}).`);
}
