// Static checks for Kybern UI blocks: what the scorer can tell without lane A's runtime.
//
// `fences(markdown)` finds ```ui fences in a reply. `parseBlock(source)` walks one block's JSX and scripts without
// running anything: tag balance, the elements and props used, scripts and expressions that do not parse, and the
// offset where the first element's opening tag completes (what streaming draws first).

import vm from "node:vm";

/** Fences in a Markdown reply: `{ lang, body, start, bodyStart, end, closed, indent }` (offsets into the text). */
export function fences(text) {
  const out = [];
  const open = /^([ \t]*)(`{3,}|~{3,})[ \t]*([\w+-]*)[^\n]*$/gm;
  let m;
  while ((m = open.exec(text))) {
    const [line, indent, mark, lang] = m;
    const bodyStart = m.index + line.length + 1;
    const close = new RegExp(`^[ \\t]*${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`, "gm");
    close.lastIndex = Math.min(bodyStart, text.length);
    const c = close.exec(text);
    const end = c ? c.index : text.length;
    out.push({
      lang: lang.toLowerCase(),
      body: text.slice(Math.min(bodyStart, text.length), end).replace(/\n$/, ""),
      start: m.index,
      bodyStart,
      end: c ? c.index + c[0].length : text.length,
      closed: Boolean(c),
      indent: indent.length,
    });
    open.lastIndex = c ? c.index + c[0].length : text.length;
  }
  return out;
}

export const uiFences = (text) => fences(text).filter((f) => f.lang === "ui");

/** Fences in another language that look like an attempt at a block (JSX on catalog names). */
export function strayUiFences(text, catalogNames) {
  return fences(text).filter(
    (f) =>
      f.lang !== "ui" &&
      ["jsx", "tsx", "mdx", "html", ""].includes(f.lang) &&
      [...f.body.matchAll(/<([A-Z][A-Za-z0-9]*)/g)].some((t) => catalogNames.has(t[1])),
  );
}

const IDENT = /[A-Za-z_$][\w$]*/y;
const ATTR = /[A-Za-z_$][\w$:.-]*/y;
const TAG = /[A-Za-z][\w.:-]*/y;
const JSX_BEFORE = new Set(["(", ",", "=", ":", "?", "&", "|", "{", "[", "!", ">", ";", "\n"]);

/**
 * Parse one block's source. Never throws: problems are listed in `errors` as `{ kind, message, at }`.
 * kinds: unbalanced (a closing tag that does not match), unclosed (an element or script never closed),
 * unfinished (a tag or expression cut off), script-syntax, expr-syntax.
 */
export function parseBlock(source) {
  const src = source;
  const n = src.length;
  const elements = [];
  const scripts = [];
  const expressions = [];
  const errors = [];
  let firstElementAt = null;
  let maxDepth = 0;
  /** How many `Frame`s are open: a mockup's parts carry their own styles and may be HTML's. */
  let frames = 0;

  const err = (kind, message, at) => errors.push({ kind, message, at });

  // Reads a JS string or template literal starting at i (the quote); returns the index after it.
  function skipString(i) {
    const q = src[i];
    i++;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (q === "`" && ch === "$" && src[i + 1] === "{") {
        i = readBraces(i + 1, null).end;
        continue;
      }
      if (ch === q) return i + 1;
      if (q !== "`" && ch === "\n") return i;
      i++;
    }
    return n;
  }

  // Reads `{ … }` starting at the brace; JSX inside is parsed as elements. Returns { end, code, jsx }.
  function readBraces(i, depth) {
    const start = i;
    let level = 0;
    let jsx = false;
    let prev = "{";
    while (i < n) {
      const ch = src[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        i = skipString(i);
        prev = "a";
        continue;
      }
      if (ch === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        const e = src.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
        continue;
      }
      if (ch === "<" && depth !== null && (JSX_BEFORE.has(prev) || /(return|=>)\s*$/.test(src.slice(Math.max(start, i - 8), i))) && /[A-Za-z>]/.test(src[i + 1] ?? "")) {
        jsx = true;
        i = parseElement(i, depth + 1, true);
        prev = ")";
        continue;
      }
      if (ch === "{") level++;
      if (ch === "}") {
        level--;
        if (level === 0) return { end: i + 1, code: src.slice(start + 1, i), jsx, closed: true };
      }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return { end: n, code: src.slice(start + 1), jsx, closed: false };
  }

  function checkExpr(code, at) {
    const trimmed = code.trim();
    if (!trimmed || /^\/\*[\s\S]*\*\/$/.test(trimmed)) return;
    try {
      new vm.Script(`(${code}\n)`);
    } catch (e) {
      err("expr-syntax", `expression does not parse: ${e.message}`, at);
    }
  }

  // Parses an element (or fragment) at `<`; returns the index after it.
  function parseElement(i, depth, inExpr) {
    const at = i;
    i++;
    let name = "";
    if (src[i] === ">") {
      i++;
    } else {
      TAG.lastIndex = i;
      const t = TAG.exec(src);
      name = t ? t[0] : "";
      i = TAG.lastIndex;
      const props = [];
      let selfClosing = false;
      let ended = false;
      while (i < n) {
        while (i < n && /\s/.test(src[i])) i++;
        if (src.startsWith("/>", i)) {
          selfClosing = true;
          ended = true;
          i += 2;
          break;
        }
        if (src[i] === ">") {
          ended = true;
          i++;
          break;
        }
        if (src[i] === "{") {
          const b = readBraces(i, depth);
          props.push({ name: "...", kind: "spread", value: b.code });
          i = b.end;
          continue;
        }
        ATTR.lastIndex = i;
        const a = ATTR.exec(src);
        if (!a) {
          err("unfinished", `<${name}> has a stray character ${JSON.stringify(src[i] ?? "")}`, i);
          i++;
          continue;
        }
        i = ATTR.lastIndex;
        while (i < n && /[ \t]/.test(src[i])) i++;
        if (src[i] !== "=") {
          props.push({ name: a[0], kind: "bare", value: true });
          continue;
        }
        i++;
        while (i < n && /\s/.test(src[i])) i++;
        if (src[i] === '"' || src[i] === "'") {
          const q = src[i];
          const e = src.indexOf(q, i + 1);
          props.push({ name: a[0], kind: "string", value: src.slice(i + 1, e < 0 ? n : e) });
          i = e < 0 ? n : e + 1;
        } else if (src[i] === "{") {
          const b = readBraces(i, depth);
          props.push({ name: a[0], kind: "expr", value: b.code, jsx: b.jsx });
          if (!b.closed) err("unfinished", `<${name} ${a[0]}={…}> is cut off`, i);
          else if (!b.jsx) checkExpr(b.code, i);
          i = b.end;
        } else {
          err("unfinished", `<${name} ${a[0]}=> has no value`, i);
        }
      }
      const el = { name, props, depth, at, openEnd: i, selfClosing, inExpr, closed: selfClosing };
      el.framed = frames > 0;
      elements.push(el);
      maxDepth = Math.max(maxDepth, depth);
      if (!ended) {
        err("unfinished", `<${name}> is cut off`, at);
        return n;
      }
      if (firstElementAt === null && !inExpr) firstElementAt = i;
      if (selfClosing) return i;
      if (name === "Frame") frames++;
      const end = parseChildren(i, depth, name, el);
      if (name === "Frame") frames--;
      return end;
    }
    return parseChildren(i, depth, "", null);
  }

  // Parses children until `</name>` (or the end when name is null); returns the index after the closing tag.
  function parseChildren(i, depth, name, el) {
    while (i < n) {
      if (src.startsWith("</", i)) {
        const e = src.indexOf(">", i);
        const closing = src.slice(i + 2, e < 0 ? n : e).trim();
        const after = e < 0 ? n : e + 1;
        if (name === null) {
          err("unbalanced", `</${closing}> closes nothing`, i);
          i = after;
          continue;
        }
        if (closing !== name) {
          err("unbalanced", `</${closing}> closes <${name}>`, i);
        }
        if (el) el.closed = true;
        return after;
      }
      if (name === null && /^<script[\s>]/.test(src.slice(i, i + 8))) {
        const open = src.indexOf(">", i);
        const close = src.indexOf("</script>", open);
        const code = src.slice(open + 1, close < 0 ? n : close);
        scripts.push({ code, at: i, closed: close >= 0 });
        if (close < 0) {
          err("unclosed", "<script> is never closed", i);
          return n;
        }
        i = close + "</script>".length;
        continue;
      }
      if (src[i] === "<" && /[A-Za-z>]/.test(src[i + 1] ?? "")) {
        i = parseElement(i, depth + 1, false);
        continue;
      }
      if (src[i] === "{") {
        const b = readBraces(i, depth);
        expressions.push({ code: b.code, at: i, jsx: b.jsx });
        if (!b.closed) err("unfinished", "an expression is cut off", i);
        else if (!b.jsx) checkExpr(b.code, i);
        i = b.end;
        continue;
      }
      i++;
    }
    if (name !== null) err("unclosed", `<${name || ">"}> is never closed`, el ? el.at : i);
    return n;
  }

  parseChildren(0, 0, null, null);

  // Scripts: one function body, in order. JSX inside a script (a helper component) needs the real compiler.
  const allScript = scripts.map((s) => s.code).join("\n;\n");
  const scriptJsx = /(return|=>|\()\s*<[A-Za-z>]/.test(allScript);
  if (scripts.length && !scriptJsx) {
    try {
      new vm.Script(`(function () {\n${allScript}\n})`);
    } catch (e) {
      err("script-syntax", `script does not parse: ${e.message}`, scripts[0].at);
    }
  }
  const localComponents = new Set(
    [...allScript.matchAll(/(?:function\s+([A-Z][\w$]*)|(?:const|let|var)\s+([A-Z][\w$]*)\s*=)/g)].map((m) => m[1] ?? m[2]),
  );
  // Elements written inside scripts (helper components) count as used too.
  const scriptElements = scriptJsx ? [...allScript.matchAll(/<([A-Za-z][\w.]*)([^>]*)>/g)].map((m) => ({ name: m[1], attrs: m[2] })) : [];

  return {
    elements,
    scripts,
    expressions,
    errors,
    firstElementAt,
    maxDepth,
    localComponents,
    scriptJsx,
    scriptElements,
  };
}

/**
 * Catalog findings for a parsed block: unknown components and props, HTML tags, pixel or colour styling, and
 * literal values the runtime would drop (`catalog.coerce`, the catalog's `coerceProps`, when given).
 */
export function catalogFindings(parsed, catalog) {
  const known = new Set(Object.keys(catalog.components));
  const common = new Set(catalog.common ?? []);
  const unknownComponents = [];
  const unknownProps = [];
  const htmlTags = [];
  const styling = [];
  const wrongValues = [];
  const styleProp = /^(style|className|class|color|colour|background|bg|fill|stroke|fontSize|fontWeight|padding|margin|px|py|p|m)$/;
  const styleValue = /^\s*#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\s*$|\b\d+(\.\d+)?(px|rem|em)\b|\brgba?\(|\bhsla?\(|\boklch\(/i;
  // What a script builds for a mockup cannot be told from what it builds beside one: with a `Frame` in the block it is let be.
  const mockup = parsed.elements.some((e) => e.name === "Frame");
  const all = [
    ...parsed.elements.filter((e) => !e.framed).map((e) => ({ name: e.name, props: e.props })),
    ...(mockup ? [] : parsed.scriptElements).map((e) => ({
      name: e.name,
      props: [...e.attrs.matchAll(/([A-Za-z_$][\w$-]*)\s*=\s*("[^"]*"|'[^']*'|\{)/g)].map((m) => ({ name: m[1], kind: m[2][0] === "{" ? "expr" : "string", value: m[2].replace(/^["']|["']$/g, "") })),
    })),
  ];
  for (const el of all) {
    if (!el.name) continue; // fragment
    if (/^[a-z]/.test(el.name)) {
      if (el.name !== "script") htmlTags.push(el.name);
      continue;
    }
    if (parsed.localComponents.has(el.name)) continue;
    if (!known.has(el.name)) {
      unknownComponents.push(el.name);
      continue;
    }
    const allowed = new Set(catalog.components[el.name]);
    for (const p of el.props) {
      if (p.kind === "spread") continue;
      if (styleProp.test(p.name) && !allowed.has(p.name)) styling.push(`${el.name}.${p.name}`);
      else if (!allowed.has(p.name) && !common.has(p.name)) unknownProps.push(`${el.name}.${p.name}`);
      if (typeof p.value === "string" && p.kind !== "expr" && styleValue.test(p.value)) styling.push(`${el.name}.${p.name}=${p.value}`);
      if (catalog.coerce && allowed.has(p.name) && (p.kind === "string" || p.kind === "bare")) {
        const kept = catalog.coerce(el.name, { [p.name]: p.value })?.[p.name];
        if (kept === undefined || (kept !== p.value && String(kept).toLowerCase() !== String(p.value).toLowerCase() && Number(kept) !== Number(p.value)))
          wrongValues.push(`${el.name}.${p.name}=${JSON.stringify(p.value)}`);
      }
    }
  }
  return {
    elementCount: all.filter((e) => e.name && /^[A-Z]/.test(e.name)).length,
    components: [...new Set(all.map((e) => e.name).filter(Boolean))],
    unknownComponents,
    unknownProps,
    htmlTags,
    styling,
    wrongValues,
  };
}

/** About 4 characters a token: the scorer has no tokenizer dependency. */
export const approxTokens = (text) => Math.ceil(text.length / 4);
