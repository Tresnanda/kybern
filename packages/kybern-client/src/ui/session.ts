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
// reader event and only as plain data within limits.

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
} from "./contract.ts";
import { coerceProps } from "./catalog.ts";
import { errorMessage } from "../problem.ts";
import { programParts, resolveComponentRefs } from "./program.ts";
import { UI_REALM, realmPrelude, type UiRealmErrorCode } from "./realm.ts";
import { splitUiSource } from "./stream.ts";

/** Turns JSX into calls. Throws on a syntax error. */
export interface UiCompiler {
  compile(code: string, options: { pragma: string; fragment: string }): string;
}

export interface UiRealmLimits {
  memoryBytes: number;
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

/** The CPU budget for a realm's setup script. */
export const UI_SETUP_MS = 1_000;

export interface UiTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface UiBlockSessionOptions {
  compiler: UiCompiler;
  sandbox: UiSandbox;
  host: UiHost;
  /** Defaults to the global timers. */
  timers?: UiTimers;
  limits?: Partial<typeof UI_LIMITS>;
}

/** The most text a realm may hand back from one run. */
const MAX_RESULT_CHARS = 2 * 1024 * 1024;
/** Runs that fail as a whole (timeout, memory, crash) in a row before the block stops. */
const MAX_FAILURES = 3;
const STACK_BYTES = 512 * 1024;
const MAX_ID_CHARS = 512;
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

/** A fresh JSON value with no prototype-sensitive keys, within a size budget; undefined if it is not JSON. */
export function sanitizeJson(value: unknown, budget = { left: 256 * 1024 }, depth = 0): UiJson | undefined {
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
  private count = 0;
  private ids = new Set<string>();
  private stopped = false;

  private readonly prev: ReadonlyMap<string, UiNode>;
  private readonly limits: typeof UI_LIMITS;

  constructor(prev: ReadonlyMap<string, UiNode>, limits: typeof UI_LIMITS) {
    this.prev = prev;
    this.limits = limits;
  }

  list(raw: unknown, parentId: string, depth: number, prevList: readonly UiNode[] | undefined): readonly UiNode[] {
    const out: UiNode[] = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) this.node(raw[i], parentId, i, depth, out);
    }
    if (prevList && prevList.length === out.length && out.every((node, i) => node === prevList[i])) return prevList;
    return Object.freeze(out);
  }

  private uniqueId(raw: unknown, parentId: string, index: number): string {
    let id = typeof raw === "string" && raw.length > 0 && raw.length <= MAX_ID_CHARS ? raw : `${parentId}.~${index}`;
    if (this.ids.has(id)) {
      let n = 1;
      while (this.ids.has(`${id}~${n}`)) n++;
      id = `${id}~${n}`;
    }
    this.ids.add(id);
    return id;
  }

  private node(raw: unknown, parentId: string, index: number, depth: number, out: UiNode[]): void {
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
    if (depth >= this.limits.depth) {
      this.count++;
      out.push(errorNode(id, "too-deep"));
      return;
    }
    const rawProps = r.props && typeof r.props === "object" && !Array.isArray(r.props) ? (r.props as Record<string, unknown>) : {};
    const props = coerceProps(r.type, this.cleanProps(rawProps));
    if (props === null) {
      // Not in the catalog: its children render in its place.
      if (Array.isArray(r.children)) {
        for (let i = 0; i < r.children.length; i++) this.node(r.children[i], id, i, depth, out);
      }
      return;
    }
    if (r.type === "Choice" && !props.onChoose) props.onChoose = { $handler: `$choose:${id}` };
    this.count++;
    const prev = this.prev.get(id);
    const prevChildren = prev && prev.kind === "element" ? prev.children : undefined;
    const children = this.list(r.children, id, depth + 1, prevChildren);
    const open = r.open === true;
    if (
      prev &&
      prev.kind === "element" &&
      prev.type === r.type &&
      (prev.open === true) === open &&
      prev.children === children &&
      jsonEqual(prev.props, props)
    ) {
      this.next.set(id, prev);
      out.push(prev);
      return;
    }
    const node: UiNode = { kind: "element", id, type: r.type, props: Object.freeze(props), children };
    if (open) node.open = true;
    Object.freeze(node);
    this.next.set(id, node);
    out.push(node);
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
      const clean = sanitizeJson(v);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
}

