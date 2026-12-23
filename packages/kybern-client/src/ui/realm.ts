// Kybern UI: the runtime that lives inside each block's sandbox realm.
//
// The session evaluates this once per realm, then talks to it only by evaluating short calls
// (`__ui_render`, which also loads a new program, `__ui_dispatch`, `__ui_tick`) whose results are JSON strings. No host function is ever
// placed in the realm: the agent's code can reach nothing but this runtime and standard JavaScript, and everything
// it hands back is re-checked by the session (it may have tampered with any of this; that only breaks its own block).
//
// It is a plain string, not a function's source, so engines that do not keep source text (Hermes) can run it too.

import { UI_LIMITS } from "./contract.ts";
import { INTL_SHIM } from "./intl.ts";
import { REALM_PARTS } from "./realmParts.ts";

/** Calls the session makes into a realm. */
export const UI_REALM = {
  render: "__ui_render",
  dispatch: "__ui_dispatch",
  tick: "__ui_tick",
  /** The JSX pragma and fragment the compiler targets. */
  pragma: "__ui_h",
  fragment: "__ui_F",
} as const;

/** Error codes a realm reports on error nodes; the session words them. */
export type UiRealmErrorCode = "threw" | "syntax" | "too-many" | "too-deep" | "too-big" | "render-loop";

/** The largest one prop may be once serialized, in characters (roughly bytes). */
export const UI_PROP_CHARS = 256 * 1024;
/** The largest text node. */
export const UI_TEXT_CHARS = 20_000;
/** The most values (numbers, words, objects…) one prop may hold: a renderer lays out each of them. */
export const UI_PROP_VALUES = 20_000;
/** The most `useState` text a block may have given back to it when its realm is replaced. */
export const UI_SAVED_CHARS = 64 * 1024;

