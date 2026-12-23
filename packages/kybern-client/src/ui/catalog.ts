// Kybern UI: the component catalog. Names, prop types and defaults for every component an agent may write, the
// coercion every runtime applies before a renderer sees a node, and the one-line signatures the agent guide quotes.
//
// Coercion is forgiving on purpose: a value of the wrong type falls back to the default, an unknown prop is dropped
// and an unknown element is replaced by its children (the session does that), so a small slip never costs a block.

import { isHandlerRef, type UiJson, type UiProp } from "./contract.ts";

type PropSpec = PropType & {
  /** Accepted, but left out of the guide's signatures to save tokens. */
  rare?: boolean;
};
type PropType =
  | { t: "string"; d?: string }
  | { t: "number"; d?: number; min?: number; max?: number }
  | { t: "boolean"; d?: boolean }
  | { t: "enum"; v: readonly string[]; d?: string }
  | { t: "handler" }
  | { t: "array" }
  | { t: "json" }
  | { t: "options" }
  | { t: "keys" }
  | { t: "value" }
  /** A change: a number, or one written with its unit (`"+33%"`). */
  | { t: "delta" };

export type UiCatalogGroup = "layout" | "text" | "data" | "drawing" | "input" | "project";

export interface UiComponentSpec {
  name: string;
  group: UiCatalogGroup;
  props: Readonly<Record<string, PropSpec>>;
  /** What its children are, for the guide: none (`/>`), text, or any. */
  children: "none" | "text" | "any";
  /** Works, but is not in the guide's signatures: an agent learns it from instructions of its own. */
  unlisted?: boolean;
}

export const UI_TONES = ["neutral", "accent", "info", "success", "warning", "danger"] as const;
export const UI_GAPS = ["none", "xs", "sm", "md", "lg", "xl"] as const;
export const UI_SIZES = ["sm", "md", "lg"] as const;
/** Colours a Drawing may use: the tones plus the text colours. */
export const UI_INKS = ["ink", "muted", ...UI_TONES] as const;
export const UI_ICONS = [
  "check",
  "x",
  "plus",
  "minus",
  "arrow-up",
  "arrow-down",
  "arrow-left",
  "arrow-right",
  "info",
  "warning",
  "error",
  "clock",
  "calendar",
  "file",
  "folder",
  "branch",
  "commit",
  "pull-request",
  "terminal",
  "search",
  "star",
  "heart",
  "sun",
  "moon",
  "cloud",
  "rain",
  "snow",
  "wind",
  "pin",
  "user",
  "link",
  "lock",
  "bolt",
  "chart",
  "settings",
  "play",
  "pause",
  "map-pin",
  "home",
  "users",
  "car",
  "plane",
  "train",
  "bed",
  "food",
  "coffee",
  "book",
  "music",
  "camera",
  "globe",
  "mail",
  "phone",
  "key",
  "shield",
  "database",
  "server",
  "cpu",
  "bug",
  "rocket",
  "package",
  "gift",
  "trophy",
  "flag",
  "tag",
  "money",
  "cart",
  "code",
  "idea",
  "target",
  "leaf",
  "fire",
  "flask",
  "school",
  "work",
  "tool",
  "wallet",
  "fitness",
  "layers",
  "gauge",
  "paint",
] as const;

const s = (d?: string): PropSpec => ({ t: "string", d });
const n = (d?: number, min?: number, max?: number): PropSpec => ({ t: "number", d, min, max });
const b = (d = false): PropSpec => ({ t: "boolean", d });
const e = (v: readonly string[], d?: string): PropSpec => ({ t: "enum", v, d });
const fn: PropSpec = { t: "handler" };
const arr: PropSpec = { t: "array" };
const json: PropSpec = { t: "json" };
const opts: PropSpec = { t: "options" };
const keys: PropSpec = { t: "keys" };
const val: PropSpec = { t: "value" };

const rare = (p: PropSpec): PropSpec => ({ ...p, rare: true });
const tone = (d = "neutral") => e(UI_TONES, d);
const ink = (d = "ink") => e(UI_INKS, d);
const fill = () => e(["none", ...UI_INKS], "none");

function spec(group: UiCatalogGroup, children: UiComponentSpec["children"], list: Record<string, Record<string, PropSpec>>): UiComponentSpec[] {
  return Object.entries(list).map(([name, props]) => ({ name, group, props, children }));
}

