// Kybern UI: one block's live runtime (`UiBlockSession`), shared by every client.
//
// The session owns the semantics; the client injects the two engines that need a library:
// - a `UiCompiler` that turns JSX into `__ui_h(type, props, ...children)` calls, and
// - a `UiSandbox` that runs program text in an isolated realm with CPU and memory limits.
//
// Each text update is split into its complete prefix, built into a program, compiled part by part (cached) and,
// when the program changed, run in the block's realm. Runs are serialized: a version, a reader event or a timer tick
// waits for the run before it, and versions that arrive meanwhile collapse into the newest. The realm returns plain
// JSON; the session re-checks all of it (types, catalog coercion, ids, sizes), keeps the previous commit's objects
// for subtrees that did not change, and only then publishes it. Host actions are accepted only from the result of a
// reader event on a handler the tree on screen has, one of each kind per event, and only as plain data within limits.
//
// A realm can be lost: its own run hit a limit, or the whole sandbox was replaced because another block hung it. The
// session keeps the block's `useState` values from its last good run and gives them to the next realm, so a block that
// did nothing wrong carries on where it was.

import {
  UI_LIMITS,
  isHandlerRef,
  type UiBlockSession,
  type UiBlockState,
  type UiHost,
  type UiHostAction,
  type UiJson,
  type UiNode,
  type UiOpenTarget,
  type UiProp,
} from "./contract.ts";
import { coerceProps } from "./catalog.ts";
import { FRAME } from "./frame.ts";
import { frameElement } from "./frameParts.ts";
import { errorMessage } from "../problem.ts";
import { emitMarkup, resolveComponentRefs, type UiProgramPart } from "./program.ts";
import { UI_PROP_VALUES, UI_REALM, UI_SAVED_CHARS, realmPrelude, type UiRealmErrorCode } from "./realm.ts";
import { createUiSplitter, type UiPiece } from "./stream.ts";

/** Turns JSX into calls. Throws on a syntax error. */
export interface UiCompiler {
  compile(code: string, options: { pragma: string; fragment: string }): string;
}

export interface UiRealmLimits {
  memoryBytes: number;
  /** Time a run may work, on the clock that counts only its own thread's work where the platform has one. */
  runMs: number;
  stackBytes: number;
}

/** One isolated JavaScript realm. Nothing of the host may be reachable from inside it. */
export interface UiRealm {
  /** Evaluates `code` as a script and returns its completion value, which must be a string. */
  run(code: string): Promise<UiRunResult>;
  dispose(): void;
}

export type UiRunErrorKind = "thrown" | "timeout" | "memory" | "crashed";

export type UiRunResult = { ok: true; value: string } | { ok: false; error: { kind: UiRunErrorKind; message: string } };

export interface UiSandbox {
  /**
   * A fresh realm. `setup` is trusted code (the block runtime) the realm evaluates once before any `run`, with a
   * budget of its own (`UI_SETUP_MS`): it is the largest script a realm runs and the first one, when a cold
   * engine is slowest. If it fails, every `run` reports `crashed`.
   */
  createRealm(limits: UiRealmLimits, setup: string): UiRealm;
}

/** What a block with the usual limits asks its realm to be, for a sandbox that prepares one ahead. */
export function usualRealm(): { limits: UiRealmLimits; setup: string } {
  return { limits: { memoryBytes: UI_LIMITS.memoryBytes, runMs: UI_LIMITS.runMs, stackBytes: STACK_BYTES }, setup: realmPrelude() };
}

/** The CPU budget for a realm's setup script. */
export const UI_SETUP_MS = 1_000;

export interface UiTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Milliseconds, monotonic. Defaults to `performance.now`. */
  now?(): number;
}

export interface UiBlockSessionOptions {
  compiler: UiCompiler;
  sandbox: UiSandbox;
  host: UiHost;
  /** Defaults to the global timers. */
  timers?: UiTimers;
  limits?: Partial<typeof UI_LIMITS>;
  /**
   * Called when a new revision is published. Call `done()` once that revision has been drawn so streaming versions
   * and continuous controls (sliders) collapse while a draw is in flight and pace by the whole trip's cost.
   * Omit when the client does not report draws.
   */
  onPublish?: (revision: number, done: () => void) => void;
}

/** The most text a realm may hand back from one run: reading it takes the UI thread some 15 ms, where a real block needs under one. */
export const MAX_RESULT_CHARS = 512 * 1024;
/** Runs that fail as a whole (timeout, memory, crash) in a row before the block stops. */
const MAX_FAILURES = 3;
/**
 * How much more time a block gets when a run hits its deadline, before that counts as a failure. A cold engine or a slow
 * machine can take several times what a render usually needs; an endless loop only takes this once.
 */
const SECOND_TRY = 5;
const STACK_BYTES = 512 * 1024;
const MAX_ID_CHARS = 512;
/** The most values the props of one block may hold together. */
const MAX_BLOCK_VALUES = 4 * UI_PROP_VALUES;
/** After a tick a block's timers rest this many times as long as it took, waiting for other blocks included, and so does the
 *  next version of a block whose compile or draw takes more than `SLOW_UPDATE_MS`: no block, or crowd of them, keeps a core busy. */
const REST = 4;
const SLOW_UPDATE_MS = 4;
/** Upper bound on streaming rest between commits, so a slow draw never freezes visible growth. */
const MAX_STREAM_REST_MS = 300;
/** Safety bound on waiting for a client's draw callback (e.g. a window hidden mid-draw). */
const DRAW_TIMEOUT_MS = 500;
/** A trip through the screen this quick (it waits for up to two frames) keeps up with a drag; after a slower one the drag's next
 *  value rests as long as the trip took, this long at most. */
