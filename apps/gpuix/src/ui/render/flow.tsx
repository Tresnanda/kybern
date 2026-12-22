// A column of parts, spaced by what they are. An agent writes parts one after another and never says how far apart; one gap
// for all of them makes a heading float between two sections and a caption drift from its chart. `Flow` reads each neighbour's
// role instead: a heading holds to what follows, a note to what it explains, a control to the data it changes, and sections
// stand apart.
//
// It also joins neighbours that belong to one surface (project rows, disclosures) or to one line (text around a badge), and
// plays the one arrival fade of a part that streams in.
import { memo, useMemo, useState, type ReactNode } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { enterTransform } from '../../motion/kit.tsx'
import { INLINE, InlineRun, isInlineCode } from './inline.tsx'
import { UiNodeView } from './Node.tsx'
import { DetailsGroup, PROJECT, ProjectGroup } from './groups.tsx'
import { bool, str } from './props.ts'
import { useInset } from './surface.tsx'

type Role = 'heading' | 'text' | 'note' | 'control' | 'data'
const CONTROLS = new Set(['Button', 'Segmented', 'Slider', 'Select', 'Switch', 'Checkbox', 'TextField', 'NumberField'])

function roleOf(node: UiNode): Role {
  if (node.kind === 'text') return 'text'
  if (node.kind === 'error') return 'data'
  if (node.type === 'Heading') return 'heading'
  if (node.type === 'Text') return bool(node.props, 'muted') || str(node.props, 'size') === 'sm' ? 'note' : 'text'
  if (INLINE.has(node.type)) return 'text'
  if (CONTROLS.has(node.type)) return 'control'
  if ((node.type === 'Stack' || node.type === 'Grid') && node.children.length) {
    const roles = node.children.map(roleOf)
    if (roles[0] === 'heading') return 'heading'
    return roles.every(r => r === roles[0]) ? roles[0]! : 'data'
  }
  return 'data'
}

/** The space between two parts, on the 4 pt grid. `inset`: inside a card, where the sections are smaller. */
export function rhythm(above: Role, below: Role, inset: boolean): number {
  if (above === 'heading') return below === 'heading' ? 4 : below === 'note' ? 2 : below === 'text' ? 6 : 12
  if (below === 'heading') return inset ? 20 : 28
  if (below === 'note') return 8
  if (above === 'text' && below === 'text') return 8
  if (above === 'control' && below === 'control') return 12
  if (above === 'note' || (above === 'data' && below === 'data')) return inset ? 12 : 20
  return inset ? 12 : 16
}

type Item = { key: string; first: UiNode; last: UiNode; draw: ReactNode }

/** Neighbours joined: runs of project rows, of disclosures, and of text with small marks in it. */
function itemsOf(nodes: readonly UiNode[]): Item[] {
  const out: Item[] = []
  const run = (from: number, belongs: (n: UiNode) => boolean) => { let to = from; while (to < nodes.length && belongs(nodes[to]!)) to++; return nodes.slice(from, to) }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (blank(node)) continue
    const isType = (types: ReadonlySet<string>) => (n: UiNode) => blank(n) || (n.kind === 'element' && types.has(n.type))
    let part: readonly UiNode[] = [node], draw: ReactNode
    if (node.kind === 'element' && PROJECT.has(node.type)) { part = run(i, isType(PROJECT)); draw = <ProjectGroup nodes={elements(part)} /> }
    else if (node.kind === 'element' && node.type === 'Details') { part = run(i, isType(DETAILS)); draw = <DetailsGroup nodes={elements(part)} /> }
    else {
      const inline = run(i, n => n.kind === 'text' || (n.kind === 'element' && (INLINE.has(n.type) || isInlineCode(n))))
      if (inline.length > 1 && inline.some(n => n.kind === 'text' && !blank(n)) && inline.some(n => n.kind === 'element')) { part = inline; draw = <InlineRun nodes={inline} /> }
      else draw = <UiNodeView node={node} />
    }
    out.push({ key: node.id, first: node, last: part.filter(n => !blank(n)).pop() ?? node, draw })
    i += part.length - 1
  }
  return out
}
const DETAILS = new Set(['Details'])
const blank = (node: UiNode) => node.kind === 'text' && !node.text.trim()
const elements = (nodes: readonly UiNode[]) => nodes.filter((n): n is UiElement => n.kind === 'element')

/** `gap`: one gap for all, when the agent asked for it. `arriving`: parts that mount now fade in (the top of a live block). */
export const Flow = memo(function Flow({ nodes, gap, arriving = false, align }: { nodes: readonly UiNode[]; gap?: number; arriving?: boolean; align?: string }) {
  const inset = useInset()
  const items = useMemo(() => itemsOf(nodes), [nodes])
  return <>{items.map((item, i) => <Part key={item.key} arriving={arriving} align={align}
    space={i === 0 ? 0 : gap ?? rhythm(roleOf(items[i - 1]!.last), roleOf(item.first), inset)}>{item.draw}</Part>)}</>
})

function Part({ space, arriving, align, children }: { space: number; arriving: boolean; align?: string; children: ReactNode }) {
  // Decided once, at mount: a part already on screen never plays it, and neither does one that comes back from a scroll.
  const [enter] = useState(() => (arriving ? enterTransform('label') : undefined))
  return <div {...(enter ? { paintTransform: enter } : {})} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(space ? { marginTop: space } : {}), ...(align ? { alignItems: align } : {}) }}>{children}</div>
}