function checkString(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0") ? v : undefined;
}

function openTarget(raw: unknown): UiOpenTarget | null {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (/^https?:\/\//i.test(text)) return checkString(text, 4096) ? { kind: "url", url: text } : null;
    const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(text);
    const path = checkString(m?.[1], 1024);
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
      const path = checkString(t.path, 1024);
      if (!path) return null;
      const target: UiOpenTarget = { kind: "file", path };
      if (line(t.line)) target.line = line(t.line);
      if (line(t.endLine)) target.endLine = line(t.endLine);
      return target;
    }
    case "diff": {
      const target: UiOpenTarget = { kind: "diff" };
      for (const key of ["path", "base", "head"] as const) {
        const v = checkString(t[key], 1024);
        if (v) target[key] = v;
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
      return id ? { kind: t.kind, id } : null;
    }
    case "url": {
      const url = checkString(t.url, 4096);
      return url && /^https?:\/\//i.test(url) ? { kind: "url", url } : null;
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
        const label = checkString(a.label, 200);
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
      const text = checkString(a.text, 100_000);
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

  const listeners = new Set<(state: UiBlockState) => void>();
  const compileCache = new Map<string, CompiledPart>();
  const queue: Task[] = [];
  const timerHandles = new Map<number, { ms: number; handle: unknown }>();
  const firedOnce = new Set<number>();

  let state: UiBlockState = Object.freeze({ status: "streaming", revision: 0, nodes: Object.freeze([]), animating: false });
  let index: ReadonlyMap<string, UiNode> = new Map();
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

  function publish(next: Omit<UiBlockState, "revision">): void {
    if (
      next.status === state.status &&
      next.nodes === state.nodes &&
      next.animating === state.animating &&
      next.error?.message === state.error?.message &&
      next.error?.detail === state.error?.detail
    ) {
      return;
    }
    const s: UiBlockState = { ...next, revision: state.revision + 1 };
    if (!s.error) delete s.error;
    state = Object.freeze(s);
    for (const listener of [...listeners]) listener(state);
  }

  function currentNodes(): readonly UiNode[] {
    if (!problem) return goodNodes;
    return Object.freeze([...goodNodes, problem]);
  }

  function publishCurrent(): void {
    const status = failed ? "failed" : complete && programKey === loadedKey ? "ready" : "streaming";
    publish({
      status,
      nodes: currentNodes(),
      animating: !failed && intervals.length > 0,
      ...(failed ? { error: failed } : {}),
    });
  }

  function fail(message: string, detail?: string): void {
    failed = detail ? { message, detail } : { message };
    clearTimers();
    intervals = [];
    queue.length = 0;
    publishCurrent();
  }

  function compilePart(kind: "script" | "markup", source: string): CompiledPart {
    const key = `${kind}\u0000${source}`;
    const cached = compileCache.get(key);
    if (cached) return cached;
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
    if (compileCache.size > 512) compileCache.clear();
    compileCache.set(key, part);
    return part;
  }

  function update(source: string, isComplete: boolean): void {
    if (disposed || failed) return;
    if (byteLength(source) > limits.sourceBytes) {
      complete = true;
      fail("This block is too long to show", `The block is ${byteLength(source)} bytes; the limit is ${limits.sourceBytes}.`);
      return;
    }
    const wasComplete = complete;
    complete = complete || isComplete;
    const split = splitUiSource(source, complete);
    const next: CompiledPart[] = [];
    for (const piece of programParts(split)) {
      const part = compilePart(piece.kind, piece.source);
      if (part.error && part.kind === "script") {
        if (complete) {
          fail("This block could not be read", part.error);
          return;
        }
        // A closed script that does not compile: run what comes before it while the rest streams.
        break;
      }
      next.push(part);
    }
    if (complete && split.problems.length > 0) {
      next.push({ kind: "markup", code: `__ui_push(__ui_err(${JSON.stringify(split.problems.join(" "))}));` });
    }
    const key = next.map((p) => p.code).join("\n\u0000");
    const changed = key !== programKey;
    parts = next;
    programKey = key;
    if (changed) {
      if (pausedStreaming && !complete) return;
      enqueue({ kind: "version" });
    } else if (complete !== wasComplete) {
      enqueue({ kind: "version" });
    }
  }

  function enqueue(task: Task): void {
    if (disposed || failed) return;
    if (task.kind === "version" && queue.some((t) => t.kind === "version")) return;
    if (task.kind === "tick" && queue.some((t) => t.kind === "tick" && t.slot === task.slot)) return;
    queue.push(task);
    void pump();
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0 && !disposed && !failed) {
        const task = queue.shift()!;
        await execute(task);
      }
    } finally {
      running = false;
    }
    if (!disposed) publishCurrent();
  }

  function ensureRealm(): UiRealm {
    if (!realm) {
      realm = sandbox.createRealm({ memoryBytes: limits.memoryBytes, runMs: limits.runMs, stackBytes: STACK_BYTES }, realmPrelude(limits));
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
    switch (task.kind) {
      case "version":
        code += `${UI_REALM.render}(${env}${reload ? `, ${partsJson}` : ""})`;
        break;
      case "dispatch":
      case "tick":
        if (reload) code += `${UI_REALM.render}(${env}, ${partsJson});\n`;
        code +=
          task.kind === "dispatch"
            ? `${UI_REALM.dispatch}(${JSON.stringify(task.handler)}, ${JSON.stringify(JSON.stringify(task.args))}, ${env})`
            : `${UI_REALM.tick}(${task.slot}, ${env})`;
        break;
    }
    const result = await r.run(code);
    if (disposed) return;
    if (!result.ok) {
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
    pausedStreaming = false;
    commit(raw.nodes);
    problem = null;
    if (typeof raw.handlerError === "string") problem = errorNode("$event", "handler", raw.handlerError);
    if (raw.loop === true) problem = errorNode("$loop", "render-loop");
    setIntervals(raw.intervals);
    if (task.kind === "dispatch" && Array.isArray(raw.actions)) {
      for (const a of raw.actions.slice(0, 4)) {
        const action = checkHostAction(a);
        if (action) {
          try {
            host.act(action);
          } catch {
            // The host's own failure is the host's to report.
          }
        }
      }
    }
    publishCurrent();
  }

  function runFailed(task: Task, kind: UiRunErrorKind, detail: string, message = errorKindMessage(kind)): void {
    failures++;
    if (kind === "memory" || kind === "crashed") {
      // The realm may be unusable: start over (block state is lost, the source is not).
      realm?.dispose();
      realm = null;
      loadedKey = null;
    }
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

  function commit(rawNodes: unknown): void {
    const committer = new Committer(index, limits);
    const nodes = committer.list(rawNodes, "", 0, goodNodes);
    index = committer.next;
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
    scheduleTimers();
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
      const handle = timers.setTimeout(() => {
        timerHandles.delete(slot);
        if (once) firedOnce.add(slot);
        enqueue({ kind: "tick", slot });
      }, ms);
      timerHandles.set(slot, { ms, handle });
    }
  }

  return {
    update,
    dispatch(handler: string, args: UiJson[]): void {
      if (disposed || failed || typeof handler !== "string" || handler.length > MAX_ID_CHARS + 80) return;
      const clean = sanitizeJson(Array.isArray(args) ? args : [], { left: 64 * 1024 });
      if (!Array.isArray(clean)) return;
      enqueue({ kind: "dispatch", handler, args: clean });
    },
    setVisible(next: boolean): void {
      if (visible === next) return;
      visible = next;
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
      queue.length = 0;
      listeners.clear();
      realm?.dispose();
      realm = null;
    },
  };
}

