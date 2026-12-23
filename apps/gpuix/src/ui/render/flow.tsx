// A column of parts, spaced by what they are. An agent writes parts one after another and never says how far apart; one gap
// for all of them makes a heading float between two sections and a caption drift from its chart. `Flow` reads each neighbour's
// role instead: a heading holds to what follows, a note to what it explains, one control to the next, and groups stand apart.
//
// It also joins neighbours that belong to one surface (project rows, disclosures) or to one line (text around a badge), and
// plays the one arrival fade of a part that streams in.
import { createContext, Fragment, memo, useContext, useMemo, useState, type ReactNode, type Ref } from 'react'
import type { PublicInstance } from '@gpuix/react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { uiDrawsNothing, uiIsPlainCard, uiRuled } from '../../../../../packages/kybern-client/src/ui/sheet.ts'
import { enterTransform } from '../../motion/kit.tsx'
import { useTheme } from '../../ui.tsx'
import { isPointedAt, useHold } from './hold.ts'
import { INLINE, InlineRun, isInlineCode } from './inline.tsx'
import { UiNodeView } from './Node.tsx'
import { GAP, GROUP, NEAR } from './context.tsx'
import { DetailsGroup, PROJECT, ProjectGroup } from './groups.tsx'
import { Columns } from './layout.tsx'
import { bool, str } from './props.ts'
import { Hairline, SHEET, useInset, useSheet } from './surface.tsx'
import { useAvailable } from './width.tsx'

type Role = 'heading' | 'text' | 'note' | 'control' | 'slider' | 'actions' | 'data' | 'facts' | 'box' | 'section' | 'tick' | 'lead'
const CONTROLS = new Set(['Segmented', 'Select', 'Switch', 'Checkbox', 'TextField', 'NumberField'])

/** A row of badges: a line of short facts. */
export const isFacts = (node: UiNode): boolean => node.kind === 'element' && node.type === 'Stack' && str(node.props, 'direction') === 'row' && node.children.some(c => c.kind === 'element') && node.children.every(c => (c.kind === 'text' ? !c.text.trim() : c.kind === 'element' && c.type === 'Badge'))

/** Text set heavier than its neighbours names what follows it. */
const LEADS = new Set(['medium', 'semibold', 'bold'])

function roleOf(node: UiNode): Role {
  if (node.kind === 'text') return 'text'
  if (node.kind === 'error') return 'data'
  if (node.type === 'Heading') return 'heading'
  if (node.type === 'Text' && LEADS.has(str(node.props, 'weight', '')) && !bool(node.props, 'muted')) return 'lead'
  if (node.type === 'Text') return bool(node.props, 'muted') || str(node.props, 'size') === 'sm' ? 'note' : 'text'
  if (INLINE.has(node.type)) return 'text'
  if (node.type === 'Checkbox' || node.type === 'Switch') return 'tick'
  if (node.type === 'Button') return 'actions'
  if (node.type === 'Slider') return 'slider'
  if (CONTROLS.has(node.type)) return 'control'
  if (uiIsPlainCard(node)) return 'section'
  if (node.type === 'Card' || node.type === 'Callout') return 'box'
  if (isFacts(node)) return 'facts'
  if ((node.type === 'Stack' || node.type === 'Grid') && node.children.length) {
    const roles = node.children.filter(c => !uiDrawsNothing(c) && !(c.kind === 'element' && c.type === 'Spacer')).map(roleOf)
    if (roles[0] === 'heading') return 'heading'
    // A row of figures is one strip (`Columns`), and so is a row of plain cards.
    if (node.children.filter(c => !uiDrawsNothing(c)).length > 1 && node.children.every(c => uiDrawsNothing(c) || (c.kind === 'element' && c.type === 'Stat')) && (node.type === 'Grid' || str(node.props, 'direction') === 'row')) return 'section'
    if (roles.every(r => r === roles[0])) return roles[0]!
    // Controls beside one another are a control, whatever button stands with them.
    return roles.every(r => r === 'control' || r === 'slider' || r === 'actions' || r === 'tick') ? 'control' : 'data'
  }
  return 'data'
}

