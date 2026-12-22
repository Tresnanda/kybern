// What a designer would point at in a block that works: hints for whoever tunes the guide, never failures.
//
// Everything here reads the settled tree and the Markdown around it. Each check is narrow on purpose: it stays quiet unless
// the case is plain, and the twelve example blocks (`UI_FIXTURES`) must raise none (`score.mjs --fixtures`).

import { uiTableModel } from "../../packages/kybern-client/src/ui/catalog.ts";
import { elements, textOf } from "./block.mjs";

const UNITS = "minutes|minute|mins|min|seconds|second|secs|sec|hours|hour|hrs|hr|days|day|weeks|ms|µs|km|mi|kg|lb|kb|mb|gb|kib|mib|percent|pct|celsius|fahrenheit|°c|°f|euros|eur|usd|dollars|bpm|kwh|req/s|rps|fps|h|s|m|g|%|°|€|\\$|£";
/** A unit said in a series' name: "minutes", "Time (min)", "p95_ms", "duration in s". */
const NAMED = new RegExp(`(?:^|[\\s_(,/]|\\bin )(${UNITS})\\)?$`, "i");
/** The same kind of quantity, whatever it is called. */
const KIND = Object.entries({
  minutes: "minutes minute mins min",
  seconds: "seconds second secs sec s",
  hours: "hours hour hrs hr h",
  days: "days day",
  percent: "percent pct %",
  "°C": "celsius °c °",
  "°F": "fahrenheit °f",
  euros: "euros eur €",
  dollars: "usd dollars $",
}).flatMap(([kind, names]) => names.split(" ").map((name) => [name, kind]));
const kindOf = (unit) => KIND.find(([name]) => name === unit.toLowerCase())?.[1] ?? unit.toLowerCase();
/** Words that say what a series counts when it names no unit. */
const TOPIC = [
  ["°C", /\b(high|low|temp|temperature)s?\b/i],
  ["percent", /\b(rain chance|chance|humidity|share|rate)\b/i],
  ["days", /\b(rainy ?days|rain ?days|days)\b/i],
];

const numberOf = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\s*[-−+]?[\d,]*\.?\d+\s*$/.test(v) ? Number(v.replace(/,/g, "").replace("−", "-")) : null);

function seriesOf(chart) {
  const rows = (chart.props.data ?? []).filter((r) => r && typeof r === "object" && !Array.isArray(r));
  const x = chart.props.x;
  const y = chart.props.y;
  const keys = Array.isArray(y) ? y : y ? [y] : Object.keys(rows[0] ?? {}).filter((k) => k !== x && rows.some((r) => numberOf(r[k]) !== null));
  return { rows, keys };
}