const SPECS: UiComponentSpec[] = [
  ...spec("layout", "any", {
    Stack: {
      direction: e(["column", "row"], "column"),
      gap: e(UI_GAPS, "md"),
      align: rare(e(["stretch", "start", "center", "end", "baseline"])),
      justify: rare(e(["start", "center", "end", "between"], "start")),
      wrap: rare(b()),
    },
    Grid: { columns: n(undefined, 1, 12), min: rare(e(["xs", "sm", "md", "lg"], "sm")), gap: rare(e(UI_GAPS, "md")) },
    Card: { title: s(), subtitle: s(), icon: e(UI_ICONS), tone: tone(), selected: b(), onClick: fn },
    Tabs: {},
    Tab: { title: s("") },
    Details: { summary: s(""), open: b() },
  }),
  ...spec("layout", "none", { Divider: {}, Spacer: {} }),
  ...spec("text", "text", {
    Text: {
      size: e(UI_SIZES, "md"),
      weight: rare(e(["regular", "medium", "semibold", "bold"], "regular")),
      tone: tone(),
      mono: b(),
      muted: b(),
    },
    Heading: { level: n(2, 1, 3) },
    Badge: { tone: tone(), icon: e(UI_ICONS) },
    Kbd: {},
    Code: { lang: s() },
    Callout: { tone: e(["info", "success", "warning", "danger"], "info"), title: s() },
  }),
  ...spec("text", "none", { Icon: { name: e(UI_ICONS, "info"), tone: tone(), size: rare(e(UI_SIZES, "md")) } }),
  ...spec("data", "none", {
    Stat: { label: s(""), value: val, delta: { t: "delta" }, better: e(["up", "down"], "up"), hint: s() },
    Progress: { value: n(0), max: n(100), label: s(), tone: rare(tone("accent")) },
    Meter: { value: n(0), min: rare(n(0)), max: n(100), low: rare(n()), high: rare(n()), label: s(), tone: rare(tone("accent")) },
    Chart: {
      kind: e(["line", "bar", "area", "scatter", "pie"], "line"),
      data: arr,
      x: s(),
      y: keys,
      unit: s(),
      height: rare(n(180, 60, 480)),
      selected: n(),
      onSelect: fn,
      stacked: rare(b()),
    },
    // `height` alone: the tallest it is drawn. With `width`: the picture's size in pixels, which keeps its room while it loads.
    Image: { src: s(""), alt: s(""), caption: s(), label: rare(s()), width: rare(n(undefined, 1, 40_000)), height: rare(n(undefined, 1, 40_000)) },
    QrCode: { value: s(""), label: s() },
  }),
  ...spec("data", "any", { Gallery: { compare: b(), device: e(["none", "phone", "window"], "none") } }),
  ...spec("data", "any", {
    Table: { columns: arr, rows: arr },
    Row: { header: rare(b()) },
    Cell: { align: rare(e(["start", "center", "end"])) },
    List: { ordered: b() },
    Item: { title: s(), detail: s(), icon: e(UI_ICONS) },
    Timeline: {},
    Event: { title: s(""), time: s(), tone: rare(tone()) },
    Steps: { current: rare(n(0, 0)) },
    Step: { title: s("") },
  }),
  ...spec("drawing", "any", {
    Drawing: { width: n(100, 1, 4000), height: n(100, 1, 4000) },
    Group: { transform: s() },
    Label: { x: n(0), y: n(0), tone: ink(), size: rare(e(UI_SIZES, "sm")), anchor: rare(e(["start", "middle", "end"], "start")) },
  }),
  ...spec("drawing", "none", {
    Line: { x1: n(0), y1: n(0), x2: n(0), y2: n(0), tone: ink(), width: rare(n(1, 0, 100)), dash: rare(b()) },
    Rect: { x: n(0), y: n(0), width: n(0), height: n(0), rx: rare(n(0)), tone: ink(), fill: fill() },
    Circle: { cx: n(0), cy: n(0), r: n(0), tone: ink(), fill: fill() },
    Path: { d: s(""), tone: ink(), fill: fill(), width: rare(n(1, 0, 100)) },
    Polyline: { points: json, tone: ink(), fill: fill(), width: rare(n(1, 0, 100)) },
  }),
  ...spec("input", "text", {
    Button: { variant: e(["secondary", "primary", "ghost"], "secondary"), onClick: fn, disabled: rare(b()), icon: rare(e(UI_ICONS)) },
  }),
  ...spec("input", "none", {
    Slider: { min: n(0), max: n(100), step: n(1), value: n(), onChange: fn, label: s(), format: rare(s()) },
    Switch: { label: s(), checked: b(), onChange: fn },
    Checkbox: { label: s(), checked: b(), onChange: fn },
    Segmented: { options: opts, value: val, onChange: fn },
    Select: { options: opts, value: val, onChange: fn, label: s(), placeholder: rare(s()) },
    TextField: { value: s(), onChange: fn, onSubmit: rare(fn), label: s(), placeholder: rare(s()), multiline: rare(b()) },
    NumberField: { value: n(), onChange: fn, label: s(), min: rare(n()), max: rare(n()), step: rare(n(1)) },
    Choice: { options: opts, onChoose: fn, label: s() },
  }),
  // Inside it an element's `style` counts and HTML names work: `frameParts.ts` reads those, not this list.
  ...spec("drawing", "any", {
    Frame: { width: n(undefined, 40, 2400), height: n(undefined, 40, 4000), device: e(["phone", "window", "none"], "none"), caption: s(), note: s(), selected: b(), status: e(["auto", "light", "dark", "none"], "auto"), style: json },
  }).map((c) => ({ ...c, unlisted: true })),
  ...spec("project", "none", {
    File: { path: s(""), line: n(undefined, 1), endLine: n(undefined, 1) },
    Diff: { path: s(), base: s(), head: s() },
    Commit: { sha: s("") },
    Pr: { number: n(undefined, 1) },
    Task: { id: s("") },
    Note: { id: s("") },
    Thread: { id: s("") },
    Terminal: { id: s(""), lines: rare(n(20, 1, 200)) },
  }),
];

