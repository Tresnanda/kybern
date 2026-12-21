// Hand-built Kybern UI sessions on the shared contract, for the gallery, the checks and the transcript demo while the
// real runtime (QuickJS, `engine/`) is not in place. A fixture is a small program in TypeScript: it reads state slots
// and names handlers the way a block's script would, and returns a tree; the session gives the tree ids, shares
// unchanged subtrees with the previous commit (renderers memo on node identity) and reruns the program on each event.
import { isHandlerRef, type UiBlockSession, type UiBlockState, type UiElement, type UiHandlerRef, type UiJson, type UiNode, type UiProp } from '../../../../packages/kybern-client/src/ui/contract.ts'

/** A node as a fixture writes it: no ids (the session assigns position paths, or `key`). */
export type Draft = { type: string; props: Record<string, UiProp>; children: Draft[] } | string | { error: string; detail?: string }

export function el(type: string, props: Record<string, UiProp | undefined> | null = null, ...children: (Draft | Draft[] | false | null | undefined)[]): Draft {
  const clean: Record<string, UiProp> = {}
  for (const [k, v] of Object.entries(props ?? {})) if (v !== undefined) clean[k] = v
  return { type, props: clean, children: children.flat().filter((c): c is Draft => c !== false && c !== null && c !== undefined) }
}
export const fail = (error: string, detail?: string): Draft => ({ error, ...(detail ? { detail } : {}) })

type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T
export interface FixtureScope {
  state<T extends UiJson>(key: string, initial: T): [Widen<T>, (next: Widen<T>) => void]
  /** A handler the renderer can call back (`onClick={on('more', () => …)}`). */
  on(name: string, run: (...args: UiJson[]) => void): UiHandlerRef
}
export type FixtureProgram = (scope: FixtureScope) => Draft[]

/** Ids by position path (`0`, `0.2`, …) unless a node has a `key`, as the runtime assigns them. */
export function assignIds(drafts: Draft[], prefix = ''): UiNode[] {
  return drafts.map((draft, i) => {
    const id = prefix ? `${prefix}.${i}` : String(i)
    if (typeof draft === 'string') return { kind: 'text', id, text: draft }
    if ('error' in draft) return { kind: 'error', id, message: draft.error, ...(draft.detail ? { detail: draft.detail } : {}) }
    const key = draft.props.key
    const own = typeof key === 'string' || typeof key === 'number' ? `${prefix ? `${prefix}.` : ''}k:${key}` : id
    const { key: _key, ...props } = draft.props
    return { kind: 'element', id: own, type: draft.type, props, children: assignIds(draft.children, own) }
  })
}

const sameProps = (a: UiElement['props'], b: UiElement['props']) => JSON.stringify(a) === JSON.stringify(b)
/** `next` with every subtree equal to `prev`'s replaced by `prev`'s object, so memoised renderers skip it. */
export function share(prev: readonly UiNode[] | undefined, next: UiNode[]): readonly UiNode[] {
  if (!prev) return next
  const byId = new Map(prev.map(node => [node.id, node]))
  let same = prev.length === next.length
  const out = next.map((node, i) => {
    const old = byId.get(node.id)
    const shared = old ? shareNode(old, node) : node
    if (shared !== prev[i]) same = false
    return shared
  })
  return same ? prev : out
}
function shareNode(old: UiNode, node: UiNode): UiNode {
  if (old.kind !== node.kind) return node
  if (node.kind === 'text') return (old as typeof node).text === node.text ? old : node
  if (node.kind === 'error') return (old as typeof node).message === node.message && (old as typeof node).detail === node.detail ? old : node
  const before = old as UiElement
  const children = share(before.children, node.children as UiNode[])
  if (before.type === node.type && !!before.open === !!node.open && children === before.children && sameProps(before.props, node.props)) return before
  return { ...node, children }
}