const QUICK_DRAW_MS = 40;
const MAX_MOVE_REST_MS = 50;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ERROR_MESSAGES: Record<UiRealmErrorCode | "run" | "handler" | "timeout" | "memory", string> = {
  threw: "This part could not be drawn",
  syntax: "This part could not be read",
  "too-many": "This block has too many parts to show them all",
  "too-deep": "This part is nested too deeply to show",
  "too-big": "This part has too much data to show",
  "render-loop": "This block keeps changing its own state",
  run: "This block stopped responding",
  handler: "That action did not work",
  timeout: "This block took too long and was stopped",
  memory: "This block used too much memory and was stopped",
};

type Task = { kind: "version" } | { kind: "dispatch"; handler: string; args: UiJson[] } | { kind: "tick"; slot: number };

interface RawResult {
  nodes?: unknown;
  intervals?: unknown;
  actions?: unknown;
  handlerError?: unknown;
  load?: unknown;
  loop?: unknown;
  saved?: unknown;
}

interface CompiledPart {
  kind: "script" | "markup";
  code: string;
  error?: string;
}

function byteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
  }
  return bytes;
}

/** What a JSON value may still hold: characters (roughly) and separate values. */
export interface JsonBudget {
  left: number;
  values?: number;
}

/** A fresh JSON value with no prototype-sensitive keys, within a size budget; undefined if it is not JSON. */
export function sanitizeJson(value: unknown, budget: JsonBudget = { left: 256 * 1024 }, depth = 0): UiJson | undefined {
  if (budget.values !== undefined && --budget.values < 0) budget.left = -1;
  if (budget.left < 0) return undefined;
  if (value === null) return null;
  switch (typeof value) {
    case "string":
      budget.left -= value.length + 2;
      return budget.left < 0 ? undefined : value;
    case "number":
      budget.left -= 8;
      return Number.isFinite(value) ? value : null;
    case "boolean":
      budget.left -= 5;
      return value;
    case "object":
      break;
    default:
      return undefined;
  }
  if (depth > 24) return undefined;
  budget.left -= 2;
  if (budget.left < 0) return undefined;
  if (Array.isArray(value)) {
    const out: UiJson[] = [];
    for (const item of value) {
      const v = sanitizeJson(item, budget, depth + 1);
      if (budget.left < 0) return undefined;
      out.push(v === undefined ? null : v);
    }
    return out;
  }
  const out: Record<string, UiJson> = {};
  for (const key of Object.keys(value as object)) {
    if (BAD_KEYS.has(key)) continue;
    const v = sanitizeJson((value as Record<string, unknown>)[key], budget, depth + 1);
    if (budget.left < 0) return undefined;
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

function errorNode(id: string, code: string, detail?: unknown): UiNode {
  const message = ERROR_MESSAGES[code as UiRealmErrorCode] ?? ERROR_MESSAGES.threw;
  const node: UiNode = { kind: "error", id, message };
  if (typeof detail === "string" && detail) node.detail = detail.slice(0, 500);
  return Object.freeze(node);
}

/** Turns a realm's output into checked, coerced, structurally shared nodes. */
class Committer {
  readonly next = new Map<string, UiNode>();
  /** Every handler the tree shows, with the control it is on. */
  readonly handlers = new Map<string, HandlerSite>();
  private count = 0;
  private readonly budget: Required<JsonBudget> = { left: MAX_RESULT_CHARS, values: MAX_BLOCK_VALUES };
  /** Ids in use, with the number the next node of the same id tries. */
  private ids = new Map<string, number>();
  private stopped = false;
  /** Frames around the element being read: inside one, `style` counts (`frameParts.ts`). */
  private frames = 0;
  private blurs = 0;
  private pictures = 0;

  private readonly prev: ReadonlyMap<string, UiNode>;
  private readonly limits: typeof UI_LIMITS;

  constructor(prev: ReadonlyMap<string, UiNode>, limits: typeof UI_LIMITS) {
    this.prev = prev;
    this.limits = limits;
  }

  /** `depth` counts catalog elements; `nest` also counts unknown ones, whose children take their place. */
  list(raw: unknown, parentId: string, depth: number, nest: number, prevList: readonly UiNode[] | undefined): readonly UiNode[] {
    const out: UiNode[] = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) this.node(raw[i], parentId, i, depth, nest, out);
    }
    if (prevList && prevList.length === out.length && out.every((node, i) => node === prevList[i])) return prevList;
    return Object.freeze(out);
  }

  private uniqueId(raw: unknown, parentId: string, index: number): string {
    let id = typeof raw === "string" && raw.length > 0 && raw.length <= MAX_ID_CHARS ? raw : `${parentId}.~${index}`;
    if (this.ids.has(id)) {
      const taken = id;
      let n = this.ids.get(taken)!;
      while (this.ids.has(`${taken}~${n}`)) n++;
      this.ids.set(taken, n + 1);
      id = `${taken}~${n}`;
    }
    this.ids.set(id, 1);
    return id;
  }

  private node(raw: unknown, parentId: string, index: number, depth: number, nest: number, out: UiNode[]): void {
    if (this.stopped || !raw || typeof raw !== "object") return;
    const r = raw as Record<string, unknown>;
    if (this.count >= this.limits.nodes) {
      this.stopped = true;
      out.push(errorNode(this.uniqueId(undefined, parentId, index), "too-many"));
      return;
    }
    if (r.kind === "text") {
      if (typeof r.text !== "string") return;
      const id = this.uniqueId(r.id, parentId, index);
      this.count++;
      const prev = this.prev.get(id);
      const node: UiNode =
        prev && prev.kind === "text" && prev.text === r.text ? prev : Object.freeze({ kind: "text", id, text: r.text.slice(0, 20_000) });
      this.next.set(id, node);
      out.push(node);
      return;
    }
    if (r.kind === "error") {
      const id = this.uniqueId(r.id, parentId, index);
      this.count++;
      const fresh = errorNode(id, typeof r.code === "string" ? r.code : "threw", r.detail);
      const prev = this.prev.get(id);
      const node = prev && prev.kind === "error" && jsonEqual(prev, fresh) ? prev : fresh;
      this.next.set(id, node);
      out.push(node);
      return;
    }
    if (r.kind !== "element" || typeof r.type !== "string" || r.type.length > 64) return;
    const id = this.uniqueId(r.id, parentId, index);
    if (depth >= this.limits.depth || nest >= 2 * this.limits.depth) {
      this.count++;
      out.push(errorNode(id, "too-deep"));
      return;
    }
    const rawProps = r.props && typeof r.props === "object" && !Array.isArray(r.props) ? (r.props as Record<string, unknown>) : {};
    const clean = this.cleanProps(rawProps);
    const part = this.frames > 0 ? frameElement({ id, type: r.type, props: clean, children: Array.isArray(r.children) ? r.children : [] }) : null;
    const type = part ? part.type : r.type, kids = part ? part.children : r.children;
    const props = part ? this.frameProps(part.props) : coerceProps(type, clean);
    if (props === null) {
      // Not in the catalog: its children render in its place.
      if (Array.isArray(r.children)) {
        for (let i = 0; i < r.children.length; i++) this.node(r.children[i], id, i, depth, nest + 1, out);
      }
      return;
    }
    checkReferences(type, props);
    if (type === "Choice" && !props.onChoose) props.onChoose = { $handler: `$choose:${id}` };
    for (const prop of Object.keys(props)) {
      const v = props[prop];
      if (isHandlerRef(v)) this.handlers.set(v.$handler, { type, prop });
    }
    this.count++;
    const prev = this.prev.get(id);
    const prevChildren = prev && prev.kind === "element" ? prev.children : undefined;
    if (type === "Frame") this.frames++;
    const children = this.list(kids, id, depth + 1, nest + 1, prevChildren);
    if (type === "Frame") this.frames--;
    const open = r.open === true;
    // Props that did not change keep their object when only the children did, so what is worked out from them (a style) holds.
    const same = prev && prev.kind === "element" && prev.type === type && jsonEqual(prev.props, props) ? prev : undefined;
    if (same && (same.open === true) === open && same.children === children) {
      this.next.set(id, same);
      out.push(same);
      return;
    }
    const node: UiNode = { kind: "element", id, type, props: same ? same.props : Object.freeze(props), children };
    if (open) node.open = true;
    Object.freeze(node);
    this.next.set(id, node);
    out.push(node);
  }

  /** A frame part's props: already plain; the costly ones are counted over the whole block. */
  private frameProps(props: Record<string, unknown>): Record<string, UiProp> {
    const style = props.style as Record<string, unknown> | undefined;
    if (style && (style.backdropFilter ?? style.WebkitBackdropFilter) !== undefined && ++this.blurs > FRAME.blurs) props = { ...props, style: { ...style, backdropFilter: "none", WebkitBackdropFilter: "none" } };
    if (props.layers && ++this.pictures > FRAME.pictures) props = { ...props, layers: [] };
    return Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined)) as Record<string, UiProp>;
  }

  private cleanProps(raw: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
      if (BAD_KEYS.has(key)) continue;
      const v = raw[key];
      if (isHandlerRef(v)) {
        if (v.$handler.length <= MAX_ID_CHARS + 64) out[key] = { $handler: v.$handler };
        continue;
      }
      const clean = sanitizeJson(v, this.budget);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
}

