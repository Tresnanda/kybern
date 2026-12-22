// The one seam between the scorer and the Kybern UI runtime.
//
// Under Bun, blocks run in the real runtime: GPUIX's session (sucrase + QuickJS in a Worker,
// apps/gpuix/src/ui/engine) over the shared session in packages/kybern-client/src/ui. Under Node, or when GPUIX's
// dependencies are not installed, `runBlock` reports that it could not run and the scorer keeps its static checks.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UI_CATALOG, coerceProps } from "../../packages/kybern-client/src/ui/catalog.ts";
import { blockAnswer } from "../../packages/kybern-client/src/ui/question.ts";
import { catalogFindings, parseBlock } from "./static.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.resolve(here, "../../apps/gpuix/src/ui/engine");

/** The catalog the scorer checks names and props against: `{ components: { Name: [props] }, common }`. */
export const catalog = {
  components: Object.fromEntries(Object.entries(UI_CATALOG).map(([name, spec]) => [name, Object.keys(spec.props)])),
  common: ["key", "children"],
  coerce: coerceProps,
};

let engine;
let engineProblem = null;

/** GPUIX's engine modules, or null where they cannot run (`runtimeProblem` says why). */
export async function loadEngine() {
  if (engine !== undefined) return engine;
  engine = null;
  if (!globalThis.Bun) {
    engineProblem = "run the scorer with bun to run blocks (the sandbox is a Bun Worker)";
    return engine;
  }
  try {
    const load = (file) => import(pathToFileURL(path.join(engineDir, file)).href);
    engine = { ...(await load("index.ts")), ...(await load("quickjs.ts")), ...(await load("jsx.ts")) };
  } catch (error) {
    engineProblem = `the GPUIX engine did not load (pnpm install in apps/gpuix?): ${error.message}`;
  }
  return engine;
}

/** Why blocks are not run, or null when they are. */
export async function runtimeProblem() {
  await loadEngine();
  return engineProblem;
}

function errorNodes(nodes, out = []) {
  for (const node of nodes) {
    if (node.kind === "error") out.push({ id: node.id, message: node.message, detail: node.detail });
    if (node.kind === "element") errorNodes(node.children, out);
  }
  return out;
}

function countNodes(nodes) {
  let elements = 0;
  let all = 0;
  const walk = (list) => {
    for (const node of list) {
      all++;
      if (node.kind === "element") {
        elements++;
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return { all, elements };
}

const runs = new Map();

/**
 * Runs a complete block in the real runtime and waits for it to settle:
 * `{ ran, status, error?, errorNodes, nodes, elements, ms }`, or `{ ran: false, reason }`.
 */
export function runBlock(source, timeoutMs = 5000) {
  if (!runs.has(source)) runs.set(source, runOnce(source, timeoutMs));
  return runs.get(source);
}

async function runOnce(source, timeoutMs) {
  const eng = await loadEngine();
  if (!eng) return { ran: false, reason: engineProblem };
  const actions = [];
  const host = { act: (action) => actions.push(action), environment: () => ({ dark: false, reducedMotion: false, width: 640 }) };
  const session = eng.createGpuixUiSession(host);
  const started = performance.now();
  const state = await new Promise((resolve) => {
    let off = () => {};
    const done = () => {
      clearTimeout(timer);
      off();
      resolve(session.state());
    };
    const timer = setTimeout(done, timeoutMs);
    off = session.subscribe((s) => s.status !== "streaming" && done());
    session.update(source, true);
    if (session.state().status !== "streaming") done();
  });
  const ms = Math.round(performance.now() - started);
  session.dispose();
  const counts = countNodes(state.nodes);
  return {
    ran: true,
    status: state.status === "streaming" ? "timed out" : state.status,
    error: state.error,
    errorNodes: errorNodes(state.nodes),
    nodes: counts.all,
    elements: counts.elements,
    animating: state.animating,
    ms,
  };
}

const walk = (nodes) => nodes.flatMap((node) => (node.kind === "element" ? [node, ...walk(node.children)] : []));

/**
 * Answers a waiting block (`kybern_ask_user` with `ui`) as a reader would: its first `Choice`'s first option, else each
 * button in turn until one replies. The card's `response`, or null when nothing in the block answers.
 */
export async function answerBlock(source, timeoutMs = 5000) {
  const eng = await loadEngine();
  if (!eng) return null;
  let reply = null;
  const session = eng.createGpuixUiSession({ act: (action) => { if (action.kind === "reply") reply ??= action; }, environment: () => ({ dark: false, reducedMotion: false, width: 640 }) });
  const until = async (done) => {
    for (const end = Date.now() + timeoutMs; !done() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    session.update(source, true);
    await until(() => session.state().status !== "streaming");
    const choice = (own) => walk(session.state().nodes).find((n) => n.type === "Choice" && Array.isArray(n.props.options) && n.props.options.length && Boolean(n.props.onChoose?.$handler) !== own);
    const first = (node) => (typeof node.props.options[0] === "object" ? node.props.options[0] : { label: String(node.props.options[0]) });
    const own = choice(true);
    if (own) {
      const { label, value = label } = first(own);
      return blockAnswer({ text: label, label, value }, own.id).response;
    }
    const picks = choice(false);
    if (picks) {
      const { label, value = label } = first(picks);
      session.dispatch(picks.props.onChoose.$handler, [value]);
      await new Promise((r) => setTimeout(r, 300));
    }
    for (const id of walk(session.state().nodes).filter((n) => n.type === "Button" && n.props.onClick?.$handler).map((n) => n.id)) {
      if (reply) break;
      const button = walk(session.state().nodes).find((n) => n.id === id);
      if (!button || button.props.disabled === true) continue;
      session.dispatch(button.props.onClick.$handler, []);
      await new Promise((r) => setTimeout(r, 300));
    }
    return reply && blockAnswer(reply).response;
  } finally {
    session.dispose();
  }
}

/** Whether the block compiles and runs: the runtime's verdict when it ran, else the static parse. */
export async function compileBlock(source) {
  const parsed = parseBlock(source);
  const run = await runBlock(source);
  if (run.ran) {
    const ok = run.status === "ready";
    return { ok, engine: "runtime", errors: ok ? [] : [{ kind: run.status, message: run.error?.message ?? run.status, detail: run.error?.detail }], parsed };
  }
  return { ok: parsed.errors.length === 0, engine: "static", errors: parsed.errors, parsed };
}

/** Static catalog findings for a block (unknown components and props, HTML tags, pixel styling). */
export function findings(source, parsed = parseBlock(source)) {
  return catalogFindings(parsed, catalog);
}

/** Stops the runtime's Worker so the process can exit. */
export async function closeRuntime() {
  if (engine) engine.gpuixUiSandbox?.().dispose?.();
}