/** Every element in pre-order (what streams in, one opening tag at a time). */
export function countElements(nodes: readonly UiNode[]): number {
  let n = 0
  for (const node of nodes) if (node.kind === 'element') n += 1 + countElements(node.children); else n += 1
  return n
}
/** The tree as it stands after its first `count` nodes have streamed: later nodes are absent and the ancestors of the
 *  last one are still open, as the runtime reports a block mid-stream. */
export function revealPrefix(nodes: readonly UiNode[], count: number): { nodes: UiNode[]; used: number; open: boolean } {
  const out: UiNode[] = []
  let used = 0
  for (const node of nodes) {
    if (used >= count) return { nodes: out, used, open: true }
    used++
    if (node.kind !== 'element') { out.push(node); continue }
    const inner = revealPrefix(node.children, count - used)
    used += inner.used
    const open = inner.open || inner.nodes.length < node.children.length
    out.push(open ? { ...node, children: inner.nodes, open: true } : { ...node, children: inner.nodes })
    if (open) return { nodes: out, used, open: true }
  }
  return { nodes: out, used, open: false }
}

type Listener = (state: UiBlockState) => void

class FixtureSession implements UiBlockSession {
  private slots = new Map<string, UiJson>()
  private handlers = new Map<string, (...args: UiJson[]) => void>()
  private listeners = new Set<Listener>()
  private full: readonly UiNode[] = []
  private current: UiBlockState
  private shown: number
  constructor(private program: FixtureProgram, private options: { streaming: boolean; reveal?: number }) {
    this.full = this.run()
    this.shown = options.reveal ?? Infinity
    this.current = { status: options.streaming ? 'streaming' : 'ready', revision: 0, nodes: [], animating: false }
    this.commit()
  }
  private run(): readonly UiNode[] {
    this.handlers.clear()
    const scope: FixtureScope = {
      state: <T extends UiJson>(key: string, initial: T): [Widen<T>, (next: Widen<T>) => void] => {
        if (!this.slots.has(key)) this.slots.set(key, initial)
        return [this.slots.get(key) as Widen<T>, next => { this.slots.set(key, next as UiJson) }]
      },
      on: (name, run) => { this.handlers.set(name, run); return { $handler: name } },
    }
    return share(this.full, assignIds(this.program(scope)))
  }
  private commit() {
    const nodes = Number.isFinite(this.shown) ? revealPrefix(this.full, this.shown).nodes : this.full
    const shared = share(this.current.nodes, nodes as UiNode[])
    this.current = { ...this.current, revision: this.current.revision + 1, nodes: shared }
    for (const listener of this.listeners) listener(this.current)
  }
  /** Show the first `count` nodes (streaming); `Infinity` shows all. */
  reveal(count: number, done = count >= countElements(this.full)) {
    this.shown = done ? Infinity : count
    this.current = { ...this.current, status: done ? 'ready' : 'streaming' }
    this.commit()
  }
  get total() { return countElements(this.full) }
  update(source: string, complete: boolean) {
    // Driven by text: one more node shows per complete opening tag, as the runtime would.
    const tags = (source.match(/<[A-Z][\w.]*(?:\s[^<>]*)?\/?>/g) ?? []).length
    this.reveal(complete ? Infinity : tags, complete)
  }
  dispatch(name: string, args: UiJson[]) {
    const run = this.handlers.get(name)
    if (!run) return
    run(...args.map(a => (isHandlerRef(a) ? null : a)))
    this.full = this.run()
    this.commit()
  }
  setVisible() {}
  state() { return this.current }
  subscribe(listener: Listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  dispose() { this.listeners.clear() }
}

/** A session that shows `program`'s tree, whole (`streaming: false`) or from its first `reveal` nodes. */
export function fixtureSession(program: FixtureProgram | Draft[], options: { streaming?: boolean; reveal?: number } = {}): UiBlockSession & { reveal(count: number): void; readonly total: number } {
  return new FixtureSession(typeof program === 'function' ? program : () => program, { streaming: options.streaming ?? false, ...(options.reveal !== undefined ? { reveal: options.reveal } : {}) })
}
