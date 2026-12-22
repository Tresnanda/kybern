// Test doubles for Kybern UI sessions: a node:vm realm (not a security boundary; the QuickJS sandbox's own tests
// in apps/gpuix cover isolation) and the sucrase compiler from GPUIX's install, when present.
import vm from "node:vm";
import { createRequire } from "node:module";

/**
 * A sandbox whose realms are node:vm contexts. `runs` counts evaluations. node:vm can only time a run by the wall clock, so
 * its deadline is far past any honest block's on a busy machine; a test about blocks that never finish passes a short one.
 */
export function vmSandbox({ timeoutMs = 30_000 } = {}) {
  const sandbox = {
    runs: 0,
    realms: 0,
    createRealm(limits, setup) {
      sandbox.realms++;
      let context = vm.createContext({});
      // Warm ICU: the first Intl call in a context takes ~75 ms in node.
      vm.runInContext("new Date(0).toLocaleDateString(\"en-GB\", { month: \"short\" })", context);
      vm.runInContext(setup, context, { timeout: 30_000 });
      return {
        async run(code) {
          sandbox.runs++;
          await Promise.resolve();
          if (!context) return { ok: false, error: { kind: "crashed", message: "disposed" } };
          try {
            // `vm` counts wall-clock time, so a busy machine would fail honest code: only a loop that never ends needs stopping here.
            const value = vm.runInContext(code, context, { timeout: Math.max(timeoutMs, 1000) });
            if (typeof value !== "string") return { ok: false, error: { kind: "thrown", message: "not a string" } };
            return { ok: true, value };
          } catch (e) {
            if (e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return { ok: false, error: { kind: "timeout", message: "interrupted" } };
            return { ok: false, error: { kind: "thrown", message: String(e && e.message) } };
          }
        },
        dispose() {
          context = null;
        },
      };
    },
  };
  return sandbox;
}

let sucrase = null;
try {
  const require = createRequire(new URL("../../../apps/gpuix/package.json", import.meta.url));
  sucrase = require("sucrase");
} catch {
  sucrase = null;
}

/** The compiler GPUIX uses, or null when apps/gpuix has no install. */
export const sucraseCompiler = sucrase && {
  compile(code, { pragma, fragment }) {
    return sucrase.transform(code, {
      transforms: ["jsx"],
      jsxPragma: pragma,
      jsxFragmentPragma: fragment,
      production: true,
      disableESTransforms: true,
    }).code;
  },
};

/** A compiler that accepts code with no JSX in it. */
export const plainCompiler = {
  compile(code) {
    return code;
  },
};

export function fakeHost(env = {}) {
  const host = {
    actions: [],
    env: { dark: false, reducedMotion: false, width: 600, ...env },
    act(action) {
      host.actions.push(action);
    },
    environment() {
      return host.env;
    },
  };
  return host;
}

/** Manual timers. */
export function fakeTimers() {
  let next = 1;
  const pending = new Map();
  return {
    pending,
    now: () => 0,
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    fireAll() {
      const all = [...pending.values()];
      pending.clear();
      for (const t of all) t.fn();
    },
  };
}

/** Resolves once the session has no work left. */
export async function settle(session, rounds = 50) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
  return session.state();
}