/** What a column ends with is what stands above the next part: a group that opens with a heading does not end as one. */
const endOf = (node: UiNode): UiNode => {
  if (node.kind !== 'element' || node.type !== 'Stack' || str(node.props, 'direction') === 'row') return node
  const last = node.children.filter(c => !uiDrawsNothing(c)).pop()
  return last ? endOf(last) : node
}

/** A slider's track is as high as a hand needs: this much of that is empty under the line. */
const SLACK = 6
/** The space between two parts. What belongs together (a title and its content, words and what they are about, a chart and its caption,
 *  one control and the next) stands within `NEAR`; figures, a chart, its controls, a row of buttons and a table are groups, `GROUP`
 *  apart, so a card reads as groups and not as one lump. `inset`: inside a card, whose sections are smaller. */
export function rhythm(above: Role, below: Role, inset: boolean): number {
  if (above === 'slider') return Math.max(2, rhythm('control', below, inset) - SLACK)
  if (below === 'slider') below = 'control'
  if (above === 'section') above = 'box'
  if (below === 'section') below = 'box'
  if (above === 'lead') return below === 'note' || below === 'text' ? 2 : 8
  if (below === 'lead') below = 'text'
  // A row of facts under a title or a line of text: close enough to belong to it, far enough to be a line of its own.
  if (below === 'facts') return above === 'heading' ? 8 : 12
  if (above === 'heading') return below === 'heading' ? 4 : below === 'note' ? 2 : below === 'text' ? 6 : 12
  if (below === 'heading') return inset ? GROUP : 28
  if (above === 'facts') return inset ? 12 : 16
  // Cards of one kind stand together: the space between them is less than the space around them.
  if (above === 'box' && below === 'box') return 12
  if (below === 'note') return 8
  // Boxes to tick are one list.
  if (above === 'tick' && below === 'tick') return 8
  if (above === 'text' || below === 'text') return above === below ? 8 : inset ? NEAR : 12
  // It may explain what is over it or introduce what is under it.
  if (above === 'note') return below === 'box' ? GROUP : 16
  if ((above === 'control' || above === 'tick') && (below === 'control' || below === 'tick')) return 12
  return GROUP
}

/** The space where the agent named one gap for the whole column: its measure of what is near. A title and a caption still hold to what
 *  they are about, and groups still stand further apart than what is in them. */
export function spaced(above: Role, below: Role, inset: boolean, gap: number | undefined): number {
  const own = rhythm(above, below, inset)
  if (gap === undefined || gap === 0) return gap ?? own
  if (above === 'heading' || above === 'lead' || below === 'note' || below === 'facts') return Math.min(own, gap)
  return own >= GROUP - SLACK ? Math.max(gap, Math.min(own, gap * 2)) : gap
}

type Item = { key: string; nodes: readonly UiNode[]; first: UiNode; last: UiNode; draw: ReactNode }