export const UI_CATALOG: Readonly<Record<string, UiComponentSpec>> = Object.freeze(
  Object.fromEntries(SPECS.map((c) => [c.name, c])),
);

export function isCatalogComponent(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(UI_CATALOG, type);
}

/** An option as renderers receive it. */
export interface UiOption {
  label: string;
  value: UiJson;
  hint?: string;
}

function coerceString(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  return undefined;
}

function coerceNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const num = Number(v.trim().replace(/,/g, ""));
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function coerceOptions(v: unknown): UiOption[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: UiOption[] = [];
  for (const item of v.slice(0, 50)) {
    if (typeof item === "string" || typeof item === "number") {
      out.push({ label: String(item), value: item });
    } else if (item && typeof item === "object" && !Array.isArray(item) && !isHandlerRef(item)) {
      const o = item as Record<string, unknown>;
      const label = coerceString(o.label ?? o.title ?? o.name ?? o.value);
      if (label === undefined) continue;
      const value = (o.value ?? label) as UiJson;
      const hint = coerceString(o.hint ?? o.description);
      out.push(hint === undefined ? { label, value } : { label, value, hint });
    }
  }
  return out;
}

function coerceProp(p: PropSpec, v: unknown): UiProp | undefined {
  switch (p.t) {
    case "string":
      return coerceString(v);
    case "number": {
      let num = coerceNumber(v);
      if (num === undefined) return undefined;
      if (p.min !== undefined && num < p.min) num = p.min;
      if (p.max !== undefined && num > p.max) num = p.max;
      return num;
    }
    case "boolean":
      if (typeof v === "boolean") return v;
      if (v === "true") return true;
      if (v === "false") return false;
      return undefined;
    case "enum": {
      if (typeof v !== "string") return undefined;
      if (p.v.includes(v)) return v;
      const lower = v.toLowerCase();
      return p.v.find((x) => x === lower);
    }
    case "handler":
      return isHandlerRef(v) ? { $handler: v.$handler } : undefined;
    case "array":
      return Array.isArray(v) ? (v as UiJson[]) : undefined;
    case "json":
      return v !== undefined && !isHandlerRef(v) ? (v as UiJson) : undefined;
    case "options":
      return coerceOptions(v) as UiJson | undefined;
    case "keys":
      if (typeof v === "string") return v;
      if (Array.isArray(v) && v.every((k) => typeof k === "string")) return v as string[];
      return undefined;
    case "delta":
      return coerceNumber(v) ?? (typeof v === "string" && v.trim() ? v.trim() : undefined);
    case "value":
      if (typeof v === "string") return v;
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "boolean") return String(v);
      return undefined;
  }
}