export function realmPrelude(limits: { nodes: number; depth: number; intervals: number; minIntervalMs: number } = UI_LIMITS): string {
  const config = JSON.stringify({
    nodes: limits.nodes,
    depth: limits.depth,
    intervals: limits.intervals,
    minIntervalMs: limits.minIntervalMs,
    propChars: UI_PROP_CHARS,
    textChars: UI_TEXT_CHARS,
    propValues: UI_PROP_VALUES,
    savedChars: UI_SAVED_CHARS,
  });
  return `${INTL_SHIM}
(function (L) {
"use strict";
var G = globalThis;
var stringify = JSON.stringify, parse = JSON.parse, isArray = Array.isArray, objectKeys = Object.keys;
var defineProperty = Object.defineProperty, freeze = Object.freeze, protoOf = Object.getPrototypeOf, ObjectProto = Object.prototype, is = Object.is, hasOwn = Object.prototype.hasOwnProperty;
var FunctionCtor = Function, StringCtor = String, isFiniteNumber = Number.isFinite, DateCtor = Date, ErrorCtor = Error;
var ELEMENT = {}, ERROR = {}, FRAGMENT = freeze({});
var BAD_KEYS = { __proto__: null, ["__proto__"]: 1, "constructor": 1, "prototype": 1 };

var program = null;
var slots = [];
var cursor = 0;
var out = [];
var handlers = {};
var intervals = [];
var phase = "idle";
var actions = null;
var stateChanged = false;
var env = { dark: false, reducedMotion: false, width: 0 };
var count = 0, canvas = 0, budget = 0, values = 0, tooMany = false;
/** \`useState\` values from the realm this one replaces, by slot. */
var restored = {};
var saveDue = true;

// Call sites hand out the functions on the stack, this runtime's own among them: a block has no use for them.
try { defineProperty(ErrorCtor, "prepareStackTrace", { value: undefined, writable: false, configurable: false }); } catch (_) {}

function detailOf(e) {
  try {
    // What QuickJS throws when there is no memory left to make the error in.
    if (e === null) return "out of memory";
    if (e && typeof e === "object" && typeof e.message === "string") return StringCtor(e.name || "Error") + ": " + e.message.slice(0, 400);
    return StringCtor(e).slice(0, 400);
  } catch (_) { return "unknown error"; }
}
function marker(code, detail) { return { $$k: ERROR, code: code, detail: detail }; }
/** Appends without running an index setter the block may have put on \`Array.prototype\`. */
function push(list, v) { defineProperty(list, list.length, { __proto__: null, value: v, writable: true, enumerable: true, configurable: true }); }

function useState(initial) {
  var i = cursor++;
  var s = slots[i];
  if (!s || s.kind !== "state") {
    s = { kind: "state", value: undefined, set: null };
    slots[i] = s;
    if (hasOwn.call(restored, i)) { s.value = restored[i]; delete restored[i]; }
    else s.value = typeof initial === "function" ? initial() : initial;
    saveDue = true;
    s.set = function (next) {
      var v = typeof next === "function" ? next(s.value) : next;
      if (!is(v, s.value)) { s.value = v; stateChanged = true; saveDue = true; }
    };
  }
  return [s.value, s.set];
}
/** Whether \`v\` comes back from JSON as it went in (and fits what is left of \`budget\`). */
function savable(v, depth) {
  if (v === null || typeof v === "boolean") return (budget -= 5) >= 0;
  if (typeof v === "string") return (budget -= v.length + 2) >= 0;
  if (typeof v === "number") return isFiniteNumber(v) && (budget -= 8) >= 0;
  if (typeof v !== "object" || depth > 16 || (budget -= 2) < 0) return false;
  if (isArray(v)) {
    for (var k = 0; k < v.length; k++) if (!savable(v[k], depth + 1)) return false;
    return true;
  }
  if (protoOf(v) !== ObjectProto) return false;
  var names = objectKeys(v);
  for (var j = 0; j < names.length; j++) {
    budget -= names[j].length + 3;
    if (BAD_KEYS[names[j]] || !savable(v[names[j]], depth + 1)) return false;
  }
  return true;
}
/** The state the session keeps for a new realm, should this one be lost. Values JSON cannot hold start over. */
function saveState() {
  var kept = {};
  budget = L.savedChars;
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    if (!s || s.kind !== "state") continue;
    var before = budget;
    try { if (savable(s.value, 0)) { kept[i] = s.value; continue; } } catch (_) {}
    budget = before;
  }
  return stringify(kept);
}
function sameDeps(a, b) {
  if (!isArray(a) || !isArray(b) || a.length !== b.length) return false;
  for (var k = 0; k < a.length; k++) if (!is(a[k], b[k])) return false;
  return true;
}
function useMemo(compute, deps) {
  var i = cursor++;
  var s = slots[i];
  if (!s || s.kind !== "memo" || !deps || !sameDeps(s.deps, deps)) {
    s = { kind: "memo", value: compute(), deps: isArray(deps) ? deps.slice() : null };
    slots[i] = s;
  }
  return s.value;
}
function useInterval(callback, ms) {
  var i = cursor++;
  var s = slots[i];
  if (!s || s.kind !== "interval") { s = { kind: "interval", fn: null }; slots[i] = s; }
  s.fn = callback;
  if (typeof callback === "function" && typeof ms === "number" && isFiniteNumber(ms) && ms > 0 && intervals.length < L.intervals) {
    push(intervals, { slot: i, ms: ms < L.minIntervalMs ? L.minIntervalMs : Math.round(ms) });
  }
}

function h(type, props) {
  var children = [];
  for (var k = 2; k < arguments.length; k++) push(children, arguments[k]);
  return build(type, props, children, false);
}
function ho(type, props) {
  var children = [];
  for (var k = 2; k < arguments.length; k++) push(children, arguments[k]);
  return build(type, props, children, true);
}
function build(type, props, children, open) {
  if (type === FRAGMENT) return children;
  if (props && typeof props === "object") {
    if (props.$$err && props.$$err.$$k === ERROR) return props.$$err;
    var names = objectKeys(props);
    for (var k = 0; k < names.length; k++) {
      var v = props[names[k]];
      if (v && v.$$k === ERROR) return v;
    }
  }
  if (typeof type === "function") {
    var p = {};
    if (props) { var pn = objectKeys(props); for (var j = 0; j < pn.length; j++) if (!BAD_KEYS[pn[j]]) p[pn[j]] = props[pn[j]]; }
    if (children.length > 0) p.children = children.length === 1 ? children[0] : children;
    var made;
    try { made = type(p); } catch (e) { return marker("threw", detailOf(e)); }
    // The key written on a helper component belongs to what it returns.
    if (props && props.key != null && made && (made.$$k === ELEMENT || made.$$k === ERROR) && made.key == null) {
      made = { $$k: made.$$k, type: made.type, props: made.props, children: made.children, open: made.open, key: props.key, code: made.code, detail: made.detail };
    }
    return made;
  }
  return { $$k: ELEMENT, type: StringCtor(type), props: props || null, children: children, open: open, key: props ? props.key : undefined };
}
function x(f) { try { return f(); } catch (e) { return marker("threw", detailOf(e)); } }
function xs(f) { try { return f(); } catch (e) { return { $$err: marker("threw", detailOf(e)) }; } }

function need(what) {
  if (phase !== "handler") throw new ErrorCtor("kybern." + what + " works only inside an event handler the reader triggered");
  for (var k = 0; k < actions.length; k++) if (actions[k].kind === what) throw new ErrorCtor("kybern." + what + " works once per event");
}
var kybern = {
  reply: function (text, options) {
    need("reply");
    var a = { kind: "reply", text: StringCtor(text) };
    if (options && typeof options === "object") {
      if (options.label !== undefined) a.label = StringCtor(options.label);
      if (options.value !== undefined) a.value = copy(options.value);
    }
    push(actions, a);
  },
  open: function (target) {
    need("open");
    push(actions, { kind: "open", target: typeof target === "string" ? target : copy(target) });
  },
  copy: function (text) { need("copy"); push(actions, { kind: "copy", text: StringCtor(text) }); }
};
defineProperty(kybern, "theme", { enumerable: true, get: function () { return { dark: env.dark, reducedMotion: env.reducedMotion, width: env.width }; } });
freeze(kybern);

/** A JSON copy of an agent value, within the size of one prop. Functions, symbols and runtime markers are left out. */
function copy(v) { budget = 0; values = 0; return plain(v, 0); }
function plain(v, depth) {
  if (++values > L.propValues) throw TOO_BIG;
  if (v === null) return null;
  var t = typeof v;
  if (t === "string") { budget += v.length + 2; if (budget > L.propChars) throw TOO_BIG; return v; }
  if (t === "number") { budget += 8; return isFiniteNumber(v) ? v : null; }
  if (t === "boolean") { budget += 5; return v; }
  if (t === "bigint") { budget += 8; return Number(v); }
  if (t !== "object" || depth > 24) return undefined;
  // An element where a prop takes data (\`hint={<Badge>new</Badge>}\`) reads as its words.
  if (v.$$k === ELEMENT) { var words = wordsOf(v, 0).trim(); return words ? plain(words, depth) : undefined; }
  if (v.$$k === ERROR) return undefined;
  if (v instanceof DateCtor) { var ms = v.getTime(); return isFiniteNumber(ms) ? v.toISOString() : null; }
  budget += 2;
  if (budget > L.propChars) throw TOO_BIG;
  if (isArray(v)) {
    var a = [];
    for (var k = 0; k < v.length; k++) { var c = plain(v[k], depth + 1); push(a, c === undefined ? null : c); }
    return a;
  }
  var o = {};
  var names = objectKeys(v);
  for (var j = 0; j < names.length; j++) {
    var key = names[j];
    if (BAD_KEYS[key]) continue;
    var cv = plain(v[key], depth + 1);
    if (cv !== undefined) { budget += key.length + 3; o[key] = cv; }
  }
  return o;
}
var TOO_BIG = { tooBig: true };
function wordsOf(v, depth) {
  if (typeof v === "string" || typeof v === "number") return StringCtor(v);
  if (!v || typeof v !== "object" || depth > 24) return "";
  var list = isArray(v) ? v : v.$$k === ELEMENT ? v.children : [];
  var text = "";
  for (var k = 0; k < list.length && text.length < L.textChars; k++) text += wordsOf(list[k], depth + 1);
  return text;
}

/** Elements whose text is a sentence, which can hold a piece of code. */
var PROSE = { __proto__: null, Text: 1, Cell: 1, Item: 1, Step: 1, Event: 1, Callout: 1 };
function element(type, props, children) { return { $$k: ELEMENT, type: type, props: props, children: children, open: false, key: undefined }; }
/** What a cell or a sentence says, with \`code\` written the Markdown way as code; null when it is plain text or a figure. */
function cellParts(v) {
  if (v && typeof v === "object" && (v.$$k === ELEMENT || (isArray(v) && v.some(function (part) { return part && part.$$k === ELEMENT; })))) return [v];
  if (typeof v !== "string") return null;
  var bits = v.split("\`");
  // Whole pairs, each around something. A mark left over (the next pair, still being written) is a character like any other.
  if (bits.length % 2 === 0) { var rest = bits.pop(); bits[bits.length - 1] += "\`" + rest; }
  if (bits.length < 3) return null;
  var parts = [];
  for (var k = 0; k < bits.length; k++) {
    if (k % 2 && (!bits[k].trim() || bits[k].indexOf("\\n") >= 0)) return null;
    if (bits[k]) push(parts, k % 2 ? element("Code", null, [bits[k]]) : bits[k]);
  }
  return parts;
}
${REALM_PARTS}
function headerRow(columns) {
  var head = [];
  for (var k = 0; k < columns.length; k++) {
    var c = columns[k], named = c && typeof c === "object" && c.$$k !== ELEMENT;
    push(head, element("Cell", named && (c.align === "end" || c.align === "right") ? { align: "end" } : null, [named ? (c.label !== undefined ? c.label : c.key) : c]));
  }
  return element("Row", { header: true }, head);
}
function hasHeader(kids, depth) {
  for (var k = 0; k < kids.length; k++) {
    var kid = kids[k];
    if (isArray(kid) ? depth < 8 && hasHeader(kid, depth + 1) : kid && kid.$$k === ELEMENT && kid.type === "Row" && kid.props && kid.props.header) return true;
  }
  return false;
}
/**
 * The \`Row\`s of a table whose \`rows\` hold more than text (a \`Badge\`, \`code\`): data cannot carry them, children can.
 * Null when text says it all, or when there are so many cells that only text fits a block.
 */
function tableRows(src) {
  var rows = src && src.rows, columns = src && isArray(src.columns) ? src.columns : [];
  if (!isArray(rows)) return null;
  var keys = [], labels = [], ends = [], k, r;
  for (k = 0; k < columns.length; k++) {
    var c = columns[k], named = c && typeof c === "object" && c.$$k !== ELEMENT;
    push(keys, named ? (c.key !== undefined ? c.key : c.label !== undefined ? c.label : k) : c);
    push(labels, named ? (c.label !== undefined ? c.label : c.key) : c);
    push(ends, !!named && (c.align === "end" || c.align === "right"));
  }
  for (r = 0; r < rows.length && !keys.length; r++) {
    if (rows[r] && typeof rows[r] === "object" && !isArray(rows[r]) && rows[r].$$k !== ELEMENT) { keys = objectKeys(rows[r]); labels = keys; }
  }
  var rich = false, cells = 0, made = [];
  for (r = 0; r < rows.length; r++) {
    var row = rows[r], list = [];
    if (isArray(row)) list = row;
    else if (row && typeof row === "object" && row.$$k !== ELEMENT) for (k = 0; k < keys.length; k++) push(list, row[keys[k]]);
    else push(list, row);
    cells += list.length;
    if (cells * 4 > L.nodes) return null;
    var drawn = [];
    for (k = 0; k < list.length; k++) {
      var parts = cellParts(list[k]);
      if (parts) rich = true;
      var words = parts ? "" : plain(list[k], 0);
      if (words && typeof words === "object") words = stringify(words);
      else if (typeof words === "number") words = words.toLocaleString("en-US", { maximumFractionDigits: 2 });
      else if (typeof words === "boolean") words = words ? "Yes" : "No";
      push(drawn, element("Cell", ends[k] ? { align: "end" } : null, parts || (words === null || words === undefined || words === "" ? [] : [StringCtor(words)])));
    }
    push(made, element("Row", null, drawn));
  }
  if (!rich) return null;
  if (!labels.length) return made;
  var head = [];
  for (k = 0; k < labels.length; k++) push(head, element("Cell", ends[k] ? { align: "end" } : null, [labels[k]]));
  return [element("Row", { header: true }, head)].concat(made);
}

/**
 * A slider's \`format\` written as a function: what it says of the value of this run, since no function leaves the realm. Null, which
 * shows the plain value, when it fails, says nothing, or the block does not own the value (its text would stay while the thumb moves).
 */
function formatted(fn, src) {
  if (src.value === undefined || src.value === null || typeof src.onChange !== "function") return null;
  var changed = stateChanged;
  var text = null;
  try { text = fn(src.value); } catch (_) {}
  // It draws; what it may set waits for the next event.
  stateChanged = changed;
  if (typeof text === "number") text = StringCtor(text);
  return typeof text === "string" && text.trim() ? text.slice(0, 80) : null;
}
function pushText(list, id, text) {
  if (text === "") return;
  var last = list[list.length - 1];
  if (last && last.kind === "text") {
    if (last.text.length < L.textChars) last.text = (last.text + text).slice(0, L.textChars);
    return;
  }
  if (count >= L.nodes) { overflow(list, id); return; }
  count++;
  push(list, { kind: "text", id: id, text: text.length > L.textChars ? text.slice(0, L.textChars) : text });
}
function overflow(list, id) {
  if (tooMany) return;
  tooMany = true;
  push(list, { kind: "error", id: id, code: "too-many" });
}
function segment(raw, index) {
  if (raw && (raw.$$k === ELEMENT || raw.$$k === ERROR) && raw.key !== undefined && raw.key !== null) {
    return "@" + StringCtor(raw.key).slice(0, 64);
  }
  return StringCtor(index);
}
/** \`nest\`: arrays inside arrays, which add no depth of their own but may hold themselves. */
function emit(raw, id, depth, list, nest) {
  if (raw === null || raw === undefined || raw === true || raw === false) return;
  var t = typeof raw;
  if (t === "string") { pushText(list, id, raw); return; }
  if (t === "number" || t === "bigint") { pushText(list, id, StringCtor(raw)); return; }
  if (t !== "object") return;
  if (isArray(raw)) {
    if (nest >= L.depth) { if (count < L.nodes) { count++; push(list, { kind: "error", id: id, code: "too-deep" }); } else overflow(list, id); return; }
    for (var k = 0; k < raw.length && !tooMany; k++) emit(raw[k], id + "." + segment(raw[k], k), depth, list, nest + 1);
    return;
  }
  if (count >= L.nodes) { overflow(list, id); return; }
  if (raw.$$k === ERROR) { count++; push(list, { kind: "error", id: id, code: raw.code, detail: raw.detail }); return; }
  if (raw.$$k !== ELEMENT) {
    if (raw instanceof DateCtor) { pushText(list, id, isFiniteNumber(raw.getTime()) ? raw.toISOString() : ""); return; }
    // An object written as a child (\`{run}\`): show it as JSON rather than failing.
    try { var shown = stringify(copy(raw)); pushText(list, id, shown === undefined ? "" : shown); }
    catch (e) { count++; push(list, { kind: "error", id: id, code: e === TOO_BIG ? "too-big" : "threw", detail: e === TOO_BIG ? "" : detailOf(e) }); }
    return;
  }
  if (depth >= L.depth) { count++; push(list, { kind: "error", id: id, code: "too-deep" }); return; }
  count++;
  // On a \`Frame\`'s canvas an \`img\` keeps its style, and pictures side by side are the author's own layout, never a gallery.
  if (!canvas) raw = named(raw);
  var props = {};
  var src = raw.props;
  var kids = raw.children, drawnRows = null;
  if (raw.type === "Table" && !kids.length) {
    budget = 0; values = 0;
    // Too big to hold: the copy of the prop below says so.
    try { drawnRows = tableRows(src); } catch (_) {}
    if (drawnRows) kids = drawnRows;
  } else if (raw.type === "Table" && src && isArray(src.columns) && src.columns.length && !hasHeader(kids, 0)) {
    // Names in \`columns\`, rows written as elements: the names are the header row.
    kids = [headerRow(src.columns)].concat(kids);
  }
  if (src) {
    var names = objectKeys(src);
    for (var j = 0; j < names.length; j++) {
      var name = names[j];
      if (name === "key" || name === "children" || BAD_KEYS[name]) continue;
      if (drawnRows && (name === "rows" || name === "columns")) continue;
      var v = src[name];
      if (raw.type === "Slider" && name === "format" && typeof v === "function") {
        var said = formatted(v, src);
        if (said !== null) props.format = said;
        continue;
      }
      if (typeof v === "function") {
        var ref = id + "#" + name;
        handlers[ref] = v;
        props[name] = { $handler: ref };
        continue;
      }
      try { var c = copy(v); if (c !== undefined) props[name] = c; }
      catch (e) {
        push(list, e === TOO_BIG ? { kind: "error", id: id, code: "too-big" } : { kind: "error", id: id, code: "threw", detail: detailOf(e) });
        return;
      }
    }
  }
  var node = { kind: "element", id: id, type: raw.type, props: props, children: [] };
  if (raw.open) node.open = true;
  if (raw.type === "Frame") canvas++;
  for (var i = 0; i < kids.length; i++) {
    var kid = kids[i];
    // Agents write \`code\` in text as they do in Markdown.
    if (typeof kid === "string" && PROSE[raw.type]) kid = cellParts(kid) || kid;
    emit(kid, id + "." + segment(kid, i), depth + 1, node.children, 0);
  }
  if (raw.type === "Frame") canvas--;
  push(list, node);
}

function setEnv(json) {
  var e = parse(json);
  env = { dark: !!e.dark, reducedMotion: !!e.reducedMotion, width: +e.width || 0 };
}
function render() {
  var passes = 0;
  do {
    cursor = 0; out = []; intervals = []; stateChanged = false; phase = "render";
    try { if (program) program(); }
    catch (e) { push(out, marker("threw", detailOf(e))); }
    phase = "idle";
    passes++;
  } while (stateChanged && passes < 3);
  handlers = {};
  count = 0; canvas = 0; tooMany = false;
  var nodes = [];
  for (var k = 0; k < out.length; k++) emit(out[k], StringCtor(k), 0, nodes, 0);
  var result = { nodes: nodes, intervals: intervals };
  if (stateChanged) result.loop = true;
  if (saveDue) { result.saved = saveState(); saveDue = false; }
  return result;
}

function load(json) {
  phase = "idle";
  var parts = parse(json);
  var body = "";
  var errors = [];
  for (var k = 0; k < parts.length; k++) {
    var p = parts[k];
    try { new FunctionCtor(p.code); }
    catch (e) {
      if (p.kind === "script") { push(errors, { index: k, kind: "script", detail: detailOf(e) }); break; }
      push(errors, { index: k, kind: "markup", detail: detailOf(e) });
      body += "__ui_push(__ui_err(" + stringify(detailOf(e)) + "));\\n";
      continue;
    }
    body += p.code + "\\n";
  }
  try { program = new FunctionCtor(body); }
  catch (e) { program = null; push(errors, { index: -1, kind: "program", detail: detailOf(e) }); }
  return errors;
}
def("__ui_render", function (envJson, partsJson, savedJson) {
  setEnv(envJson);
  if (typeof savedJson === "string" && slots.length === 0) restored = parse(savedJson);
  var errors = typeof partsJson === "string" ? load(partsJson) : null;
  var result = render();
  if (errors) result.load = errors;
  return stringify(result);
});
def("__ui_dispatch", function (id, argsJson, envJson) {
  setEnv(envJson);
  phase = "idle";
  var fn = hasOwn.call(handlers, id) ? handlers[id] : null;
  var done = [], error = null;
  if (typeof fn === "function") {
    actions = []; phase = "handler";
    try { fn.apply(undefined, parse(argsJson)); } catch (e) { error = detailOf(e); }
    phase = "idle"; done = actions; actions = null;
  }
  var result = render();
  result.actions = done;
  if (error !== null) result.handlerError = error;
  return stringify(result);
});
def("__ui_tick", function (slot, envJson) {
  setEnv(envJson);
  var s = slots[slot], error = null;
  if (s && s.kind === "interval" && typeof s.fn === "function") {
    phase = "tick";
    try { s.fn(); } catch (e) { error = detailOf(e); }
    phase = "idle";
  }
  var result = render();
  if (error !== null) result.handlerError = error;
  return stringify(result);
});
def("__ui_h", h);
def("__ui_ho", ho);
def("__ui_F", FRAGMENT);
def("__ui_x", x);
def("__ui_xs", xs);
def("__ui_push", function (v) { push(out, v); });
def("__ui_err", function (detail) { return marker("syntax", StringCtor(detail)); });
def("useState", useState);
def("useMemo", useMemo);
def("useInterval", useInterval);
def("kybern", kybern);
var noop = function () {};
def("console", freeze({ log: noop, info: noop, warn: noop, error: noop, debug: noop }));

function def(name, value) { defineProperty(G, name, { value: value, writable: false, enumerable: false, configurable: false }); }
})(${config});
"ready"`;
}
