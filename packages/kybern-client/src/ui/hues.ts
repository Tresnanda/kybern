// Colours both apps share for the parts of a block that are not a status: an icon's own hue, and the ramp a chart draws in.
//
// An icon tile is tinted by what the icon shows (food is orange, a database teal, a warning amber), the way a settings list
// tints its rows, so a list reads at a glance. The hue is the icon's, the same in every block, and never carries a fact the
// words leave out. A `tone` the agent asked for wins over it.
//
// A chart of up to three series is one hue in steps of lightness: calm, and safe for colour-blind readers, who tell steps
// apart by how dark they are. From four on the steps run out and each series takes a hue of its own. A ring's parts step
// down the same hue, since each stands beside its own name and share.

export type UiHue = "blue" | "teal" | "green" | "amber" | "orange" | "red" | "violet" | "pink";

/** A hue as a glyph, at 3:1 or better on its own wash. */
export const UI_HUES: Readonly<Record<"light" | "dark", Readonly<Record<UiHue, string>>>> = {
  light: { blue: "#1f6fd6", teal: "#0b7f86", green: "#16803c", amber: "#a86400", orange: "#c9500c", red: "#cf3036", violet: "#6d4fd8", pink: "#c23a80" },
  dark: { blue: "#6cb0fb", teal: "#4fc9cd", green: "#58cf85", amber: "#f0b64a", orange: "#fb9257", red: "#ff8078", violet: "#ab9bfb", pink: "#f28dbd" },
};
/** What a hue's tile is washed with, and how much of it: clearer than the glyph, since a dark amber at a wash is brown. */
export const UI_HUE_TILE: Readonly<Record<UiHue, string>> = { blue: "#2f7ce6", teal: "#0fb5ba", green: "#25b85f", amber: "#f7b200", orange: "#ff7d2e", red: "#ff5257", violet: "#7f60f7", pink: "#f0529d" };
export const UI_HUE_WASH = { light: 0.15, dark: 0.2 } as const;

const NAMES: Readonly<Record<UiHue, string>> = {
  blue: "info file folder globe mail plane link cloud rain user users server book calendar home car train search",
  teal: "database map-pin location flask gauge snow wind refresh phone package",
  green: "check leaf money wallet shield play fitness",
  amber: "warning alert sun idea key star trophy bolt tag clock time",
  orange: "food coffee fire cart",
  red: "error x close bug flag",
  violet: "code cpu branch commit pull-request pr rocket layers moon terminal school chart lock target",
  pink: "heart gift music camera paint bed",
};
const HUE_OF = new Map<string, UiHue>(Object.entries(NAMES).flatMap(([hue, names]) => names.split(" ").map((name) => [name, hue as UiHue] as const)));
/** The hue of an icon by the name an agent wrote; undefined for the plain ones (arrows, a gear). */
export const uiIconHue = (name: string | undefined): UiHue | undefined => (name ? HUE_OF.get(name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()) : undefined);

const STEPS = {
  light: { 1: ["#2f7ce6"], 2: ["#2a72dc", "#86b6f6"], 3: ["#1f5fc0", "#5b9df2", "#a9cbf9"] },
  dark: { 1: ["#4a9bf0"], 2: ["#5aa6f5", "#2f5f94"], 3: ["#8cc2fb", "#4289da", "#2b527f"] },
} as const;
const RING = {
  light: ["#1f5fc0", "#3f86e8", "#74adf4", "#a3c9f8", "#c8dffb", "#dfe9f6"],
  dark: ["#8cc2fb", "#5aa6f5", "#3f83cf", "#33689f", "#2b507a", "#27405d"],
} as const;

/** The colour of one of `count` series; undefined from the fourth on, where the app's own set of hues takes over. */
export function uiSeriesStep(variant: "light" | "dark", index: number, count: number): string | undefined {
  return count >= 1 && count <= 3 ? STEPS[variant][count as 1 | 2 | 3][index] : undefined;
}
/** The part a ring folds its smallest ones into. */
export const UI_RING_REST = { light: "#c6cad0", dark: "#565a61" } as const;
export const uiRingStep = (variant: "light" | "dark", index: number): string => RING[variant][Math.min(index, RING[variant].length - 1)]!;