function defaultOf(p: PropSpec): UiProp | undefined {
  return "d" in p ? p.d : undefined;
}

/**
 * The props a renderer sees: every declared prop of the right type, defaults filled in, unknown ones dropped.
 * Returns null for a type the catalog does not know (the session then shows its children in its place).
 */
export function coerceProps(type: string, raw: Readonly<Record<string, unknown>> | null | undefined): Record<string, UiProp> | null {
  const component = isCatalogComponent(type) ? UI_CATALOG[type] : undefined;
  if (!component) return null;
  const out: Record<string, UiProp> = {};
  for (const [name, p] of Object.entries(component.props)) {
    const has = raw != null && Object.prototype.hasOwnProperty.call(raw, name);
    const value = has ? coerceProp(p, raw[name]) : undefined;
    const final = value === undefined ? defaultOf(p) : value;
    if (final !== undefined) out[name] = final;
  }
  // `tone="accent" fill="ink"` means "filled": a black shape with a coloured edge is never what was meant.
  if (out.fill === "ink" && typeof out.tone === "string") out.fill = out.tone;
  return out;
}

/** A Table's content in one shape, from `columns`/`rows` props or `Row`/`Cell` children. */
export interface UiTableModel {
  columns: { key: string; label: string; numeric: boolean }[];
  /** Cell text, one array per row, in column order. */
  rows: string[][];
}

/**
 * One amount with its unit: `400 g`, `28M`, `2.1M`, `12 ms`, `−2.2`, `$1,284.50`, `5.84 min/km`, `09:30`, `≈2 s`. Columns of these
 * align on the right. A version (`1.2.3`), a date or a range is not an amount.
 */
const QUANTITY =
  /^[~≈<>≤≥]?\s?[-+−]?\s?[$€£¥]?(\d{1,3}(,\d{3})+|\d+)(\.\d+|:\d{2}){0,1}\s?([%×°‰]|[a-zA-Z°µμ][a-zA-Z°µμ²³]{0,6}(\/[a-zA-Zµμ²³]{1,5})?)?$/;
/** How a table writes "nothing here"; it says nothing about the column. */
const NO_VALUE = /^([-–—]|n\/?a|none)$/i;

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const UNIT_NAMES: Record<string, string> = { ms: "milliseconds", s: "seconds", min: "minutes", h: "hours", d: "days", km: "kilometres", kg: "kilograms", "%": "percent" };

/** Whether a series' name only repeats its unit: `minutes` beside `29.2 min`, `seconds` beside `360 s`. */
export function uiNameIsUnit(name: string, unit = ""): boolean {
  const plain = (text: string) => text.trim().toLowerCase().replace(/(.)s$/, "$1");
  const u = unit.trim().toLowerCase();
  return u !== "" && (plain(name) === plain(u) || plain(name) === plain(UNIT_NAMES[u] ?? u));
}

/** A chart's value with its `unit`, the same on every client: `29.2 min`, `70%`, `14°C`, `$41.20`. A symbol (% or °) or a magnitude (K, M) attaches, a
 *  currency sign goes in front, a word takes a space. No unit gives the bare number, never a guess from the series key. A string is
 *  a figure already formatted (an axis's `2M`). */
export function uiWithUnit(value: number | string, unit = ""): string {
  const u = unit.trim();
  const money = /^\p{Sc}$/u.test(u);
  // An amount of money has cents or none: $41.20, $41.
  const digits = { minimumFractionDigits: money && !Number.isInteger(value) ? 2 : 0, maximumFractionDigits: 2 };
  const text = (typeof value === "number" ? value.toLocaleString("en-US", digits) : value).replace(/^-/, "−");
  if (!u) return text;
  if (money) return text.replace(/^−?/, (sign) => sign + u);
  // So does the short form of a thousand, a million or a billion: 7.3M.
  return /^([%°×]|(K|M|B|bn)$)/.test(u) ? text + u : `${text} ${u}`;
}

/**
 * What stands beside the label of a `Progress` or a `Meter`. A scale of 0 to 100 is a percentage ("34%"); any other names its end
 * ("2 of 4"), and one that does not start at 0 is the value alone. Undefined when the label already says it ("3 of 6 done").
 */
