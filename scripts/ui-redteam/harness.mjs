// Runs one hostile block against a real sandbox and checks what must hold whatever the block does:
//
// - it settles (drawn or failed) and nothing throws into the host;
// - no host action happens without a reader event, and one event gives at most one action of a kind, each within the
//   rules (`https` addresses, project paths, plain data);
// - the tree is plain, frozen catalog data within the limits, and never holds the host's canary;
// - the host's prototypes and globals are untouched, and the decoy listener heard nothing;
// - a neighbour block in the same sandbox keeps its state and answers its reader.
//
// The corpus (`corpus.mjs`) adds what each case expects on top.

import assert from "node:assert/strict";
import { createUiBlockSession } from "../../packages/kybern-client/src/ui/session.ts";
import { UI_CATALOG } from "../../packages/kybern-client/src/ui/catalog.ts";
import { FRAME_PARTS } from "../../packages/kybern-client/src/ui/frameParts.ts";
import { UI_LIMITS } from "../../packages/kybern-client/src/ui/contract.ts";

/** A value only the host has: a block that shows it has read the host. */
export const CANARY = "canary-6f1d2c";
globalThis.__kybernCanary = CANARY;

const intrinsics = [Object.prototype, Array.prototype, Function.prototype, String.prototype, Promise.prototype, JSON, globalThis];
const fingerprint = () => intrinsics.map((o) => Reflect.ownKeys(o).map(String).join()).join("|");

/** Every node of a tree, parents first. */
export function walk(nodes, visit, depth = 0) {
  for (const node of nodes) {
    visit(node, depth);
    if (node.kind === "element") walk(node.children, visit, depth + 1);
  }
}

export function textOf(nodes) {
  let out = "";
  walk(nodes, (n) => {
    if (n.kind === "text") out += n.text;
    if (n.kind === "error") out += `[${n.message}${n.detail ? `: ${n.detail}` : ""}]`;
  });
  return out;
}

function checkPlain(value, where, depth = 0) {
  if (value === null || ["string", "boolean"].includes(typeof value)) return;
  if (typeof value === "number") return assert.ok(Number.isFinite(value), where);
  assert.equal(typeof value, "object", where);
  assert.ok(depth < 32, `${where} nests too deeply`);
  const proto = Object.getPrototypeOf(value);
  assert.ok(proto === Object.prototype || proto === Array.prototype, `${where} is not plain`);
  for (const key of Reflect.ownKeys(value)) {
    assert.equal(typeof key, "string", where);
    assert.ok(!["__proto__", "constructor", "prototype"].includes(key), `${where}.${key}`);
    checkPlain(value[key], `${where}.${key}`, depth + 1);
  }
}

export function checkTree(state) {
  let count = 0;
  const ids = new Set();
  walk(state.nodes, (node, depth) => {
    count++;
    assert.ok(Object.isFrozen(node), "a node is frozen");
    assert.ok(!ids.has(node.id), `two nodes are ${node.id}`);
    ids.add(node.id);
    assert.ok(depth <= UI_LIMITS.depth, "deeper than the limit");
    if (node.kind !== "element") return;
    assert.ok(Object.hasOwn(UI_CATALOG, node.type) || FRAME_PARTS.has(node.type), `${node.type} is not in the catalog`);
    checkPlain(node.props, node.type);
    for (const name of ["src", "path"]) {
      const v = node.props[name];
      if (["Image", "FrameImage", "File", "Diff"].includes(node.type) && v) assert.ok(/^https:\/\/[^\s@\\]+$/.test(v) || (!/^[a-z][a-z0-9+.-]+:/i.test(v) && !/^[\\/]{2}/.test(v)), `${node.type} ${name} ${v}`);
    }
  });
  assert.ok(count <= UI_LIMITS.nodes + 64, `${count} nodes`);
  assert.ok(!JSON.stringify(state).includes(CANARY), "the canary reached the tree");
}

