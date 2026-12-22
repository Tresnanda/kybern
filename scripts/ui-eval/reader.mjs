// Uses a block as a reader would, and says what went wrong.
//
// `useBlock(source)` opens the block, finds everything a reader can press, move or pick, and tries it: every button, every
// option, sliders and number fields at both ends and the middle, text fields with a word, three points of a chart, every
// timer for 30 seconds of a clock it moves itself. Each action starts from a fresh block, so none hides another; what an
// action brings up is tried after it, and a button that keeps changing the block is pressed to its end and back.
//
// Findings are `{ kind, fault, control, message }`. `fault` is who has to fix it: the `block` (what the agent wrote), the
// `runtime` (engine and session) or the `renderer` (what a client draws for a tree that is right).

import { UI_CATALOG, uiTableModel } from "../../packages/kybern-client/src/ui/catalog.ts";
import { isHandlerRef } from "../../packages/kybern-client/src/ui/contract.ts";
import { elements, errorNodes, findNode, openBlock, textOf } from "./block.mjs";

/** The most fresh blocks one block is tried in, how far an action may lead, and how often one button is pressed. */
const MAX_TRIES = 90;
const MAX_DEPTH = 3;
const MAX_PRESSES = 14;
const MAX_OPTIONS = 12;
const TIMER_MS = 30_000;
/** Stops of a slider dragged from one end to the other. */
const DRAG_STOPS = 40;

const same = (a, b) => a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-6) || JSON.stringify(a) === JSON.stringify(b);
const handlerOf = (node, prop) => (isHandlerRef(node.props[prop]) ? node.props[prop].$handler : null);
const quote = (v) => (typeof v === "string" ? `"${v.length > 60 ? `${v.slice(0, 57)}…` : v}"` : JSON.stringify(v));

/** The prop that holds a control's own value, by component. */
const VALUE = { Slider: "value", NumberField: "value", TextField: "value", Segmented: "value", Select: "value", Switch: "checked", Checkbox: "checked", Chart: "selected" };

export function nameOf(node) {
  const words = node.type === "Button" ? textOf(node.children).trim() : node.props.label;
  return words ? `${node.type} "${words}"` : node.type;
}

/** A control as it can be recognised in another state of the block: numbers in its words change as it is used. */
const keyOf = (node) => `${node.id} ${nameOf(node)} ${JSON.stringify(node.props.options ?? "")}`.replace(/\d+([.,]\d+)?/g, "#");

/** `count` positions spread over a list, its first and last among them. */
const spread = (n, count) => (n <= count ? Array.from({ length: n }, (_, i) => i) : [...new Set(Array.from({ length: count }, (_, i) => Math.round((i * (n - 1)) / (count - 1))))]);

/** What a reader can do with one control: `{ id, prop, args, says, sets? }`. The values are the ones the desktop control sends. */
export function actionsOf(node) {
  const p = node.props;
  const make = (prop, args, says, sets) => (handlerOf(node, prop) ? [{ id: node.id, type: node.type, name: nameOf(node), prop, args, says, ...(sets === undefined ? {} : { sets }) }] : []);
  switch (node.type) {
    case "Button":
      return p.disabled ? [] : make("onClick", [], "pressed");
    case "Slider": {
      const max = Math.max(p.min, p.max);
      const step = Math.max((max - p.min) / 1000, p.step || 1);
      const stops = Math.max(1, Math.round((max - p.min) / step));
      return [...new Set([0, Math.round(stops / 2), stops])].flatMap((i) => {
        const v = Number((p.min + i * step).toFixed(6));
        return make("onChange", [v], `at ${v}`, v);
      });
    }
    case "NumberField": {
      const low = p.min ?? 0;
      const high = p.max ?? Math.max(100, (p.value ?? 0) * 10);
      return [...new Set([low, Math.round((low + high) / 2), high])].filter((v) => v !== p.value).flatMap((v) => make("onChange", [v], `at ${v}`, v));
    }
    case "TextField":
      return ["Lisbon", "42"].flatMap((v) => make("onChange", [v], `with ${quote(v)}`, v)).concat(make("onSubmit", [p.value ?? ""], "submitted"));
    case "Switch":
    case "Checkbox":
      return make("onChange", [!p.checked], p.checked ? "turned off" : "turned on", !p.checked);
    case "Segmented":
    case "Select": {
      const list = p.options ?? [];
      return spread(list.length, MAX_OPTIONS).filter((i) => !same(list[i].value, p.value)).flatMap((i) => make("onChange", [list[i].value], `on ${quote(list[i].label)}`, list[i].value));
    }
    case "Choice": {
      const list = p.options ?? [];
      return spread(list.length, MAX_OPTIONS).flatMap((i) => make("onChoose", [list[i].value], `on ${quote(list[i].label)}`));
    }
    case "Chart": {
      const n = (p.data ?? []).length;
      return n ? [...new Set([0, Math.floor(n / 2), n - 1])].filter((i) => i !== p.selected).flatMap((i) => make("onSelect", [i], `on point ${i + 1}`, i)) : [];
    }
    default:
      return [];
  }
}