/** Neighbours joined: runs of project rows, of disclosures, and of text with small marks in it. */
function itemsOf(nodes: readonly UiNode[]): Item[] {
  const out: Item[] = []
  const run = (from: number, belongs: (n: UiNode) => boolean) => { let to = from; while (to < nodes.length && belongs(nodes[to]!)) to++; return nodes.slice(from, to) }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (uiDrawsNothing(node)) continue
    const isType = (types: ReadonlySet<string>) => (n: UiNode) => uiDrawsNothing(n) || (n.kind === 'element' && types.has(n.type))
    let part: readonly UiNode[] = [node], draw: ReactNode
    if (node.kind === 'element' && PROJECT.has(node.type)) { part = run(i, isType(PROJECT)); draw = <ProjectGroup nodes={elements(part)} /> }
    else if (node.kind === 'element' && node.type === 'Details') { part = run(i, isType(DETAILS)); draw = <DetailsGroup nodes={elements(part)} /> }
    else if (node.kind === 'element' && node.type === 'Stat' && nodes[i + 1] && elements(run(i, isType(STATS))).length > 1) {
      // Loose figures are a strip, as a grid of them is.
      part = run(i, isType(STATS)); draw = <Columns id={`${node.id}-strip`} nodes={elements(part)} gap={GAP.md} />
    } else {
      const inline = run(i, n => n.kind === 'text' || (n.kind === 'element' && (INLINE.has(n.type) || isInlineCode(n))))
      if (inline.length > 1 && inline.some(n => n.kind === 'text' && !uiDrawsNothing(n)) && inline.some(n => n.kind === 'element')) { part = inline; draw = <InlineRun nodes={inline} /> }
      else draw = <UiNodeView node={node} />
    }
    out.push({ key: node.id, nodes: part, first: node, last: part.filter(n => !uiDrawsNothing(n)).pop() ?? node, draw })
    i += part.length - 1
  }
  return out
}
const DETAILS = new Set(['Details']), STATS = new Set(['Stat'])
const elements = (nodes: readonly UiNode[]) => nodes.filter((n): n is UiElement => n.kind === 'element' && !uiDrawsNothing(n))

/** Set below the column that holds its parts still (`hold.ts`): the first one with several of them. */
const Held = createContext(false)

/** `gap`: one gap for all, when the agent asked for it. `foot`: a last row of buttons stands at the foot of the column. `arriving`: parts that mount now fade in (the top of a live block). */
export const Flow = memo(function Flow({ nodes, gap, foot = false, arriving = false, align }: { nodes: readonly UiNode[]; gap?: number; foot?: boolean; arriving?: boolean; align?: string }) {
  const inset = useInset()
  const sheet = useSheet()
  const { parts: items, lines } = useMemo(() => uiRuled(itemsOf(nodes), sheet), [nodes, sheet])
  const inside = useContext(Held), several = items.length > 1
  const hold = useHold(items, !inside && several && !arriving, useAvailable(), useTheme())
  return <Held.Provider value={inside || several}>{items.map((item, i) => {
    const above = i ? roleOf(endOf(items[i - 1]!.last)) : null, below = roleOf(item.first)
    const line = lines[i] ?? false
    const held = hold(item.key)
    return <Fragment key={item.key}>{foot && i > 0 && i === items.length - 1 && below === 'actions' && <div style={{ flexGrow: 1 }} />}<Part arriving={arriving} {...held} onMove={held && item.nodes.some(isPointedAt) ? held.onMove : undefined} align={align} line={line} space={above === null ? 0 : line ? SHEET.gap : spaced(above, below, inset, gap)}>{item.draw}</Part></Fragment>
  })}</Held.Provider>
})

function Part({ space, line, arriving, align, box, height, onMove, onScroll, children }: { space: number; line: boolean; arriving: boolean; align?: string; box?: Ref<PublicInstance>; /** Held: the height it keeps. */ height?: number; onMove?: () => void; onScroll?: () => void; children: ReactNode }) {
  // Decided once, at mount: a part already on screen never plays it, and neither does one that comes back from a scroll.
  const [enter] = useState(() => (arriving ? enterTransform('label') : undefined))
  // The space above is padding, not margin: a cached view has no margins, and its height counts the padding.
  return <div ref={box} {...(enter ? { paintTransform: enter } : {})} {...(onMove ? { onMouseMove: onMove } : {})} {...(onScroll ? { onScroll } : {})} {...(height ? { cache: true } : {})} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(space ? { paddingTop: space } : {}), ...(align ? { alignItems: align } : {}), ...(height ? { width: '100%', height, flexShrink: 0 } : {}) }}>
    {line && <Hairline below={SHEET.gap} />}
    {children}
  </div>
}
