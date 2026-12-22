// Replays a block as it streamed, in the real session, and says what the reader saw on the way.
//
// `framesOf(run, index)` rebuilds the source at each recorded delta (or in even pieces when the harness sent none);
// `replay(source, frames)` feeds them to a session on the recording's own clock and reports when something was first drawn,
// error parts that came and went, parts that disappeared or changed what they are, and whether a control the reader moved
// midway kept its value to the end.

import { splitUiFences } from "../../packages/kybern-client/src/ui/fence.ts";
import { splitUiSource } from "../../packages/kybern-client/src/ui/stream.ts";
import { elements, errorNodes, findNode, openBlock } from "./block.mjs";
import { actionsOf, nameOf } from "./reader.mjs";

/** A made-up stream's piece: about six tokens, what a harness sends at once. */
const PIECE = 24;
const MAX_MOVED = 4;

/** `[{ t, source, complete }]` for the reply's `index`-th block, from the fence opening on. `t` is null in a made-up stream. */
export function framesOf(run, index) {
  const frames = [];
  for (const [t, length] of run.timeline ?? []) {
    const fence = splitUiFences(run.final.slice(0, length)).filter((part) => part.kind === "ui")[index];
    if (!fence) continue;
    const last = frames.at(-1);
    if (last && last.source === fence.source && last.complete === fence.complete) continue;
    frames.push({ t, source: fence.source, complete: fence.complete });
  }
  return frames;
}

export function evenFrames(source) {
  const frames = [];
  for (let at = 0; at < source.length; at += PIECE) frames.push({ t: null, source: source.slice(0, at), complete: false });
  frames.push({ t: null, source, complete: false }, { t: null, source, complete: true });
  return frames;
}

/** Parts that draw something by themselves; an empty `Stack` is there and shows nothing. */
const HOLDERS = new Set(["Stack", "Grid", "Tabs", "Tab", "List", "Item", "Timeline", "Steps", "Table", "Row", "Cell", "Text", "Heading", "Badge", "Kbd", "Code", "Callout", "Drawing", "Group", "Spacer"]);
function draws(nodes) {
  return nodes.some((node) => {
    if (node.kind === "text") return node.text.trim() !== "";
    if (node.kind === "error") return true;
    if (draws(node.children)) return true;
    if (node.type === "Table") return Array.isArray(node.props.rows) || Array.isArray(node.props.columns);
    return !HOLDERS.has(node.type) || Boolean(node.props.title);
  });
}

const flat = (nodes, out = new Map()) => {
  for (const node of nodes) {
    out.set(node.id, node);
    if (node.kind === "element") flat(node.children, out);
  }
  return out;
};
const CONTROL_VALUE = { Slider: "value", NumberField: "value", TextField: "value", Segmented: "value", Select: "value", Switch: "checked", Checkbox: "checked", Chart: "selected" };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Feeds the frames to a fresh block. `each(block, frame)` runs after every one. */
async function feed(source, frames, { each, onState } = {}) {
  const block = await openBlock(source, { streaming: true, onState });
  if (!block) return null;
  const start = frames[0]?.t ?? 0;
  for (const frame of frames) {
    if (frame.t !== null) await block.advance(Math.max(0, frame.t - start - block.now()));
    await block.update(frame.source, frame.complete);
    await each?.(block, frame);
  }
  // A fence the reply never closed is whole once the message has settled.
  if (!frames.at(-1)?.complete) await block.update(source, true);
  return block;
}

/** Where the first element's opening tag is complete, as the session's own splitter reads it. */
function tagCloses(frames) {
  return frames.find((f) => splitUiSource(f.source, f.complete).pieces.some((p) => p.kind === "markup" && p.node.kind === "element")) ?? null;
}

export async function replay(source, frames) {
  if (!frames.length) return null;
  const recorded = frames[0].t !== null;
  let drawn = null;
  let engineMs = null;
  let before = new Map();
  const errors = new Map();
  const seen = new Map();
  const jumps = [];
  const flickers = new Set();
  let remade = 0;
  const onState = (state) => {
    const now = flat(state.nodes);
    for (const e of errorNodes(state.nodes)) errors.set(`${e.id} ${e.message}`, e);
    for (const [id, node] of before) if (!now.has(id) && node.kind === "element") flickers.add(id);
    for (const [id, node] of now) {
      const old = seen.get(id);
      if (old && old.kind === "element" && node.kind === "element" && old.type !== node.type) jumps.push({ id, from: old.type, to: node.type });
      const prev = before.get(id);
      if (prev && prev !== node && !prev.open && same(prev, node)) remade++;
      if (node.kind === "element") seen.set(id, node);
    }
    before = now;
  };
  let started = 0;
  const block = await feed(source, frames, {
    onState,
    each: (b, frame) => {
      if (!drawn && draws(b.nodes())) {
        drawn = frame;
        engineMs = performance.now() - started;
      }
      started = performance.now();
    },
  });
  if (!block) return null;
  const end = flat(block.nodes());
  const endErrors = new Set(errorNodes(block.nodes()).map((e) => `${e.id} ${e.message}`));
  const name = (id) => (seen.get(id) ? nameOf(seen.get(id)) : id);
  const final = elements(block.nodes()).map(({ node }) => node);
  block.dispose();

  // Move each control the moment it can be moved, in a stream of its own: two may share one value.
  const moved = [];
  for (const node of final.filter((n) => CONTROL_VALUE[n.type] && n.props[CONTROL_VALUE[n.type]] !== undefined).slice(0, MAX_MOVED)) {
    const prop = CONTROL_VALUE[node.type];
    let move = null;
    const again = await feed(source, frames, {
      each: async (b, frame) => {
        if (move || frame.complete) return;
        const live = findNode(b.nodes(), node.id);
        const action = live?.kind === "element" && live.type === node.type ? actionsOf(live).filter((a) => a.sets !== undefined && !same(a.sets, live.props[prop])).at(-1) : null;
        if (!action) return;
        await b.dispatch(live.props[action.prop].$handler, action.args);
        move = { to: findNode(b.nodes(), node.id)?.props?.[prop], sent: action.sets };
      },
    });
    const value = findNode(again.nodes(), node.id)?.props?.[prop];
    again.dispose();
    if (move) moved.push({ control: nameOf(node), sent: move.sent, end: value, kept: same(value, move.to) });
  }

  const opened = recorded ? frames[0].t : null;
  const tag = tagCloses(frames);
  return {
    recorded,
    frames: frames.length,
    // On the recording's clock: when the text that made it drawable had arrived.
    openMs: opened,
    openToTagMs: recorded && tag ? tag.t - opened : null,
    openToDrawnMs: recorded && drawn ? drawn.t - opened : null,
    // On this machine's: the engine's work for the update that first drew something.
    firstDrawEngineMs: engineMs === null ? null : Math.round(engineMs * 10) / 10,
    vanishedErrors: [...errors].filter(([key]) => !endErrors.has(key)).map(([, e]) => ({ id: e.id, message: e.message, detail: e.detail })),
    disappeared: [...seen.keys()].filter((id) => !end.has(id)).map(name),
    flickered: [...flickers].filter((id) => end.has(id)).map(name),
    changedType: jumps.map((j) => `${j.id}: ${j.from} became ${j.to}`),
    remade,
    moved,
  };
}