// ─── What the reader sees ─────────────────────────────────────────────────

/** The tree without its handlers, and without one control's own value (`except`): what "nothing changed" compares. */
function look(nodes, except) {
  // The note a failed handler leaves goes with the next press: that is not something the button did.
  return JSON.stringify(nodes.filter((n) => n.id !== "$event"), function (key, value) {
    if (isHandlerRef(value)) return undefined;
    if (except && value && value.id === except && value.kind === "element" && VALUE[value.type]) {
      const props = { ...value.props };
      delete props[VALUE[value.type]];
      // Its words repeat the value ("Servings: 5"); they are the control's own look too.
      delete props.label;
      delete props.format;
      return { type: value.type, props, children: value.children };
    }
    return value;
  });
}

const BAD_WORD = /\bNaN\b|\bInfinity\b|\bundefined\b|\bnull\b|\[object \w+\]|\bInvalid Date\b|\d+\.\d{5,}/g;
/** Props whose text is an address, a language or geometry, not words. */
const NOT_WORDS = new Set(["path", "src", "id", "sha", "base", "head", "lang", "x", "y", "name", "points"]);

/** Every piece of text a reader reads, with where it stands. */
function* shownText(nodes, parent = null) {
  for (const node of nodes) {
    if (node.kind === "text") {
      if (parent?.type !== "Code") yield { node: parent ?? node, text: node.text };
      continue;
    }
    if (node.kind !== "element") continue;
    const p = node.props;
    for (const [key, value] of Object.entries(p)) {
      if (typeof value === "string" && !NOT_WORDS.has(key)) yield { node, text: value, prop: key };
    }
    if (node.type === "NumberField" && typeof p.value === "number") yield { node, text: String(p.value), prop: "value" };
    for (const option of p.options ?? []) yield { node, text: `${option.label}${option.hint ? ` ${option.hint}` : ""}`, prop: "options" };
    if (node.type === "Table") {
      const model = uiTableModel(p);
      const given = Array.isArray(p.rows) ? p.rows : [];
      for (const column of model.columns) yield { node, text: column.label, prop: "columns" };
      // A number in a cell is formatted by the renderer; text is shown as it is.
      for (const [r, row] of model.rows.entries())
        for (const [c, text] of row.entries()) {
          const raw = Array.isArray(given[r]) ? given[r][c] : given[r] && typeof given[r] === "object" ? given[r][model.columns[c]?.key] : given[r];
          if (typeof raw !== "number") yield { node, text, prop: "rows" };
        }
    }
    if (node.type === "Chart") for (const row of p.data ?? []) if (row && typeof row[p.x] === "string") yield { node, text: row[p.x], prop: "data" };
    yield* shownText(node.children, node);
  }
}

/** Whether the agent wrote the word itself ("gives you undefined"), rather than a value that came out wrong. */
function written(source, text, at, word) {
  const before = /(\S+)\s+$/.exec(text.slice(0, at))?.[1];
  const after = /^\s+(\S+)/.exec(text.slice(at + word.length))?.[1];
  if (/^\d/.test(word)) return source.includes(word);
  if (before && source.includes(`${before} ${word}`)) return true;
  if (after && source.includes(`${word} ${after}`)) return true;
  return !before && !after && new RegExp(`["'\`>]${word.replace(/[[\]]/g, "\\$&")}["'\`<]`).test(source);
}

