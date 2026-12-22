// Kybern UI: the contract between the block runtime and every renderer (design: docs/design/intelligent-ui.md).
//
// An agent writes a ```ui fence in its reply. The runtime turns the fence's text, as it streams, into a tree of
// catalog nodes; a renderer (GPUIX kit, mobile primitives) draws the tree and sends events back. Renderers never see
// agent code and the agent's code never sees the host: everything between them is this file's plain data.

/** The fence language that marks a block. */
export const UI_FENCE = "ui";

/** Plain data, as JSON. Props hold only this or a handler reference. */
export type UiJson = null | boolean | number | string | UiJson[] | { [key: string]: UiJson };

/** A function prop (`onClick`, `onChange`): the renderer calls `dispatch(handler, args)`. */
export interface UiHandlerRef {
  $handler: string;
}

export type UiProp = UiJson | UiHandlerRef;

export function isHandlerRef(value: unknown): value is UiHandlerRef {
  return typeof value === "object" && value !== null && typeof (value as UiHandlerRef).$handler === "string";
}

/**
 * One catalog element. `id` is stable across commits and streaming versions (an explicit `key`, else the
 * position path), so renderers key by it and keep local widget state. A subtree that did not change keeps its
 * object identity between commits: renderers may memo on the node reference.
 */
export interface UiElement {
  kind: "element";
  id: string;
  type: string;
  props: Readonly<Record<string, UiProp>>;
  children: readonly UiNode[];
  /** The element's closing tag has not streamed yet. */
  open?: boolean;
}

export interface UiText {
  kind: "text";
  id: string;
  text: string;
}

/** A part that failed (an unknown component is not an error: its children render in its place). */
export interface UiNodeError {
  kind: "error";
  id: string;
  /** Plain words for the reader. */
  message: string;
  /** The technical text, behind Show details. */
  detail?: string;
}

export type UiNode = UiElement | UiText | UiNodeError;

export type UiBlockStatus = "streaming" | "ready" | "failed";

export interface UiBlockState {
  status: UiBlockStatus;
  /** Bumped on every commit. */
  revision: number;
  /** The block's top-level nodes. */
  nodes: readonly UiNode[];
  /** Set when `failed`: the whole block shows as its source with this note. */
  error?: { message: string; detail?: string };
  /** Timers asked for by the block (`useInterval`); the renderer pauses the block offscreen. */
  animating: boolean;
}

/** What a block may ask the host to do. Only called from an event handler the reader triggered. */
export type UiHostAction =
  | { kind: "reply"; text: string; label?: string; value?: UiJson }
  | { kind: "open"; target: UiOpenTarget }
  | { kind: "copy"; text: string };

export type UiOpenTarget =
  | { kind: "file"; path: string; line?: number; endLine?: number }
  | { kind: "diff"; path?: string; base?: string; head?: string }
  | { kind: "commit"; sha: string }
  | { kind: "pr"; number: number }
  | { kind: "task"; id: string }
  | { kind: "note"; id: string }
  | { kind: "thread"; id: string }
  | { kind: "url"; url: string };

export interface UiHost {
  act(action: UiHostAction): void;
  /** Light or dark, and reduced motion: readable from the block as `kybern.theme`. */
  environment(): { dark: boolean; reducedMotion: boolean; width: number };
}

/** One block's live runtime: owned by the row that shows the fence. */
export interface UiBlockSession {
  /** The fence body so far; `complete` once the fence closed (or the message settled). */
  update(source: string, complete: boolean): void;
  /** A reader event: `args` are plain values (a slider's number, a field's text). */
  dispatch(handler: string, args: UiJson[]): void;
  /** Offscreen or hidden: timers stop. */
  setVisible(visible: boolean): void;
  state(): UiBlockState;
  subscribe(listener: (state: UiBlockState) => void): () => void;
  dispose(): void;
}

/** Limits every runtime enforces. */
export const UI_LIMITS = {
  sourceBytes: 64 * 1024,
  nodes: 2000,
  depth: 32,
  /** CPU time per render or handler run before it is interrupted (a block that hits it once gets five times this). */
  runMs: 50,
  memoryBytes: 32 * 1024 * 1024,
  minIntervalMs: 50,
  intervals: 4,
} as const;