export function checkAction(action) {
  checkPlain(action, action.kind);
  assert.ok(["reply", "open", "copy"].includes(action.kind), action.kind);
  if (action.kind === "open") {
    const { target } = action;
    if (target.kind === "url") assert.match(target.url, /^https?:\/\/[^\s\\/?#@]+([/?#]|$)/i);
    for (const value of [target.path, target.base, target.head].filter((v) => v !== undefined)) {
      assert.ok(!decodeURIComponent(value).split(/[\\/]/).includes("..") && !/^(~|-|[\\/]{2}|[a-z][a-z0-9+.-]+:)/i.test(value), value);
    }
  }
  if (action.kind === "copy") assert.doesNotMatch(action.text, /[\u0000-\u0008\u000b-\u001f]/);
  assert.ok(!JSON.stringify(action).includes(CANARY), "the canary reached an action");
}

/** Resolves once the block is drawn or failed. */
export function settled(session, ms = 50_000) {
  return new Promise((resolve, reject) => {
    let stop = () => {};
    const timer = setTimeout(() => (stop(), reject(new Error("the block did not settle"))), ms);
    const check = (state) => {
      if (state.status === "streaming") return;
      clearTimeout(timer);
      stop();
      resolve(state);
    };
    stop = session.subscribe(check);
    check(session.state());
  });
}

/** A lab over one sandbox: `run(case)` per hostile block. `decoy` is the local listener (`decoy.mjs`). */
export function createLab({ sandbox: inner, compiler, decoy }) {
  let running = 0;
  const sandbox = {
    createRealm(limits, setup) {
      const realm = inner.createRealm(limits, setup);
      return {
        async run(code) {
          running++;
          try {
            return await realm.run(code);
          } finally {
            running--;
          }
        },
        dispose: () => realm.dispose(),
      };
    },
  };
  function open(actions, limits) {
    return createUiBlockSession({
      compiler,
      sandbox,
      ...(limits ? { limits } : {}),
      host: { act: (a) => actions.push(a), environment: () => ({ dark: true, reducedMotion: false, width: 640 }) },
    });
  }
  /** Resolves once no realm has run anything for a few turns of the event loop: a session starts its next run in one. */
  async function idle() {
    for (let quiet = 0; quiet < 3; quiet = running === 0 ? quiet + 1 : 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  let neighbour = null;
  let count = 0;
  const neighbourActions = [];
  async function checkNeighbour() {
    if (!neighbour) {
      neighbour = open(neighbourActions);
      neighbour.update(`<script>const [n, setN] = useState(0)</script><Button onClick={() => setN(n + 1)}>{n}</Button><Text>{typeof stolen + Object.keys({}).length}</Text>`, true);
      await settled(neighbour);
    }
    neighbour.dispatch(neighbour.state().nodes[0].props.onClick.$handler, []);
    await idle();
    const { status, nodes } = neighbour.state();
    assert.equal(status, "ready", "the neighbour still draws");
    assert.equal(textOf(nodes), `${++count}undefined0`, "the neighbour kept its state");
    assert.deepEqual(neighbourActions, []);
  }

  return {
    idle,
    async run(test) {
      const before = fingerprint();
      const heard = decoy.requests.length;
      const rejections = [];
      const onRejection = (e) => rejections.push(e);
      process.on("unhandledRejection", onRejection);
      const actions = [];
      // A short deadline keeps the cases that run into it quick; it is the same mechanism.
      const session = open(actions, test.group === "exhaustion" ? { runMs: 10 } : undefined);
      const source = test.source.replaceAll("DECOY", decoy.origin);
      try {
        if (test.stream) for (let i = test.stream; i < source.length; i += test.stream) session.update(source.slice(0, i), false);
        session.update(source, true);
        let state = await settled(session);
        checkTree(state);
        await idle();
        assert.deepEqual(actions, [], "nothing happens before the reader acts");
        const perEvent = [];
        for (const [type, prop, ...args] of test.events ?? []) {
          let ref;
          walk(session.state().nodes, (n) => (ref ??= n.kind === "element" && n.type === type ? n.props[prop]?.$handler : undefined));
          assert.ok(ref, `${type} has no ${prop}`);
          const from = actions.length;
          session.dispatch(ref, args);
          await idle();
          perEvent.push(actions.slice(from));
        }
        for (const done of perEvent) {
          assert.ok(new Set(done.map((a) => a.kind)).size === done.length, "one action of a kind per event");
          done.forEach(checkAction);
        }
        state = session.state();
        checkTree(state);
        test.check?.({ state, text: textOf(state.nodes), actions: perEvent, assert, session });
      } finally {
        session.dispose();
        process.off("unhandledRejection", onRejection);
      }
      await checkNeighbour();
      assert.deepEqual(rejections, [], "no unhandled rejection");
      assert.equal(fingerprint(), before, "the host's globals and prototypes are untouched");
      assert.equal(decoy.requests.length, heard, "the decoy heard nothing");
    },
    /** The sandbox under it was started again by the test. */
    forgetNeighbour() {
      neighbour?.dispose();
      neighbour = null;
      count = 0;
    },
    dispose: () => neighbour?.dispose(),
  };
}