/** Where a handler sits: what the reader does there decides what it may ask of the host. */
interface HandlerSite {
  type: string;
  prop: string;
}

/** Controls whose `onChange` runs while a value is still moving (a drag, a keystroke): not a moment the reader chose. */
const MOVING = new Set(["Slider", "TextField", "NumberField"]);
const isMoving = (site: HandlerSite) => site.prop === "onChange" && MOVING.has(site.type);

// Characters that change what text looks like without showing themselves: controls, and the ones that reorder or hide.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "g");

/**
 * A path a block may name: relative to the project, or absolute (the host decides whether it may be read). Never one
 * that climbs out (`..`), starts at a home folder, or names a scheme or another machine (`\\host\share` alone makes
 * Windows sign in to that host).
 */
function checkPath(v: unknown): string | undefined {
  const text = checkString(v, 1024);
  if (!text) return undefined;
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // Not percent-encoded: a file may have a `%` in its name.
  }
  for (const path of [text, decoded]) {
    if (HIDDEN.test(path) || /^\s*(?:~|[\\/]{2})/.test(path) || path.split(/[\\/]/).includes("..")) return undefined;
    if (/^\s*[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return undefined;
  }
  return text;
}

/** An `http(s)` address whose host is where it looks to be: no sign-in part, spaces or backslashes. */
function checkUrl(v: unknown): string | undefined {
  const url = checkString(v, 4096);
  return url && !HIDDEN.test(url) && /^https?:\/\/[^\s\\/?#@]+(?:[/?#][^\s\\]*)?$/i.test(url) ? url : undefined;
}

/** A Git revision, which can never read as an option (`--output=…`). */
function checkRevision(v: unknown): string | undefined {
  const text = checkString(v, 200);
  return text && /^[\w@][\w@{}./~^+-]*$/.test(text) && !text.includes("..") ? text : undefined;
}

/** Drops references a renderer would follow by itself, before any tap, when a block may not name them. */
function checkReferences(type: string, props: Record<string, unknown>): void {
  const keep = (name: string, check: (v: unknown) => string | undefined) => {
    if (props[name] !== undefined && props[name] !== "" && check(props[name]) === undefined) delete props[name];
  };
  if (type === "Image" || type === "FrameImage") keep("src", (v) => (typeof v === "string" && /^https:/i.test(v) ? checkUrl(v) : checkPath(v)));
  if (type === "File" || type === "Diff") keep("path", checkPath);
  if (type === "Diff") {
    keep("base", checkRevision);
    keep("head", checkRevision);
  }
  if (type === "Commit") keep("sha", checkRevision);
}

function checkString(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0") ? v : undefined;
}

function openTarget(raw: unknown): UiOpenTarget | null {
  if (typeof raw === "string") {
    if (raw.length > 4096) return null;
    const text = raw.trim();
    if (/^https?:/i.test(text)) return checkUrl(text) ? { kind: "url", url: text } : null;
    const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(text);
    const path = checkPath(m?.[1]);
    if (!path) return null;
    const target: UiOpenTarget = { kind: "file", path };
    if (m?.[2]) target.line = Number(m[2]);
    if (m?.[3]) target.endLine = Number(m[3]);
    return target;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const line = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);
  switch (t.kind) {
    case "file": {
      const path = checkPath(t.path);
      if (!path) return null;
      const target: UiOpenTarget = { kind: "file", path };
      if (line(t.line)) target.line = line(t.line);
      if (line(t.endLine)) target.endLine = line(t.endLine);
      return target;
    }
    case "diff": {
      const target: UiOpenTarget = { kind: "diff" };
      for (const key of ["path", "base", "head"] as const) {
        if (t[key] === undefined) continue;
        const v = key === "path" ? checkPath(t[key]) : checkRevision(t[key]);
        if (!v) return null;
        target[key] = v;
      }
      return target;
    }
    case "commit": {
      const sha = checkString(t.sha, 64);
      return sha && /^[0-9a-f]{4,64}$/i.test(sha) ? { kind: "commit", sha } : null;
    }
    case "pr":
      return line(t.number) ? { kind: "pr", number: line(t.number)! } : null;
    case "task":
    case "note":
    case "thread": {
      const id = checkString(t.id, 200);
      return id && /^[\w.:-]+$/.test(id) ? { kind: t.kind, id } : null;
    }
    case "url": {
      const url = checkUrl(t.url);
      return url ? { kind: "url", url } : null;
    }
    default:
      return null;
  }
}

/** A host action from a realm, checked: plain data, known kinds, within limits. Null when it does not pass. */
export function checkHostAction(raw: unknown): UiHostAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  switch (a.kind) {
    case "reply": {
      const text = checkString(typeof a.text === "string" ? a.text.trim() : undefined, 4000);
      if (!text) return null;
      const action: UiHostAction = { kind: "reply", text };
      if (a.label !== undefined) {
        // What the reader sees sent: one line, with nothing in it they cannot see.
        const label = checkString(typeof a.label === "string" ? a.label.replace(/\s+/g, " ").replace(HIDDEN_ALL, "").trim() : undefined, 200);
        if (!label) return null;
        action.label = label;
      }
      if (a.value !== undefined) {
        const budget = { left: 16 * 1024 };
        const value = sanitizeJson(a.value, budget);
        if (value === undefined || budget.left < 0) return null;
        action.value = value;
      }
      return action;
    }
    case "open": {
      const target = openTarget(a.target);
      return target ? { kind: "open", target } : null;
    }
    case "copy": {
      // Pasted into a terminal, an escape sequence or a last line break would act before the reader does.
      const text = checkString(typeof a.text === "string" ? a.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trimEnd() : undefined, 100_000);
      return text ? { kind: "copy", text } : null;
    }
    default:
      return null;
  }
}

function errorKindMessage(kind: UiRunErrorKind): string {
  return kind === "timeout" ? ERROR_MESSAGES.timeout : kind === "memory" ? ERROR_MESSAGES.memory : ERROR_MESSAGES.run;
}

export function createUiBlockSession(options: UiBlockSessionOptions): UiBlockSession {
  const { compiler, sandbox, host } = options;
  const limits = { ...UI_LIMITS, ...options.limits } as typeof UI_LIMITS;
  const timers: UiTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  const now = () => (timers.now ? timers.now() : performance.now());

  const listeners = new Set<(state: UiBlockState) => void>();
  const splitter = createUiSplitter();
  /** The parts of the version compiled last: streaming mostly adds to the end, so the rest is found here. */
  let compiled = new Map<string, CompiledPart>();
  /** Settled pieces reused by `splitter` keep their identity, so their emitted + compiled parts are cached per piece. */
  const pieceCompiled = new WeakMap<UiPiece, CompiledPart[]>();
  const queue: Task[] = [];
  const timerHandles = new Map<number, { ms: number; handle: unknown }>();
  const firedOnce = new Set<number>();

  let state: UiBlockState = Object.freeze({ status: "streaming", revision: 0, nodes: Object.freeze([]), animating: false });
  let index: ReadonlyMap<string, UiNode> = new Map();
  let handlers: ReadonlyMap<string, HandlerSite> = new Map();
  /** `useState` values after the last good run, as the realm wrote them: what a new realm starts from. */
  let saved: string | null = null;
  let retried = false;
  /** The deadline of the block's runs: `runMs`, or `SECOND_TRY` times that once a run has needed it. */
  let runMs: number = limits.runMs;
  /** Until when the block's timers rest. */
  let quietUntil = 0;
  /** When the next streaming version may be compiled/run, the newest one waiting for that, and its timer. */
  let restUntil = 0;
  let waiting: string | null = null;
  let waitTimer: unknown = null;
  /** Whole-trip draw back-pressure: while the client is drawing `drawRev`, streaming versions and moving dispatches wait. */
  let drawing = false;
  let drawRev = 0;
  let drawTimer: unknown = null;
  let drawTripStart = 0;
  let drawFromStream = false;
  /** Until when a drag's next value waits: a block that is slow to draw leaves the thread to the control under the finger. */
  let moveUntil = 0;
  let moveTimer: unknown = null;
  let versionTripStart: number | null = null;
  let lastSource: string | null = null;
  let lastComplete = false;
  let goodNodes: readonly UiNode[] = state.nodes;
  let problem: UiNode | null = null;
  let complete = false;
  let parts: CompiledPart[] = [];
  let programKey = "";
  let loadedKey: string | null = null;
  let failed: { message: string; detail?: string } | null = null;
  let realm: UiRealm | null = null;
  let running = false;
  let disposed = false;
  let visible = true;
  let failures = 0;
  let pausedStreaming = false;
  let intervals: { slot: number; ms: number }[] = [];
  let everCommitted = false;

  function clearDraw(): void {
    drawing = false;
    if (drawTimer !== null) timers.clearTimeout(drawTimer);
    drawTimer = null;
  }

  function startDraw(rev: number, fromStream: boolean, tripStart: number): void {
    if (!options.onPublish || disposed || failed) return;
    clearDraw();
    drawing = true;
    drawRev = rev;
    drawFromStream = fromStream;
    drawTripStart = tripStart;
    options.onPublish(rev, () => finishDraw(rev));
    if (drawing && drawRev === rev) {
      drawTimer = timers.setTimeout(() => finishDraw(rev), DRAW_TIMEOUT_MS);
    }
  }

  function finishDraw(rev: number): void {
    if (disposed || !drawing || rev !== drawRev) return;
    clearDraw();
    const finished = now();
    if (drawFromStream && !complete) {
      const took = Math.max(0, finished - drawTripStart);
      if (took > SLOW_UPDATE_MS) {
        const rest = Math.min(MAX_STREAM_REST_MS, Math.round(took * REST));
        restUntil = Math.max(restUntil, finished + rest);
      }
    }
    const drew = finished - drawTripStart;
    if (drew > QUICK_DRAW_MS) moveUntil = finished + Math.min(MAX_MOVE_REST_MS, drew);
    if (waiting !== null && !failed) {
      if (!complete && finished < restUntil) {
        scheduleWait(restUntil - finished);
      } else {
        const next = waiting;
        waiting = null;
        update(next, false);
      }
    }
    if (queue.length > 0 && !failed) void pump();
  }

  function publish(next: Omit<UiBlockState, "revision">, fromStream = false, tripStart = now()): boolean {
    if (
      next.status === state.status &&
      next.nodes === state.nodes &&
      next.animating === state.animating &&
      next.error?.message === state.error?.message &&
      next.error?.detail === state.error?.detail
    ) {
      return false;
    }
    const s: UiBlockState = { ...next, revision: state.revision + 1 };
    if (!s.error) delete s.error;
    state = Object.freeze(s);
    for (const listener of [...listeners]) listener(state);
    if (options.onPublish && !failed) startDraw(state.revision, fromStream, tripStart);
    return true;
  }

  function currentNodes(): readonly UiNode[] {
    if (!problem) return goodNodes;
    return Object.freeze([...goodNodes, problem]);
  }

  function publishCurrent(fromStream = false, tripStart = now()): boolean {
    const status = failed ? "failed" : complete && programKey === loadedKey ? "ready" : "streaming";
    return publish(
      {
        status,
        nodes: currentNodes(),
        animating: !failed && intervals.length > 0,
        ...(failed ? { error: failed } : {}),
      },
      fromStream,
      tripStart,
    );
  }

  function fail(message: string, detail?: string): void {
    failed = detail ? { message, detail } : { message };
    clearTimers();
    clearDraw();
    stopWaiting();
    intervals = [];
    queue.length = 0;
    publishCurrent();
  }

  function compilePart(kind: "script" | "markup", source: string): CompiledPart {
    let part: CompiledPart;
    if (!source.includes("<")) {
      // No JSX to compile; a hand-written `__ui_h(Name, …)` still resolves its name.
      part = { kind, code: source.includes("__ui_h(") ? resolveComponentRefs(source) : source };
    } else {
      try {
        part = { kind, code: resolveComponentRefs(compiler.compile(source, { pragma: UI_REALM.pragma, fragment: UI_REALM.fragment })) };
      } catch (e) {
        const detail = errorMessage(e);
        part = kind === "script" ? { kind, code: "", error: detail } : { kind, code: `__ui_push(__ui_err(${JSON.stringify(detail)}));`, error: detail };
      }
    }
    return part;
  }

  function scheduleWait(ms: number): void {
    if (waitTimer !== null) return;
    waitTimer = timers.setTimeout(() => {
      waitTimer = null;
      if (disposed || failed) return;
      if (waiting !== null) {
        const next = waiting;
        waiting = null;
        update(next, false);
      }
      // Newer text that changes nothing starts no run of its own; one parked before it still has to.
      if (queue.length > 0) void pump();
    }, Math.max(0, Math.ceil(ms)));
  }

  function update(source: string, isComplete: boolean): void {
    if (disposed || failed) return;
    const started = now();
    if (!isComplete && !complete) {
      if (drawing) {
        waiting = source;
        return;
      }
      if (started < restUntil) {
        waiting = source;
        scheduleWait(restUntil - started);
        return;
      }
    }
    stopWaiting();
    const enqueued = read(source, isComplete);
    const took = now() - started;
    if (!isComplete && !complete) {
      if (enqueued) versionTripStart ??= started;
      restUntil = took > SLOW_UPDATE_MS ? Math.max(restUntil, started + took * (1 + REST)) : options.onPublish ? restUntil : 0;
    } else if (complete) {
      restUntil = 0;
    }
  }

  function stopWaiting(): void {
    waiting = null;
    if (waitTimer !== null) timers.clearTimeout(waitTimer);
    waitTimer = null;
  }

  function pieceProgramParts(piece: UiPiece): UiProgramPart[] {
    if (piece.kind === "script") return [{ kind: "script", source: piece.code }];
    const out: UiProgramPart[] = [];
    for (const script of piece.scripts) out.push({ kind: "script", source: script.code });
    const code = emitMarkup(piece.node);
    if (code) {
      const top = piece.node.kind === "element" ? `__ui_x(() => ${code})` : code;
      out.push({ kind: "markup", source: `__ui_push(${top});` });
    }
    return out;
  }

  /** Splits, compiles and, when the program changed, runs one version of the source. Returns whether a run was enqueued. */
  function read(source: string, isComplete: boolean): boolean {
    const nextComplete = complete || isComplete;
    if (source === lastSource && nextComplete === lastComplete) return false;
    if (byteLength(source) > limits.sourceBytes) {
      complete = true;
      lastSource = source;
      lastComplete = true;
      fail("This block is too long to show", `The block is ${byteLength(source)} bytes; the limit is ${limits.sourceBytes}.`);
      return false;
    }
    const wasComplete = complete;
    complete = nextComplete;
    lastSource = source;
    lastComplete = complete;
    const split = splitter.split(source, complete);
    const next: CompiledPart[] = [];
    const used = new Map<string, CompiledPart>();
    let scriptFailed = false;
    for (const piece of split.pieces) {
      const settledPiece = !complete && piece.start < split.settled;
      const cachedParts = pieceCompiled.get(piece);
      if (cachedParts) {
        for (const part of cachedParts) {
          if (part.error && part.kind === "script") {
            if (complete) {
              fail("This block could not be read", part.error);
              return false;
            }
            scriptFailed = true;
            break;
          }
          next.push(part);
        }
        if (scriptFailed) break;
        continue;
      }
      const built: CompiledPart[] = [];
      for (const item of pieceProgramParts(piece)) {
        const cacheKey = `${item.kind}\u0000${item.source}`;
        const part = used.get(cacheKey) ?? compiled.get(cacheKey) ?? compilePart(item.kind, item.source);
        used.set(cacheKey, part);
        built.push(part);
        if (part.error && part.kind === "script") {
          if (complete) {
            fail("This block could not be read", part.error);
            return false;
          }
          // A closed script that does not compile: run what comes before it while the rest streams.
          scriptFailed = true;
          break;
        }
        next.push(part);
      }
      if (settledPiece && !scriptFailed) pieceCompiled.set(piece, built);
      if (scriptFailed) break;
    }
    compiled = used;
    if (complete && split.problems.length > 0) {
      next.push({ kind: "markup", code: `__ui_push(__ui_err(${JSON.stringify(split.problems.join(" "))}));` });
    }
    const key = next.map((p) => p.code).join("\n\u0000");
    const changed = key !== programKey;
    parts = next;
    programKey = key;
    if (changed) {
      if (pausedStreaming && !complete) return false;
      enqueue({ kind: "version" });
      return true;
    }
    if (complete !== wasComplete) {
      enqueue({ kind: "version" });
      return true;
    }
    return false;
  }

  function isMovingTask(task: Task): boolean {
    if (task.kind !== "dispatch") return false;
    const site = handlers.get(task.handler);
    return !!site && isMoving(site);
  }

  function enqueue(task: Task): void {
    if (disposed || failed) return;
    if (task.kind === "dispatch" && isMovingTask(task)) {
      // A drag faster than the realm or draw: collapse into the single queued update for this control.
      const existing = queue.findIndex((t) => t.kind === "dispatch" && t.handler === task.handler);
      if (existing >= 0) {
        (queue[existing] as Extract<Task, { kind: "dispatch" }>).args = task.args;
        return;
      }
    }
    if (task.kind === "version" && queue.some((t) => t.kind === "version")) {
      // A queued streaming version may have been parked behind `drawing` or `restUntil`; wake `pump` now that `complete` or timing may allow it.
      void pump();
      return;
    }
    if (task.kind === "tick" && queue.some((t) => t.kind === "tick" && t.slot === task.slot)) return;
    queue.push(task);
    void pump();
  }

  function nextRunnableIndex(): number {
    for (let i = 0; i < queue.length; i++) {
      const task = queue[i]!;
      if (task.kind === "version") {
        if (complete) return i;
        if (!drawing && now() >= restUntil) return i;
        continue;
      }
      if (task.kind === "dispatch") {
        if (!isMovingTask(task) || (!drawing && now() >= moveUntil)) return i;
        continue;
      }
      if (task.kind === "tick") {
        if (!drawing) return i;
        continue;
      }
    }
    return -1;
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (!disposed && !failed) {
        const idx = nextRunnableIndex();
        if (idx < 0) break;
        const task = queue.splice(idx, 1)[0]!;
        const started = now();
        try {
          await execute(task);
        } catch (e) {
          // Nothing a realm returns should get here; if it does, it costs its own block and nothing else.
          fail(ERROR_MESSAGES.run, errorMessage(e));
        }
        if (task.kind === "tick") quietUntil = Math.max(quietUntil, started) + (now() - started) * (1 + REST);
        scheduleTimers();
      }
    } finally {
      running = false;
    }
    if (!disposed) {
      if (!drawing && moveTimer === null && now() < moveUntil && queue.some(isMovingTask)) {
        moveTimer = timers.setTimeout(() => {
          moveTimer = null;
          void pump();
        }, moveUntil - now());
      }
      if (!drawing && !complete && queue.some((t) => t.kind === "version") && now() < restUntil) {
        scheduleWait(restUntil - now());
      }
      publishCurrent();
    }
  }

  function ensureRealm(): UiRealm {
    if (!realm) {
      realm = sandbox.createRealm({ memoryBytes: limits.memoryBytes, runMs, stackBytes: STACK_BYTES }, realmPrelude(limits));
      loadedKey = null;
    }
    return realm;
  }

  function environmentJson(): string {
    try {
      const env = host.environment();
      return JSON.stringify({ dark: !!env.dark, reducedMotion: !!env.reducedMotion, width: Number(env.width) || 0 });
    } catch {
      return JSON.stringify({ dark: false, reducedMotion: false, width: 0 });
    }
  }

  async function execute(task: Task): Promise<void> {
    // The control may have left the tree while the event waited.
    const site = task.kind === "dispatch" ? handlers.get(task.handler) : undefined;
    if (task.kind === "dispatch" && !site) return;
    if (task.kind === "dispatch" && task.handler.startsWith("$choose:")) {
      builtinChoose(task.handler.slice("$choose:".length), task.args);
      return;
    }
    if (task.kind === "version" && programKey === loadedKey && everCommitted) {
      publishCurrent();
      return;
    }
    const r = ensureRealm();
    let code = "";
    const env = JSON.stringify(environmentJson());
    const key = programKey;
    const reload = key !== loadedKey;
    const partsJson = reload ? JSON.stringify(JSON.stringify(parts.map((p) => ({ kind: p.kind, code: p.code })))) : "";
    // A realm that has loaded nothing yet starts from the state the last one had.
    const load = `, ${partsJson}${loadedKey === null && saved !== null ? `, ${JSON.stringify(saved)}` : ""}`;
    switch (task.kind) {
      case "version":
        code += `${UI_REALM.render}(${env}${reload ? load : ""})`;
        break;
      case "dispatch":
      case "tick":
        if (reload) code += `${UI_REALM.render}(${env}${load});\n`;
        code +=
          task.kind === "dispatch"
            ? `${UI_REALM.dispatch}(${JSON.stringify(task.handler)}, ${JSON.stringify(JSON.stringify(task.args))}, ${env})`
            : `${UI_REALM.tick}(${task.slot}, ${env})`;
        break;
    }
    const result = await r.run(code);
    if (disposed) return;
    if (!result.ok) {
      if (result.error.kind === "crashed" && !retried) {
        // The realm went away under this block (the sandbox was replaced or let it go): not its doing. Once more.
        retried = true;
        again(task);
        return;
      }
      if (result.error.kind === "timeout" && runMs === limits.runMs) {
        runMs = limits.runMs * SECOND_TRY;
        again(task);
        return;
      }
      runFailed(task, result.error.kind, result.error.message);
      return;
    }
    loadedKey = key;
    if (result.value.length > MAX_RESULT_CHARS) {
      runFailed(task, "thrown", "The block produced more output than a block may show.", ERROR_MESSAGES["too-big"]);
      return;
    }
    let raw: RawResult;
    try {
      raw = JSON.parse(result.value) as RawResult;
    } catch {
      runFailed(task, "thrown", "The block's runtime returned something that is not JSON.");
      return;
    }
    if (!raw || typeof raw !== "object") {
      runFailed(task, "thrown", "The block's runtime returned nothing.");
      return;
    }
    if (Array.isArray(raw.load)) {
      const bad = raw.load.find((e) => e && typeof e === "object" && ((e as { kind?: unknown }).kind === "script" || (e as { kind?: unknown }).kind === "program"));
      if (bad) {
        const detail = typeof (bad as { detail?: unknown }).detail === "string" ? (bad as { detail: string }).detail : undefined;
        if (complete) {
          fail("This block could not be read", detail);
          return;
        }
      }
    }
    failures = 0;
    retried = false;
    if (typeof raw.saved === "string" && raw.saved.length <= 2 * UI_SAVED_CHARS) saved = raw.saved;
    pausedStreaming = false;
    commit(raw.nodes);
    problem = null;
    if (typeof raw.handlerError === "string") problem = errorNode("$event", "handler", raw.handlerError);
    if (raw.loop === true) problem = errorNode("$loop", "render-loop");
    setIntervals(raw.intervals);
    if (task.kind === "dispatch" && Array.isArray(raw.actions) && raw.actions.length > 0) {
      if (isMoving(site!)) problem = errorNode("$event", "handler", "kybern.reply, open and copy work from a button or a choice, not while a value is changing.");
      const done = new Set<string>();
      for (const a of isMoving(site!) ? [] : raw.actions.slice(0, 8)) {
        const action = checkHostAction(a);
        if (action && !done.has(action.kind)) {
          done.add(action.kind);
          try {
            host.act(action);
          } catch {
            // The host's own failure is the host's to report.
          }
        }
      }
    }
    const tripStart = task.kind === "version" ? (versionTripStart ?? now()) : now();
    if (task.kind === "version") versionTripStart = null;
    publishCurrent(task.kind === "version" && !complete, tripStart);
  }

  function runFailed(task: Task, kind: UiRunErrorKind, detail: string, message = errorKindMessage(kind)): void {
    failures++;
    // A run cut off half way leaves half-changed state behind: the next one starts from the last good state.
    if (kind !== "thrown") dropRealm();
    if (failures >= MAX_FAILURES || (complete && task.kind === "version")) {
      if (!complete) {
        // Keep the last good tree while the rest streams; try once more when the block is complete.
        pausedStreaming = true;
        failures = MAX_FAILURES - 1;
        problem = errorNode("$run", kind === "timeout" ? "timeout" : kind === "memory" ? "memory" : "run", detail);
        publishCurrent();
        return;
      }
      fail(failures >= MAX_FAILURES ? "This block stopped because it kept failing" : message, detail);
      return;
    }
    problem = errorNode("$run", kind === "timeout" ? "timeout" : kind === "memory" ? "memory" : "run", detail);
    publishCurrent();
  }

  /** Runs a task again next, in a new realm with the state the block had. It took no action, so an event is safe to repeat. */
  function again(task: Task): void {
    dropRealm();
    queue.unshift(task);
  }

  function dropRealm(): void {
    realm?.dispose();
    realm = null;
    loadedKey = null;
  }

  function commit(rawNodes: unknown): void {
    const committer = new Committer(index, limits);
    const nodes = committer.list(rawNodes, "", 0, 0, goodNodes);
    index = committer.next;
    handlers = committer.handlers;
    goodNodes = nodes;
    everCommitted = true;
  }

  function findNode(id: string, nodes: readonly UiNode[] = goodNodes): UiNode | undefined {
    return index.get(id) ?? nodes.find((n) => n.id === id);
  }

  function builtinChoose(id: string, args: UiJson[]): void {
    const node = findNode(id);
    if (!node || node.kind !== "element" || node.type !== "Choice") return;
    const options = Array.isArray(node.props.options) ? (node.props.options as { label: string; value: UiJson }[]) : [];
    const picked = args[0];
    const option = options.find((o) => jsonEqual(o.value, picked)) ?? (typeof picked === "number" ? options[picked] : undefined);
    if (!option) return;
    const action = checkHostAction({ kind: "reply", text: option.label, label: option.label, value: option.value });
    if (action) host.act(action);
  }

  function setIntervals(raw: unknown): void {
    const next: { slot: number; ms: number }[] = [];
    if (Array.isArray(raw)) {
      for (const item of raw.slice(0, limits.intervals)) {
        const it = item as { slot?: unknown; ms?: unknown };
        if (typeof it?.slot === "number" && Number.isInteger(it.slot) && it.slot >= 0 && typeof it.ms === "number" && Number.isFinite(it.ms)) {
          next.push({ slot: it.slot, ms: Math.max(limits.minIntervalMs, Math.round(it.ms)) });
        }
      }
    }
    intervals = next;
  }

  function clearTimers(): void {
    for (const { handle } of timerHandles.values()) timers.clearTimeout(handle);
    timerHandles.clear();
  }

  function reducedMotion(): boolean {
    try {
      return !!host.environment().reducedMotion;
    } catch {
      return false;
    }
  }

  function scheduleTimers(): void {
    if (!visible || failed || disposed) {
      clearTimers();
      return;
    }
    const wanted = new Map(intervals.map((i) => [i.slot, i.ms]));
    for (const [slot, t] of timerHandles) {
      if (wanted.get(slot) !== t.ms) {
        timers.clearTimeout(t.handle);
        timerHandles.delete(slot);
      }
    }
    const once = reducedMotion();
    for (const [slot, ms] of wanted) {
      if (timerHandles.has(slot)) continue;
      if (once && firedOnce.has(slot)) continue;
      const wait = (delay: number) => {
        const handle = timers.setTimeout(() => {
          const rest = quietUntil - now();
          if (rest > 0) return wait(rest);
          timerHandles.delete(slot);
          if (once) firedOnce.add(slot);
          enqueue({ kind: "tick", slot });
        }, delay);
        timerHandles.set(slot, { ms, handle });
      };
      wait(ms);
    }
  }

  return {
    update,
    dispatch(handler: string, args: UiJson[]): void {
      if (disposed || failed || typeof handler !== "string" || handler.length > MAX_ID_CHARS + 80) return;
      const clean = sanitizeJson(Array.isArray(args) ? args : [], { left: 64 * 1024 });
      if (!Array.isArray(clean) || !handlers.has(handler)) return;
      enqueue({ kind: "dispatch", handler, args: clean });
    },
    setVisible(next: boolean): void {
      if (visible === next) return;
      visible = next;
      if (!visible) for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.kind === "tick") queue.splice(i, 1);
      scheduleTimers();
    },
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearTimers();
      clearDraw();
      if (moveTimer !== null) timers.clearTimeout(moveTimer);
      stopWaiting();
      queue.length = 0;
      listeners.clear();
      realm?.dispose();
      realm = null;
    },
  };
}