function badWords(text, source) {
  return [...text.matchAll(BAD_WORD)].filter((m) => !written(source, text, m.index, m[0])).map((m) => m[0]);
}

const MAY_BE_NULL = new Set(["selected", "delta", "line", "endLine", "columns"]);
/** Number props the block computed to nothing: the catalog drops them and draws its default, so only the realm's own tree shows it. */
function emptyNumbers(raw, out = []) {
  for (const node of raw) {
    if (node?.kind !== "element") continue;
    const spec = UI_CATALOG[node.type]?.props ?? {};
    for (const [key, value] of Object.entries(node.props ?? {})) {
      if (value === null && !MAY_BE_NULL.has(key) && (spec[key]?.t === "number" || spec[key]?.t === "value")) out.push(`${node.type}.${key}`);
    }
    emptyNumbers(node.children ?? [], out);
  }
  return out;
}
/** Values missing inside data (a cell, a chart's point). An agent may leave one out on purpose; one that goes empty is a sum gone wrong. */
function emptyData(raw, out = { count: 0 }) {
  for (const node of raw) {
    if (node?.kind !== "element") continue;
    for (const key of ["rows", "data"]) {
      if (Array.isArray(node.props?.[key])) for (const row of node.props[key]) for (const v of Object.values(row ?? {})) if (v === null) out.count++;
    }
    emptyData(node.children ?? [], out);
  }
  return out.count;
}

// ─── What a control sends ─────────────────────────────────────────────────

const wordsOf = (text) => String(text).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.,'’-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu) ?? [];
const SMALL = new Set("a an the and or but to of for in on at by with from as is are be it its this that i i'd i'll my me we us our you your please let's lets want use go one so then can will would like do".split(" "));

/** The words the agent gets that the reader did not see on the control or in the reply's label. */
export function unseenWords(sent, seen) {
  const one = (w) => w.replace(/(?<=\p{L}{3})s$/u, "");
  const known = new Set(wordsOf(seen).map(one));
  return [...new Set(wordsOf(sent).filter((w) => !SMALL.has(w) && !known.has(one(w))))];
}

function sendOf(action, control, option) {
  if (action.kind === "open") return { control, kind: "open", target: action.target };
  if (action.kind === "copy") return { control, kind: "copy", text: action.text };
  const label = action.label ?? action.text;
  const seen = [label, option ? `${option.label} ${option.hint ?? ""}` : control].join(" ");
  const value = typeof action.value === "string" ? action.value : "";
  return { control, kind: "reply", label, text: action.text, ...(action.value !== undefined ? { value: action.value } : {}), unseen: unseenWords(`${action.text} ${/\s/.test(value) ? value : ""}`, seen) };
}

// ─── Using it ─────────────────────────────────────────────────────────────