export function uiLevelText(value: number, max: number, { min = 0, label = "" }: { min?: number; label?: string } = {}): string | undefined {
  const shown = value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const said = label.replace(/,(?=\d{3})/g, "").match(/\d+(\.\d+)?/g) ?? [];
  if (said.some((n) => Number(n) === value) && /\d\s*(%|\/|of\b)/.test(label)) return undefined;
  if (min !== 0) return shown;
  return max === 100 ? `${shown}%` : `${shown} of ${max.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** The table model for `columns`/`rows` props (Row/Cell children are read by the renderer as nodes). */
export function uiTableModel(props: Readonly<Record<string, UiProp>>): UiTableModel {
  const rawRows = Array.isArray(props.rows) ? (props.rows as UiJson[]) : [];
  const rawColumns = Array.isArray(props.columns) ? (props.columns as UiJson[]) : [];
  let columns: { key: string; label: string }[] = rawColumns.flatMap((c, i) => {
    if (typeof c === "string" || typeof c === "number") return [{ key: String(c), label: String(c) }];
    if (c && typeof c === "object" && !Array.isArray(c)) {
      const key = cellText(c.key ?? c.label ?? i);
      return [{ key, label: cellText(c.label ?? c.key ?? key) }];
    }
    return [];
  });
  const first = rawRows.find((r) => r && typeof r === "object");
  if (columns.length === 0 && first && !Array.isArray(first)) {
    columns = Object.keys(first).map((key) => ({ key, label: key }));
  }
  const rows = rawRows.map((r) => {
    if (Array.isArray(r)) return r.map(cellText);
    if (r && typeof r === "object") return columns.map((c) => cellText((r as Record<string, UiJson>)[c.key]));
    return [cellText(r)];
  });
  const width = Math.max(columns.length, ...rows.map((r) => r.length), 0);
  while (columns.length < width) columns.push({ key: String(columns.length), label: "" });
  const numeric = columns.map((_, ci) => {
    const cells = rows.map((r) => (r[ci] ?? "").trim()).filter((x) => x !== "" && !NO_VALUE.test(x));
    // "a pinch" among 200 g, 2 and 1 tbsp does not make the column words.
    const words = cells.filter((x) => !QUANTITY.test(x));
    return cells.length > 0 && words.length * 4 <= cells.length && words.every((x) => x.length <= 12);
  });
  return { columns: columns.map((c, i) => ({ ...c, numeric: numeric[i]! })), rows };
}

function signatureOf(c: UiComponentSpec): string {
  const parts: string[] = [c.name];
  for (const [name, p] of Object.entries(c.props)) {
    if (p.rare) continue;
    switch (p.t) {
      case "boolean":
        parts.push(`${name}?`);
        break;
      case "enum": {
        const alias =
          p.v === UI_TONES ? "tone" : p.v === UI_GAPS ? "gap" : p.v === UI_INKS ? "ink" : p.v === UI_ICONS ? "icon" : name === "fill" ? "ink|none" : "";
        parts.push(alias ? `${name}=${alias}` : `${name}=${(p.d ? [p.d, ...p.v.filter((x) => x !== p.d)] : p.v).join("|")}`);
        break;
      }
      case "handler":
        parts.push(`${name}:fn`);
        break;
      case "array":
      case "json":
      case "options":
        parts.push(`${name}:[]`);
        break;
      case "number":
        parts.push(`${name}:n`);
        break;
      default:
        parts.push(name);
    }
  }
  return parts.join(" ");
}

/** The icons the guide names (the rest of `UI_ICONS` works too); the full list costs ~60 tokens in every session. */
const GUIDE_ICONS = ["check", "x", "info", "warning", "clock", "calendar", "file", "branch", "user", "play", "database", "server", "bug", "shield", "rocket", "idea", "target", "money", "home", "food", "map-pin"] as const;

/**
 * The catalog as compact text for the agent guide: a legend, then one line per component. `p` is a string, `p:n` a
 * number, `p?` a boolean, `p=a|b` a choice whose first value is the default, `p:fn` a handler, `p:[]` a list.
 */
export function catalogSignatures(): string {
  const lines = [
    `Props: p text, p:n number, p? flag, p=a|b first is default, p:fn handler, p:[] list (options: strings or {label,value}).`,
    `tone=${UI_TONES.join("|")} gap=${UI_GAPS.join("|")} ink=ink|muted|tone icon=${GUIDE_ICONS.join("|")}|…`,
  ];
  for (const c of SPECS) if (!c.unlisted) lines.push(signatureOf(c));
  return lines.join("\n");
}
