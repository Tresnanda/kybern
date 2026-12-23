// What an agent writes inside a `Frame`, as the five parts a renderer draws: FrameBox, FrameText, FrameIcon, FrameImage and
// FrameSvg. HTML and React Native names mean what they mean there; the catalog's small controls are drawn from boxes, so a mockup
// never mixes Kybern's own look into someone else's app. The session calls this for every element under a `Frame`; the names it
// gives exist nowhere else, so nothing outside a canvas can be styled.
import { isHandlerRef } from "./contract.ts";
import { colorText, readColor } from "./frameColor.ts";
import { FRAME } from "./frame.ts";
import { frameIcon } from "./frameIcons.ts";

interface RawElement { id?: unknown; type: string; props: Record<string, unknown>; children: readonly unknown[] }
/** The names a node under a `Frame` may have besides the catalog's. */
export const FRAME_PARTS: ReadonlySet<string> = new Set(["FrameBox", "FrameText", "FrameIcon", "FrameImage", "FrameSvg"]);
export interface FramePart { type: string; props: Record<string, unknown>; children: readonly unknown[] }

type Style = Record<string, string | number>;
const words = (list: string) => new Set(list.split(" "));
const BOXES = words("Box View div section main header footer nav article aside ul ol li form label figure fieldset dl dt dd table tbody thead tr td th Frame ScrollView SafeAreaView Pressable TouchableOpacity");
/** Parts of a sentence: beside bare words they flow with them. */
const INLINE = words("span b strong em i a small code u s mark sup sub time");
const TEXT: Record<string, Style> = {
  Text: {}, p: {}, pre: { fontFamily: "monospace" }, blockquote: {}, figcaption: { fontSize: 13 }, legend: {},
  h1: { fontSize: 32, fontWeight: 700 }, h2: { fontSize: 24, fontWeight: 700 }, h3: { fontSize: 19, fontWeight: 600 }, h4: { fontSize: 16, fontWeight: 600 }, h5: { fontSize: 14, fontWeight: 600 }, h6: { fontSize: 13, fontWeight: 600 },
  b: { fontWeight: 700 }, strong: { fontWeight: 700 }, em: { fontStyle: "italic" }, i: { fontStyle: "italic" }, small: { fontSize: 13 }, code: { fontFamily: "monospace" }, u: { textDecoration: "underline" }, s: { textDecoration: "line-through" },
};
const GAPS: Record<string, number> = { none: 0, xs: 4, sm: 8, md: 12, lg: 16, xl: 24 };
const WEIGHTS: Record<string, number> = { medium: 500, semibold: 600, bold: 700 };
const GREY = "rgba(127, 127, 127, 0.18)";

/** A style as written: only plain values, few of them. `frameStyle` reads it. */
function plainStyle(value: unknown): Style {
  const out: Style = {};
  let left = FRAME.keys as number;
  // React Native's `style={[a, b]}`.
  for (const part of Array.isArray(value) ? value.slice(0, 8) : [value]) {
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    for (const [key, v] of Object.entries(part)) {
      if (left <= 0) break;
      if ((typeof v === "number" || (typeof v === "string" && v.length <= 2000)) && key.length < 40) { left--; out[key] = v; }
    }
  }
  return out;
}
const filled = (style: Style) => Object.keys(style).length > 0;
const text = (value: unknown, most = 200) => (typeof value === "string" || typeof value === "number" ? String(value).slice(0, most) : undefined);