/** Uses the block and reports. Null where blocks cannot run. */
export async function useBlock(source) {
  const first = await openBlock(source);
  if (!first) return null;
  const findings = [];
  const seen = new Set();
  const add = (kind, fault, control, message) => {
    // "at 5" and "at 9" of one control are one finding.
    const key = `${kind} ${control} ${message.replace(/\d+([.,]\d+)?/g, "#")}`;
    if (!seen.has(key)) findings.push({ kind, fault, control, message });
    seen.add(key);
  };
  const sends = [];
  const keepSend = (send) => {
    if (!sends.some((s) => same(s, send))) sends.push(send);
  };
  let tries = 0;
  let ticks = 0;

  const start = first.nodes();
  const startEmpty = emptyData(first.raw());

  /** What is wrong in the state a block is in: `core` names it, whatever the figures are. */
  function problems(block) {
    const out = [];
    const state = block.state();
    const put = (core, kind, fault, message, control) => out.push({ core: `${kind} ${core}`, kind, fault, message, control });
    if (state.status === "failed") put("", "failed", "block", `the block stops: ${state.error?.message}${state.error?.detail ? ` (${state.error.detail})` : ""}`);
    for (const e of errorNodes(state.nodes)) {
      put(`${e.id} ${e.message}`, e.id === "$event" ? "throws" : "error-node", e.id === "$run" ? "runtime" : "block", `${e.message}${e.detail ? ` (${e.detail})` : ""}`);
    }
    for (const { node, text } of shownText(state.nodes)) for (const word of badWords(text, source)) put(`${node.id} ${/^\d/.test(word) ? "long" : word}`, "bad-text", "block", `${nameOf(node)} shows ${word} (${quote(text)})`);
    for (const what of emptyNumbers(block.raw())) put(what, "empty-value", "block", `${what} is not a number (NaN or null)`);
    if (emptyData(block.raw()) > startEmpty) put("data", "empty-value", "block", "a value in a table or chart becomes empty (NaN or null)");
    for (const { node } of elements(state.nodes)) {
      const p = node.props;
      if (node.type === "Segmented" && handlerOf(node, "onChange") && p.value !== undefined && p.options?.length && !p.options.some((o) => same(o.value, p.value)))
        put(node.id, "wrong-option", "renderer", `its value is ${quote(p.value)}, which is no option, so ${quote(p.options[0].label)} is drawn as chosen`, nameOf(node));
      if (node.type === "Slider" && p.value !== undefined && (p.value < p.min || p.value > p.max)) put(node.id, "out-of-range", "block", `its value ${p.value} is outside ${p.min} to ${p.max}`, nameOf(node));
    }
    return out;
  }
  const coresOf = (block) => new Set(problems(block).map((p) => p.core));
  /** Reports what is wrong now and was not `before`: an action answers for what it did, not for what it found. */
  function inspect(block, control, when, before) {
    for (const p of problems(block)) if (!before.has(p.core)) add(p.kind, p.fault, p.control ?? control, `${when}: ${p.message}`);
  }

  async function perform(block, action) {
    const node = findNode(block.nodes(), action.id);
    const handler = node?.kind === "element" ? handlerOf(node, action.prop) : null;
    if (!handler) return false;
    await block.dispatch(handler, action.args);
    return true;
  }

  /** Controls with an action that had an effect; the ones that only ever moved themselves; the ones tried. */
  const works = new Set();
  const tried = new Map();

  /** One action in a block that is ready for it. Returns whether the reader would notice anything. */
  async function act(block, action, prefix = "") {
    const before = block.nodes();
    const node = findNode(before, action.id);
    const wasAnimating = block.state().animating;
    const others = look(before, action.id);
    const all = look(before);
    const wrong = coresOf(block);
    const sent = block.actions.length;
    const dropped = block.refused.length;
    if (!(await perform(block, action))) return { noticed: false, gone: true };
    const when = `${prefix}${action.says}`;
    inspect(block, action.name, when, wrong);
    const option = action.type === "Choice" ? node.props.options.find((o) => same(o.value, action.args[0])) : null;
    for (const done of block.actions.slice(sent)) {
      const send = sendOf(done, action.name, option);
      keepSend({ ...send, when: action.says });
      for (const word of badWords(`${send.label ?? ""} ${send.text ?? ""}`, source)) add("bad-text", "block", action.name, `${when}: it sends ${word} (${quote(send.text)})`);
    }
    for (const ask of block.refused.slice(dropped)) add("refused", "block", action.name, `${when}: kybern.${ask?.kind} was dropped: ${quote(ask?.target ?? ask?.text ?? null)} is not something it can ${ask?.kind === "open" ? "open" : "send"}`);

    const now = findNode(block.nodes(), action.id);
    const prop = VALUE[action.type];
    if (action.sets !== undefined && now?.kind === "element" && node.props[prop] !== undefined && now.props[prop] !== undefined && !same(now.props[prop], action.sets)) {
      const stays = same(now.props[prop], node.props[prop]);
      // A text field may take only some text ("42" where "Lisbon" is refused): both are judged at the end.
      if (action.type === "TextField") (tried.get(action.id).refusedText ??= []).push(action.sets);
      else add(stays ? "does-not-follow" : "fights", "block", action.name, stays ? `${when}: it stays at ${quote(now.props[prop])}` : `${when}: the block moves it to ${quote(now.props[prop])}`);
    }
    const animates = block.state().animating !== wasAnimating;
    const acted = block.actions.length > sent || block.refused.length > dropped;
    const changed = look(block.nodes()) !== all;
    const drives = acted || animates || look(block.nodes(), action.id) !== others;
    return { noticed: changed || acted || animates, drives, animates, acted, changed };
  }

  /** Lets 30 seconds pass, in steps, so a value that is wrong only for a moment is seen. */
  async function wait(block, control, when) {
    const before = look(block.nodes());
    const wrong = coresOf(block);
    let changed = false;
    for (let i = 0; i < 6 && block.state().animating; i++) {
      ticks += await block.advance(TIMER_MS / 6);
      inspect(block, control, `${when}, ${((i + 1) * TIMER_MS) / 6000} s later`, wrong);
      changed ||= look(block.nodes()) !== before;
    }
    return changed;
  }

  // Error parts at first are the scorer's to report (`runBlock`); the rest is news.
  const wrongAtFirst = coresOf(first);
  inspect(first, "the block", "at first", new Set([...wrongAtFirst].filter((core) => /^(error-node|failed)/.test(core))));
  const startsAnimating = first.state().animating;
  const startControls = elements(start).filter(({ node }) => node.type in VALUE || node.type === "Button" || node.type === "Choice").map(({ node }) => node);
  for (const node of startControls) {
    if (node.type === "Button" && !handlerOf(node, "onClick") && !node.props.disabled) add("dead", "block", nameOf(node), "it has no onClick, so pressing it does nothing");
    if (["Slider", "Segmented", "Select"].includes(node.type) && !handlerOf(node, "onChange")) add("dead", "block", nameOf(node), "it has no onChange, so moving it changes nothing");
  }
  for (const { node, parent } of elements(start)) {
    if (node.type === "Tab" && !node.children.length) add("empty-part", "block", `Tab "${node.props.title}"`, "it opens on nothing");
    if ((node.type === "Tab" && parent?.type !== "Tabs") || (node.type === "Step" && parent?.type !== "Steps")) add("empty-part", "block", nameOf(node), `a ${node.type} outside ${node.type}s has nothing to move through`);
  }
  if (startsAnimating) await wait(first, "the timer", "left alone");
  first.dispose();

  const queue = startControls.flatMap((node) => actionsOf(node).map((action) => [action]));
  const known = new Set(startControls.map(keyOf));

  // Every range control at one end together: a sum that divides by all of them at zero only fails then.
  const ends = startControls.filter((n) => ["Slider", "NumberField"].includes(n.type)).map((n) => actionsOf(n)).filter((a) => a.length > 1);
  if (ends.length > 1) queue.push(ends.map((a) => a[0]), ends.map((a) => a.at(-1)));

  while (queue.length && tries < MAX_TRIES) {
    const path = queue.shift();
    const action = path.at(-1);
    const block = await openBlock(source);
    tries++;
    const prefix = path.length > 1 ? `${path.slice(0, -1).map((a) => `${a.name} ${a.says}`).join(", ")}, then ` : "";
    let ready = true;
    for (const step of path.slice(0, -1)) ready = (await perform(block, step)) && ready;
    if (!ready) {
      block.dispose();
      continue;
    }
    if (!tried.has(action.id)) tried.set(action.id, { action, path });
    const result = await act(block, action, prefix);
    if (result.drives) works.add(action.id);
    else if (result.changed) tried.get(action.id).itself = true;
    if (result.gone) {
      block.dispose();
      continue;
    }
    if (block.state().animating && (result.animates || !startsAnimating) && (await wait(block, action.name, `${prefix}${action.says}`))) works.add(action.id);

    // A button that keeps changing the block is a way through it ("Next"): to its end, then the others back.
    if (action.type === "Button" && result.changed && !result.acted) {
      let presses = 1;
      while (presses < MAX_PRESSES) {
        const more = await act(block, { ...action, says: `pressed ${presses + 1} times` }, prefix);
        if (!more.changed || more.gone || more.acted) break;
        presses++;
      }
      if (presses > 1) {
        for (const { node } of elements(block.nodes()).filter(({ node }) => node.type === "Button" && node.id !== action.id).slice(0, 4)) {
          const [back] = actionsOf(node);
          for (let i = 1; back && i <= presses + 1; i++) {
            const more = await act(block, { ...back, says: `pressed ${i} times` }, `${action.name} pressed ${presses} times, then `);
            if (more.drives) works.add(back.id);
            if (!more.changed || more.gone || more.acted) break;
          }
        }
      }
    }
    // What this action brought up is tried after it.
    if (path.length < MAX_DEPTH) {
      for (const { node } of elements(block.nodes())) {
        if (!(node.type in VALUE || node.type === "Button" || node.type === "Choice") || known.has(keyOf(node))) continue;
        known.add(keyOf(node));
        for (const next of actionsOf(node)) queue.push([...path, next]);
      }
    }
    block.dispose();
  }

  // A drag passes every value between: a sum that fails at one of them flashes by, and the reader sees it.
  for (const node of startControls.filter((n) => n.type === "Slider" && handlerOf(n, "onChange"))) {
    const low = actionsOf(node)[0].sets;
    const top = actionsOf(node).at(-1).sets;
    const block = await openBlock(source);
    const step = node.props.step || 1;
    const stops = Math.round((top - low) / step);
    for (const i of spread(stops + 1, DRAG_STOPS)) {
      const v = Number((low + i * step).toFixed(6));
      if (!(await perform(block, { id: node.id, prop: "onChange", args: [v] }))) break;
      inspect(block, nameOf(node), `at ${v}`, wrongAtFirst);
      const now = findNode(block.nodes(), node.id)?.props?.value;
      if (now !== undefined && !same(now, v) && !findings.some((f) => f.control === nameOf(node) && f.kind === "does-not-follow")) add("fights", "block", nameOf(node), `at ${v}: the block moves it to ${quote(now)}`);
    }
    block.dispose();
  }

  // "Reset" does nothing until there is something to reset: a button that did nothing gets a second chance after the others.
  const hasButton = startControls.some((n) => n.type === "Button");
  for (const [id, { action, itself, refusedText }] of tried) {
    if (refusedText && refusedText.length === actionsOfText(action)) add("does-not-follow", "block", action.name, "it takes neither words nor a number");
    if (works.has(id) || findings.some((f) => f.control === action.name)) continue;
    if (action.type === "Button") {
      let noticed = false;
      for (const other of [...tried.values()].filter((t) => t.action.id !== id && t.path.length === 1).slice(0, 8)) {
        const block = await openBlock(source);
        await perform(block, other.action);
        if (block.state().animating) await block.advance(3000);
        noticed = (await act(block, action, `${other.action.name} ${other.action.says}, then `)).noticed;
        if (block.state().animating && !noticed) noticed = await wait(block, action.name, "pressed");
        block.dispose();
        if (noticed) break;
      }
      if (!noticed) add("dead", "block", action.name, "pressing it does nothing anyone can see");
    } else if (!itself) add("dead", "block", action.name, "using it changes nothing");
    // What a checklist ticks, a field holds or a button will send is the control's own; a slider alone is there to show something.
    else if (["Slider", "Segmented", "Select"].includes(action.type) && !hasButton) add("dead", "block", action.name, "it moves, and nothing else in the block does");
  }

  // Every option of a choice should tell the agent something else.
  const byControl = Map.groupBy(sends.filter((s) => s.kind === "reply" && s.control.startsWith("Choice")), (s) => s.control);
  for (const [control, list] of byControl) {
    const groups = Map.groupBy(list, (s) => JSON.stringify([s.text, s.label, s.value]));
    for (const group of groups.values()) if (group.length > 1) add("same-reply", "block", control, `${group.map((s) => s.when.replace(/^on /, "")).join(", ")} all send ${quote(group[0].text)}`);
  }
  return { controls: tried.size, tries, ticks, capped: queue.length > 0, findings, sends };
}

const actionsOfText = (action) => (action.type === "TextField" && action.prop === "onChange" ? 2 : Number.NaN);
