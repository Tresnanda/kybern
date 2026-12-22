// One live block the eval can hold: the real session (packages/kybern-client/src/ui/session.ts) with GPUIX's compiler and
// QuickJS build, in this thread and on a clock the caller moves.
//
// The app runs blocks in a Worker on real time. Here a run is synchronous and time only passes in `advance`, so a block does
// the same thing on every machine and 30 seconds of a timer take a few milliseconds. `Date` inside the block reads the same
// clock. The engine's limits still count this thread's own CPU time, as they do in the app.

import { createUiBlockSession } from "../../packages/kybern-client/src/ui/session.ts";
import { loadEngine } from "./adapter.mjs";

/** What the clock says when a block opens: a Wednesday morning, the same one every time. */
const EPOCH = Date.UTC(2026, 0, 14, 9, 0, 0);
/** The most timer callbacks one `advance` runs (a 50 ms timer fires 600 times in 30 s). */
const MAX_FIRED = 800;

let realms = null;
let nextId = 1;

async function engineParts() {
  const engine = await loadEngine();
  if (!engine) return null;
  realms ??= new engine.QuickJsRealms(await engine.loadQuickJs());
  return { compiler: engine.sucraseCompiler, realms };
}

/** Lets every queued run finish: runs are synchronous, so whatever is left is promises. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

function clock() {
  let now = 0;
  let next = 1;
  const waiting = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      waiting.set(next, { at: now + Math.max(0, ms), fn });
      return next++;
    },
    clearTimeout: (id) => void waiting.delete(id),
    async advance(ms) {
      const end = now + ms;
      let fired = 0;
      while (fired < MAX_FIRED) {
        let first = null;
        for (const [id, timer] of waiting) if (timer.at <= end && (!first || timer.at < first.at)) first = { id, ...timer };
        if (!first) break;
        waiting.delete(first.id);
        now = Math.max(now, first.at);
        first.fn();
        fired++;
        await turn();
      }
      now = Math.max(now, end);
      return fired;
    },
  };
}

/**
 * Opens a block, or returns null where the runtime cannot run. `source` is loaded whole unless `streaming`.
 * - `actions`: what the host was asked to do, as it received it; `refused`: what the block asked for and the session dropped.
 * - `raw()`: the realm's own nodes of the last run. A NaN is null there, before the catalog drops it.
 */
export async function openBlock(source, { streaming = false, onState } = {}) {
  const parts = await engineParts();
  if (!parts) return null;
  const time = clock();
  const actions = [];
  const refused = [];
  let raw = [];
  let asked = [];

  const sandbox = {
    createRealm(limits, setup) {
      const id = nextId++;
      let made = false;
      let gone = false;
      return {
        async run(code) {
          if (gone) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
          const real = Date.now;
          Date.now = () => EPOCH + time.now();
          try {
            if (!made) {
              made = true;
              const ready = parts.realms.create(id, limits, setup);
              if (!ready.ok) return ready;
            }
            const result = parts.realms.run(id, code);
            if (result.ok) {
              try {
                const value = JSON.parse(result.value);
                raw = Array.isArray(value?.nodes) ? value.nodes : [];
                asked = Array.isArray(value?.actions) ? value.actions : [];
              } catch {
                // The session reports a result it cannot read.
              }
            }
            return result;
          } finally {
            Date.now = real;
          }
        },
        dispose() {
          gone = true;
          parts.realms.dispose(id);
        },
      };
    },
  };
  const session = createUiBlockSession({
    compiler: parts.compiler,
    sandbox,
    timers: time,
    host: { act: (action) => actions.push(action), environment: () => ({ dark: false, reducedMotion: false, width: 640 }) },
  });
  if (onState) session.subscribe(onState);
  const block = {
    actions,
    refused,
    raw: () => raw,
    state: () => session.state(),
    nodes: () => session.state().nodes,
    now: () => time.now(),
    async update(text, complete) {
      session.update(text, complete);
      await turn();
    },
    async dispatch(handler, args) {
      asked = [];
      const before = actions.length;
      session.dispatch(handler, args);
      await turn();
      const taken = actions.slice(before).map((a) => a.kind);
      for (const a of asked) if (!taken.includes(a?.kind)) refused.push(a);
    },
    advance: (ms) => time.advance(ms),
    dispose: () => session.dispose(),
  };
  if (!streaming) await block.update(source, true);
  return block;
}

/** Every element of a tree with its parent, in reading order. */
export function elements(nodes, parent = null, out = []) {
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    out.push({ node, parent });
    elements(node.children, node, out);
  }
  return out;
}

export function findNode(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const inside = node.kind === "element" ? findNode(node.children, id) : null;
    if (inside) return inside;
  }
  return null;
}

export function errorNodes(nodes, out = []) {
  for (const node of nodes) {
    if (node.kind === "error") out.push({ id: node.id, message: node.message, detail: node.detail });
    if (node.kind === "element") errorNodes(node.children, out);
  }
  return out;
}

export const textOf = (nodes) => nodes.map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? textOf(n.children) : "")).join("");