/** Every piece of text in the block except the charts' own data. */
function wordsAround(nodes) {
  const out = [];
  for (const { node } of elements(nodes)) {
    if (node.type === "Chart") continue;
    for (const key of ["label", "value", "hint", "title", "summary"]) if (typeof node.props[key] === "string") out.push(node.props[key]);
    if (node.type === "Table") for (const row of uiTableModel(node.props).rows) out.push(...row);
    for (const child of node.children) if (child.kind === "text") out.push(child.text);
  }
  return out;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function chartHints(chart, nodes, prose, add) {
  const { rows, keys } = seriesOf(chart);
  if (!rows.length || !keys.length) return;
  const named = keys.map((k) => NAMED.exec(k)?.[1] ?? null);
  const written = keys.map((k) => rows.map((r) => (typeof r[k] === "string" ? /\d\s*([a-zA-Z%°µ][\w°/]*)\s*$/.exec(r[k])?.[1] : null)).find(Boolean) ?? null);
  const has = chart.props.unit || written.some(Boolean);

  if (!has) {
    const unit = named.find(Boolean);
    if (unit) add("chart-unit", `the chart of "${keys.join('", "')}" has no \`unit\`, and the series' name says ${unit}`);
    else {
      // The same figures stand in the block or the reply with a unit after them: "6.1 min".
      const text = [...wordsAround(nodes), prose].join("\n");
      const said = new Map();
      for (const k of keys)
        for (const r of rows) {
          const v = numberOf(r[k]);
          if (v === null || String(v).replace(/\D/g, "").length < 2) continue;
          const m = new RegExp(`(?<![\\d.])${escape(String(v))}\\s?(${UNITS})(?![\\w])`, "i").exec(text);
          if (m) said.set(m[1].toLowerCase(), (said.get(m[1].toLowerCase()) ?? 0) + 1);
        }
      const [top] = [...said].sort((a, b) => b[1] - a[1]);
      if (top) add("chart-unit", `the chart of "${keys.join('", "')}" has no \`unit\`, and the text beside it reads its values in ${top[0]}`);
    }
  }
  if (keys.length > 1) {
    const kinds = keys.map((k, i) => {
      const unit = written[i] ?? named[i];
      return unit ? kindOf(unit) : (TOPIC.find(([, test]) => test.test(k.replace(/([a-z])([A-Z])/g, "$1 $2")))?.[0] ?? null);
    });
    const known = [...new Set(kinds.filter(Boolean))];
    if (known.length > 1) add("mixed-units", `one axis carries ${known.join(" and ")} ("${keys.join('", "')}")`);
    else {
      const tops = keys.map((k) => Math.max(...rows.map((r) => Math.abs(numberOf(r[k]) ?? 0)))).filter((v) => v > 0);
      if (tops.length > 1 && Math.max(...tops) / Math.min(...tops) >= 50) add("mixed-units", `"${keys.join('", "')}" differ ${Math.round(Math.max(...tops) / Math.min(...tops))} times in size on one axis: the smaller lies flat on it`);
    }
  }
  if (rows.length <= 2 && chart.props.kind !== "pie" && keys.length === 1) add("chart-or-table", `a chart of ${rows.length} value${rows.length > 1 ? "s" : ""}: a Stat or a sentence says it`);
  if (chart.props.kind === "pie" && rows.length > 7) add("chart-or-table", `a pie of ${rows.length} parts: bars can be compared`);
}

const ORDERED = [
  /^#?\d+(\.\d+)*$/,
  /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?( \d{1,4})?$/i,
  /^\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i,
  /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/i,
  /^\d{4}(-\d{2}){0,2}$/,
  /^(week|w|day|build|run|sprint|q)\s?#?\d+/i,
];

function tableHints(nodes, add) {
  const all = elements(nodes).map(({ node }) => node);
  if (all.some((n) => n.type === "Chart" || n.type === "Drawing")) return;
  for (const table of all.filter((n) => n.type === "Table")) {
    const model = uiTableModel(table.props);
    if (model.rows.length < 6) continue;
    const first = model.rows.map((r) => (r[0] ?? "").trim());
    if (!ORDERED.some((test) => first.every((c) => test.test(c)))) continue;
    const column = model.columns.slice(1).findIndex((c) => c.numeric);
    if (column >= 0) add("chart-or-table", `a table of ${model.rows.length} values in order (${first[0]} to ${first.at(-1)}): a line shows how "${model.columns[column + 1].label}" moved`);
  }
}

function buttonHints(nodes, add) {
  const groups = new Map();
  for (const { node, parent } of elements(nodes)) if (node.type === "Button" && node.props.variant === "primary") groups.set(parent?.id ?? "", [...(groups.get(parent?.id ?? "") ?? []), textOf(node.children).trim()]);
  for (const names of groups.values()) if (names.length > 1) add("primary-buttons", `${names.length} primary buttons side by side (${names.join(", ")}): one is the main action`);
}

/** A change in another notation than the value it stands beside: "29:10" and "−134". */
function deltaHints(nodes, add) {
  for (const { node } of elements(nodes)) {
    const { value, delta, label } = node.props;
    if (node.type === "Stat" && typeof delta === "number" && /^\s*\d+:\d{2}/.test(String(value))) add("delta-unit", `"${label}" reads ${value} with a change of ${delta > 0 ? "+" : "−"}${Math.abs(delta)}, in another unit`);
  }
}

/** What the component already says, said again by the agent; and Markdown marks, which a block shows as they are. */
function wordingHints(nodes, add) {
  for (const { node } of elements(nodes)) {
    const { label, value, title } = node.props;
    if (node.type === "Slider" && typeof value === "number" && label && new RegExp(`(?<![\\d.])${escape(String(value))}(?![\\d.])`).test(label)) add("says-twice", `the slider "${label}" has its value in its label, and shows it beside it too`);
    if (node.type === "Steps") {
      const numbered = node.children.filter((c) => c.type === "Step" && /^(step\s*)?\d+[.):\s]/i.test(c.props.title ?? ""));
      if (numbered.length > 1) add("says-twice", `the steps are numbered in their titles ("${numbered[0].props.title}"), under "Step 1 of ${node.children.length}"`);
    }
    const texts = [label, title, node.props.hint, ...(node.type === "Table" ? uiTableModel(node.props).rows.flat() : []), ...(node.type === "Code" ? [] : node.children.filter((c) => c.kind === "text").map((c) => c.text))];
    const marked = texts.find((v) => typeof v === "string" && /`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)/.test(v));
    if (marked) add("markdown-marks", `${node.type} shows Markdown as written ("${marked.slice(0, 60)}")`);
  }
}

const CONTROLS = new Set(["Slider", "Switch", "Checkbox", "Segmented", "Select", "TextField", "NumberField", "Choice", "Button"]);
const countWords = (text) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu) ?? []).length;
const LONG_TEXT = 60;

function textHints(nodes, add) {
  const all = elements(nodes);
  const texts = all.filter(({ node }) => node.type === "Text").map(({ node }) => countWords(textOf(node.children)));
  const long = texts.filter((n) => n > LONG_TEXT);
  const total = texts.reduce((a, b) => a + b, 0);
  if (long.length) add("wall-of-text", `${long.length} Text of more than ${LONG_TEXT} words (the longest ${Math.max(...long)}, ${total} in all)`);
  else if (total > 160 && !all.some(({ node }) => CONTROLS.has(node.type) || ["Chart", "Table", "Drawing", "Diff"].includes(node.type))) add("wall-of-text", `${total} words of Text and nothing to look at or use: that is prose`);
  const parts = all.filter(({ node }) => !["Stack", "Grid", "Card"].includes(node.type));
  const shows = new Set(["Chart", "Table", "Drawing", "Steps", "Timeline", "Diff", "Code", "List", "Image", "File", "Commit", "Pr", "Task", "Note", "Thread", "Terminal", ...CONTROLS]);
  if (parts.length && parts.length <= 2 && !parts.some(({ node }) => shows.has(node.type)) && !elements(nodes).some(({ node }) => shows.has(node.type)))
    add("trivial", `${parts.length === 1 ? `one ${parts[0].node.type}` : "two parts"} and nothing else: a sentence says it`);
}

const plain = (text) => text.toLowerCase().replace(/[*_`~]/g, "").replace(/[−–—]/g, "-");
const factsOf = (text) => new Set(plain(text).match(/[\p{L}][\p{L}\p{N}'’/-]{3,}|[#$€£]?\d[\d.,:]*\d|\d+%?/gu) ?? []);

/** What a table's rows are about: the first cells, as words a sentence would use ("eggs" is "egg" there). */
function tableNames(table) {
  let rows = uiTableModel(table.props).rows.map((r) => r[0] ?? "");
  if (table.children.length) rows = table.children.filter((c) => c.type === "Row").map((r) => textOf(r.children.slice(0, 1)));
  return [...new Set(rows.map((r) => plain(r).trim().split(" ").at(-1).replace(/s$/, "")).filter((r) => /^\p{L}{3,}$/u.test(r)))];
}

/** Lists and tables beside the block that say again what it says. A verdict quotes a figure or two; this is line after line. */
function repeatHints(nodes, prose, add) {
  const inside = [];
  for (const { node } of elements(nodes)) {
    if (node.type === "Table") inside.push(...uiTableModel(node.props).rows.map((r) => r.join(" ")));
    if (node.type === "Chart") inside.push(...seriesOf(node).rows.map((r) => Object.values(r).join(" ")));
    inside.push([node.props.label, node.props.title, node.props.value, node.props.hint, textOf(node.children)].filter((v) => typeof v === "string" || typeof v === "number").join(" "));
  }
  const parts = inside.map(factsOf).filter((f) => f.size > 1);
  const runs = [];
  let run = [];
  for (const line of [...prose.split("\n"), ""]) {
    const item = /^\s*(?:[-*+]|\d+[.)]|\|)\s*(.+)$/.exec(line)?.[1];
    if (item) {
      if (!/^[\s|:-]+$/.test(item)) run.push(item);
    } else if (run.length && line.trim() === "") {
      runs.push(run);
      run = [];
    }
  }
  // The same rows gone through again with other figures (a recipe scaled by the block, then written out for two and for ten).
  const names = elements(nodes).filter(({ node }) => node.type === "Table").map(({ node }) => tableNames(node)).filter((n) => n.length >= 4);
  for (const items of runs) {
    const text = plain(items.join(" "));
    const table = names.find((list) => list.filter((n) => text.includes(n)).length / list.length >= 0.7 && (text.match(/\d+/g)?.length ?? 0) >= list.length);
    if (table) {
      add("repeated", `the Markdown goes through the block's rows again (${table.slice(0, 3).join(", ")}…)`);
      continue;
    }
    if (items.length < 3) continue;
    const again = items.filter((item) => {
      const facts = factsOf(item);
      return facts.size > 1 && parts.some((part) => [...facts].filter((f) => part.has(f)).length / facts.size >= 0.6);
    });
    if (again.length >= 3 && again.length / items.length >= 0.5) add("repeated", `${again.length} of ${items.length} lines of a list or table in the Markdown say what the block says ("${again[0].slice(0, 70)}")`);
  }
  // A whole paragraph written twice.
  const outside = plain(prose).replace(/\s+/g, " ");
  for (const { node } of elements(nodes).filter(({ node }) => node.type === "Text" || node.type === "Callout")) {
    const said = plain(textOf(node.children)).replace(/\s+/g, " ").trim();
    if (countWords(said) >= 10 && outside.includes(said)) add("repeated", `the Markdown has a sentence of the block word for word ("${said.slice(0, 70)}")`);
  }
}

/** Hints for a settled tree. `prose` is the reply without its blocks. */
export function designHints(nodes, prose = "") {
  const hints = [];
  const add = (kind, message) => hints.push({ kind, message });
  for (const { node } of elements(nodes)) if (node.type === "Chart") chartHints(node, nodes, prose, add);
  tableHints(nodes, add);
  buttonHints(nodes, add);
  deltaHints(nodes, add);
  wordingHints(nodes, add);
  textHints(nodes, add);
  repeatHints(nodes, prose, add);
  return hints;
}