/** The part, or null for a catalog component that keeps its own renderer (a chart, a slider). */
export function frameElement(raw: RawElement): FramePart | null {
  const { type, props, children } = raw;
  const own = plainStyle(props.style);
  const make = (kind: string, style: Style, more: Record<string, unknown> = {}, kids: readonly unknown[] = children): FramePart => {
    const out: Record<string, unknown> = { ...more };
    if (filled(style)) out.style = style;
    const click = [props.onClick, props.onPress, props.onTap].find(isHandlerRef);
    if (click && !out.onClick) out.onClick = click;
    const hover = plainStyle(props.hover ?? props.hoverStyle ?? props.whileHover), press = plainStyle(props.press ?? props.pressStyle ?? props.activeStyle ?? props.whileTap);
    if (filled(hover)) out.hover = hover;
    if (filled(press)) out.press = press;
    const label = text(props["aria-label"] ?? props.alt ?? props.title ?? props.accessibilityLabel);
    if (label) out.label = label;
    return { type: kind, props: out, children: kids };
  };
  /** An element of this module's making. */
  const child = (key: string, kind: string, style: Style, kids: readonly unknown[] = [], more: Record<string, unknown> = {}) => ({ kind: "element", id: `${String(raw.id)}.${key}`, type: kind, props: { ...more, style }, children: kids });
  const say = (key: string, value: string) => ({ kind: "text", id: `${String(raw.id)}.${key}`, text: value });

  if (BOXES.has(type)) return make("FrameBox", type === "tr" ? { flexDirection: "row", ...own } : own);
  if (INLINE.has(type) || Object.prototype.hasOwnProperty.call(TEXT, type)) {
    const said: Style = {};
    if (type === "Text") {
      // The catalog's own words still mean something here.
      if (typeof props.size === "string" && props.size !== "md") said.fontSize = props.size === "sm" ? 13 : 18;
      if (typeof props.weight === "string" && WEIGHTS[props.weight]) said.fontWeight = WEIGHTS[props.weight]!;
      if (props.mono === true) said.fontFamily = "monospace";
      if (props.muted === true) said.opacity = 0.6;
    }
    return make("FrameText", { ...TEXT[type], ...said, ...own }, INLINE.has(type) ? { inline: true } : {});
  }
  switch (type) {
    case "br": return make("FrameText", {}, { inline: true }, [say("n", "\n")]);
    case "hr": case "Divider": return make("FrameBox", { height: 1, background: GREY, flexShrink: 0, alignSelf: "stretch", ...own }, {}, []);
    case "Spacer": return make("FrameBox", { flexGrow: 1, ...own }, {}, []);
    case "Heading": return make("FrameText", { ...TEXT[props.level === 1 ? "h1" : props.level === 3 ? "h3" : "h2"], ...own });
    case "Badge": return make("FrameBox", { alignSelf: "flex-start", padding: "3px 9px", borderRadius: 99, background: GREY, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", flexShrink: 0, ...own });
    case "button": case "Button": {
      const quiet = props.variant === "ghost" || own.background !== undefined || own.backgroundColor !== undefined || type === "button";
      return make("FrameBox", { display: "flex", alignItems: "center", justifyContent: "center", ...(type === "Button" && !filled(own) ? { padding: "10px 16px", borderRadius: 10, fontSize: 15 } : {}), fontWeight: 600, ...(quiet ? {} : props.variant === "primary" ? { background: "#0a84ff", color: "#fff" } : { background: GREY }), ...own });
    }
    case "Stack": case "Grid": {
      const row = props.direction === "row", gap = typeof props.gap === "string" ? GAPS[props.gap] ?? 12 : typeof props.gap === "number" ? props.gap : 12;
      return make("FrameBox", {
        ...(type === "Grid" ? { display: "grid", gridTemplateColumns: Number(props.columns) || "repeat(auto-fill, minmax(140px, 1fr))" } : { display: "flex", flexDirection: row ? "row" : "column", ...(row ? { alignItems: "center" } : {}) }), gap,
        ...(typeof props.align === "string" ? { alignItems: props.align } : {}), ...(typeof props.justify === "string" ? { justifyContent: props.justify } : {}), ...(props.wrap === true ? { flexWrap: "wrap" } : {}), ...own,
      });
    }
    case "Icon": {
      const name = text(props.name, 40);
      const size = typeof props.size === "number" ? props.size : own.width ?? own.fontSize ?? (props.size === "sm" ? 16 : props.size === "lg" ? 24 : 20);
      const style: Style = { flexShrink: 0, ...own, width: size, height: own.height ?? size, ...(typeof props.color === "string" ? { color: props.color } : {}) };
      const shape = name && frameIcon(name);
      if (shape) return make("FrameSvg", style, { view: "0 0 24 24", layers: [{ body: `<path d="${shape}" fill="none" stroke="#000" stroke-width="${/^M5 12h/.test(shape) ? 3 : 1.75}" stroke-linecap="round" stroke-linejoin="round"/>` }] }, []);
      return name ? make("FrameIcon", style, { name }, []) : make("FrameBox", own, {}, []);
    }
    case "img": case "Image": case "Img": case "Picture": case "Photo": {
      const src = typeof props.src === "string" ? props.src : undefined;
      const size: Style = {};
      for (const key of ["width", "height"] as const) if (typeof props[key] === "number") size[key] = props[key] as number;
      return make("FrameImage", { ...size, ...own }, src ? { src } : {}, []);
    }
    case "svg": case "Svg": {
      const { layers, view } = frameSvg(raw);
      const at = (key: "width" | "height", other: "width" | "height") => own[key] ?? num(props[key]) ?? num(props.size) ?? own[other] ?? num(props[other]) ?? 24;
      return make("FrameSvg", { flexShrink: 0, ...own, width: at("width", "height"), height: at("height", "width") }, { layers, view, ...(typeof props.color === "string" ? { tint: props.color } : {}) }, []);
    }
    case "Switch": {
      const on = props.checked === true || props.value === true, change = [props.onChange, props.onValueChange, props.onClick].find(isHandlerRef);
      const knob = Math.max(4, (num(own.height) ?? 31) - 2 * (num(own.padding) ?? 2));
      const track = make("FrameBox", { width: 51, height: 31, borderRadius: 99, padding: 2, flexShrink: 0, display: "flex", flexDirection: "row", justifyContent: on ? "flex-end" : "flex-start", alignItems: "center", ...own,
        background: (on ? own.background ?? own.accentColor ?? own.backgroundColor : undefined) ?? (on ? "#34c759" : "rgba(127, 127, 127, 0.32)") },
      { ...(change ? { onClick: change, send: !on } : {}), role: "switch", on }, [child("k", "Box", { width: knob, height: knob, borderRadius: 99, background: "#fff", boxShadow: "0 2px 6px rgba(0,0,0,.18)" })]);
      return typeof props.label === "string" && props.label ? make("FrameBox", { display: "flex", flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }, { ...(change ? { onClick: change, send: !on } : {}) }, [child("l", "Text", {}, [say("lt", props.label)]), { ...track, kind: "element", id: `${String(raw.id)}.t`, type: "Box", props: { ...track.props, onClick: undefined } }]) : track;
    }
    case "Progress": case "progress": {
      const share = Math.min(1, Math.max(0, (Number(props.value) || 0) / (Number(props.max) || (type === "progress" ? 1 : 100))));
      const { color = "#0a84ff", accentColor, ...rest } = own;
      return make("FrameBox", { height: 6, borderRadius: 99, background: GREY, overflow: "hidden", alignSelf: "stretch", ...rest }, {}, [child("v", "Box", { width: `${share * 100}%`, height: "100%", borderRadius: 99, background: accentColor ?? color })]);
    }
    // A field in a mockup is a picture of one.
    case "input": case "textarea": case "TextInput": case "TextField": {
      const value = text(props.value ?? props.defaultValue), hint = text(props.placeholder) ?? "";
      return make("FrameBox", { display: "flex", alignItems: "center", ...(filled(own) ? {} : { padding: "10px 12px", borderRadius: 8, border: "1px solid rgba(127,127,127,.35)" }), ...own }, {}, [child("v", "Text", value ? {} : { opacity: 0.45 }, [say("vt", value || hint)])]);
    }
    default: return null;
  }
}

// ---- Inline svg --------------------------------------------------------------------------------------------------------

/** One colour of a picture: shapes in `#000` on nothing, tinted with `color` (absent: the text's). Both renderers paint a mask. */
export interface FrameInkLayer { color?: string; body: string }
const MAX_LAYERS = 16, MAX_BODY = 24_000;
const PAINT = ["fill", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin", "strokeDasharray", "fillRule", "opacity", "fillOpacity", "strokeOpacity"] as const;
type Paint = Partial<Record<(typeof PAINT)[number], string>>;
const SHAPES: Record<string, readonly string[]> = { path: [], circle: ["cx", "cy", "r"], ellipse: ["cx", "cy", "rx", "ry"], rect: ["x", "y", "width", "height", "rx", "ry"], line: ["x1", "y1", "x2", "y2"], polyline: [], polygon: [] };
const NUMBERS = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+\-eE]*$/;
const MOVES = /^((translate|rotate|scale|matrix|skewX|skewY)\(\s*-?[\d.e-]+(?:[\s,]+-?[\d.e-]+){0,5}\s*\)[\s,]*)*$/;
const num = (value: unknown): number | undefined => { const v = typeof value === "number" ? value : typeof value === "string" ? parseFloat(value) : NaN; return Number.isFinite(v) ? Math.min(1e5, Math.max(-1e5, v)) : undefined; };
const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** The shapes under an `svg`, one layer for each run of a colour, in the order they are painted. Nothing but checked numbers gets in. */
export function frameSvg(root: { props: Record<string, unknown>; children: readonly unknown[] }): { view: string; layers: FrameInkLayer[] } {
  const layers: FrameInkLayer[] = [];
  const gradients = new Map<string, string>();
  let size = 0, seen = 0;
  const attrsOf = (props: unknown) => {
    const out: Record<string, unknown> = {};
    if (props && typeof props === "object") for (const [key, value] of Object.entries(props)) if (key === "style" && value && typeof value === "object") Object.assign(out, value); else out[camel(key)] = value;
    return out;
  };
  const elements = (list: readonly unknown[]) => list.filter((c): c is { type: string; props?: unknown; children?: readonly unknown[] } => !!c && typeof c === "object" && (c as { kind?: unknown }).kind === "element" && typeof (c as { type?: unknown }).type === "string");
  const paintOf = (attrs: Record<string, unknown>, parent: Paint): Paint => {
    const out = { ...parent };
    for (const key of PAINT) if (typeof attrs[key] === "string" || typeof attrs[key] === "number") out[key] = String(attrs[key]).trim().slice(0, 120);
    if (parent.opacity && attrs.opacity !== undefined) out.opacity = String(Number(parent.opacity) * Number(attrs.opacity));
    return out;
  };
  /** undefined: the text's colour. null: not painted. */
  const colorOf = (value: string | undefined, alpha: number): string | undefined | null => {
    if (value === "none" || value === "transparent") return null;
    const link = /^url\(#([\w-]+)\)$/.exec(value ?? "");
    const c = readColor(link ? gradients.get(link[1]!) : value);
    return c ? colorText([c[0], c[1], c[2], c[3] * alpha]) : undefined;
  };
  const add = (color: string | undefined, element: string) => {
    size += element.length;
    if (size > MAX_BODY) return;
    const last = layers[layers.length - 1];
    if (last && last.color === color) last.body += element;
    else if (layers.length < MAX_LAYERS) layers.push(color === undefined ? { body: element } : { color, body: element });
  };
  const defs = (list: readonly unknown[], depth: number) => {
    for (const el of depth < 6 ? elements(list) : []) {
      const id = (el.props as { id?: unknown } | undefined)?.id;
      if (/gradient$/i.test(el.type) && typeof id === "string") {
        const stop = elements(el.children ?? []).map((s) => attrsOf(s.props).stopColor).find((c) => readColor(c));
        if (typeof stop === "string") gradients.set(id, stop);
      } else defs(el.children ?? [], depth + 1);
    }
  };
  const walk = (list: readonly unknown[], parent: Paint, depth: number, wrap: (s: string) => string) => {
    for (const el of depth < 12 ? elements(list) : []) {
      if (++seen > 400) return;
      const attrs = attrsOf(el.props), paint = paintOf(attrs, parent);
      const move = typeof attrs.transform === "string" && attrs.transform.length <= 256 && MOVES.test(attrs.transform.trim()) ? attrs.transform.trim() : "";
      const here = move ? (s: string) => wrap(`<g transform="${move}">${s}</g>`) : wrap;
      const type = el.type.toLowerCase();
      if (type === "g") { walk(el.children ?? [], paint, depth + 1, here); continue; }
      const keys = Object.prototype.hasOwnProperty.call(SHAPES, type) ? SHAPES[type]! : null;
      if (!keys) continue;
      let geometry = keys.map((key) => { const v = num(attrs[key]); return v === undefined ? "" : ` ${key}="${v}"`; }).join("");
      if (type === "path" || type.startsWith("poly")) {
        const key = type === "path" ? "d" : "points", value = attrs[key];
        if (typeof value !== "string" || value.length > 8192 || !NUMBERS.test(value)) continue;
        geometry = ` ${key}="${value.trim()}"`;
      }
      const alpha = num(paint.opacity) ?? 1;
      const fill = type === "line" ? null : colorOf(paint.fill, alpha * (num(paint.fillOpacity) ?? 1)), stroke = paint.stroke === undefined ? null : colorOf(paint.stroke, alpha * (num(paint.strokeOpacity) ?? 1));
      if (fill !== null) add(fill, here(`<${type}${geometry} fill="#000"${paint.fillRule === "evenodd" ? ' fill-rule="evenodd"' : ""}/>`));
      if (stroke !== null) {
        const cap = /^(round|square)$/.test(paint.strokeLinecap ?? "") ? ` stroke-linecap="${paint.strokeLinecap}"` : "", join = /^(round|bevel)$/.test(paint.strokeLinejoin ?? "") ? ` stroke-linejoin="${paint.strokeLinejoin}"` : "";
        const dash = /^[\d.]+([\s,]+[\d.]+){0,5}$/.test(paint.strokeDasharray ?? "") && !/^[0.\s,]+$/.test(paint.strokeDasharray!) ? ` stroke-dasharray="${paint.strokeDasharray}"` : "";
        add(stroke, here(`<${type}${geometry} fill="none" stroke="#000" stroke-width="${Math.min(1000, Math.max(0, num(paint.strokeWidth) ?? 1))}"${cap}${join}${dash}/>`));
      }
    }
  };
  defs(root.children, 0);
  const attrs = attrsOf(root.props);
  walk(root.children, paintOf(attrs, {}), 0, (s) => s);
  const view = typeof attrs.viewBox === "string" && /^-?[\d.]+([\s,]+-?[\d.]+){3}$/.test(attrs.viewBox.trim()) ? attrs.viewBox.trim() : `0 0 ${num(attrs.width) ?? 24} ${num(attrs.height) ?? 24}`;
  return { view, layers };
}
