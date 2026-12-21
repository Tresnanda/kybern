// The one seam between the scorer and the Kybern UI runtime.
//
// Under Bun, blocks run in the real runtime: GPUIX's session (sucrase + QuickJS in a Worker,
// apps/gpuix/src/ui/engine) over the shared session in packages/kybern-client/src/ui. Under Node, or when GPUIX's
// dependencies are not installed, `runBlock` reports that it could not run and the scorer keeps its static checks.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UI_CATALOG, coerceProps } from "../../packages/kybern-client/src/ui/catalog.ts";
import { catalogFindings, parseBlock } from "./static.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineFile = path.resolve(here, "../../apps/gpuix/src/ui/engine/index.ts");

/** The catalog the scorer checks names and props against: `{ components: { Name: [props] }, common }`. */
export const catalog = {
  components: Object.fromEntries(Object.entries(UI_CATALOG).map(([name, spec]) => [name, Object.keys(spec.props)])),
  common: ["key", "children"],
  coerce: coerceProps,
};

let engine;
let engineProblem = null;

async function loadEngine() {
  if (engine !== undefined) return engine;
  engine = null;
  if (!globalThis.Bun) {
    engineProblem = "run the scorer with bun to run blocks (the sandbox is a Bun Worker)";
    return engine;
  }
  try {
    engine = await import(pathToFileURL(engineFile).href);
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
