// Rows that belong together on one surface: neighbouring project references (`File`, `Diff`, `Commit`, `Pr`…) and neighbouring
// disclosures. A block with five of them shows one list with hairlines, not five boxes.
import { createContext, Fragment, memo, useContext, useMemo, type ComponentType, type ReactNode } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Chevron } from '../../motion/Chevron.tsx'
import { Collapse } from '../../motion/kit.tsx'
import { useTheme } from '../../ui.tsx'
import { TEXT_SIZE, UI_FONT, useKept } from './context.tsx'
import { Flow } from './flow.tsx'
import { UiNodeView } from './Node.tsx'
import { bool, str } from './props.ts'
import { rowCorners, RowLine, Surface, SURFACE, useInset, useRowStates } from './surface.tsx'
import { Available, useAvailable } from './width.tsx'

export const PROJECT: ReadonlySet<string> = new Set(['File', 'Diff', 'Commit', 'Pr', 'Task', 'Note', 'Thread', 'Terminal'])
/** Where a row's words start: its padding, a 16 px glyph and the gap after it. */
export const ROW_TEXT = SURFACE.padX + 16 + 10

/** What a project row is told by the list it stands in. */
export interface RowSlot {
  /** The agent's words about this row (`<Item><File …/> The worker now owns…</Item>`), drawn inside it. */
  note?: readonly UiNode[]
  /** One of several: a shorter excerpt. */
  compact: boolean
  /** Flat, inside a card or a disclosure: the row bleeds its hover to the edge of the text it aligns with. */
  flat: boolean
  first: boolean
  last: boolean
}
const ALONE: RowSlot = { compact: false, flat: false, first: true, last: true }
const Slot = createContext<RowSlot | null>(null)
export const useRowSlot = () => useContext(Slot) ?? ALONE

/** A project component as the registry has it: on its own (a cell of a grid) it brings its surface, in a list it is a row. */
export function asRow(Row: ComponentType<{ node: UiElement }>) {
  return function ProjectPart({ node }: { node: UiElement }) {
    return useContext(Slot) ? <Row node={node} /> : <ProjectRows rows={[{ node }]} />
  }
}
/** Parts inside a row's remark are not rows of its list. */
export const Remark = ({ children }: { children: ReactNode }) => <Slot.Provider value={null}>{children}</Slot.Provider>

export interface GroupRow { node: UiElement; note?: readonly UiNode[] }

/** Project rows on one surface (flat inside another), with a hairline between them that starts at the words. */
export function ProjectRows({ rows, testId }: { rows: readonly GroupRow[]; testId?: string }) {
  const flat = useInset()
  const compact = rows.length > 2
  const body = rows.map((row, i) => <Fragment key={row.node.id}>
    {i > 0 && <RowLine inset={flat ? ROW_TEXT - SURFACE.padX : ROW_TEXT} />}
    <RowSlotProvider compact={compact} flat={flat} first={i === 0} last={i === rows.length - 1} note={row.note}><UiNodeView node={row.node} /></RowSlotProvider>
  </Fragment>)
  if (flat) return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{body}</div>
  return <Surface testId={testId} role={rows.length > 1 ? 'list' : undefined}>{body}</Surface>
}
/** A stable context value per row, so a sibling that streams in does not redraw the rows above it. */
const RowSlotProvider = memo(function RowSlotProvider({ compact, flat, first, last, note, children }: RowSlot & { children: ReactNode }) {
  const value = useMemo<RowSlot>(() => ({ compact, flat, first, last, note }), [compact, flat, first, last, note])
  return <Slot.Provider value={value}>{children}</Slot.Provider>
})
export function ProjectGroup({ nodes }: { nodes: readonly UiElement[] }) {
  return <ProjectRows rows={nodes.map(node => ({ node }))} />
}

/** Disclosures on one surface: each a full row that opens in place. */
export function DetailsGroup({ nodes }: { nodes: readonly UiElement[] }) {
  const flat = useInset()
  const body = nodes.map((node, i) => <Fragment key={node.id}>
    {i > 0 && <RowLine inset={flat ? CHEVRON + 10 : ROW_TEXT - 2} />}
    <Disclosure node={node} flat={flat} first={i === 0} last={i === nodes.length - 1} />
  </Fragment>)
  return flat ? <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{body}</div> : <Surface>{body}</Surface>
}

export const Details = ({ node }: { node: UiElement }) => <DetailsGroup nodes={[node]} />

const CHEVRON = 14
/** How far a flat row's hover reaches past the text it aligns with. */
const BLEED = 8
function Disclosure({ node, flat, first, last }: { node: UiElement; flat: boolean; first: boolean; last: boolean }) {
  const t = useTheme()
  const width = useAvailable()
  // Drawn by `DetailsGroup`, which owns the surface: inside it, `useInset` is true at any depth.
  const [open, setOpen] = useKept(`${node.id}:open`, () => bool(node.props, 'open'))
  const states = useRowStates()
  const summary = str(node.props, 'summary') || str(node.props, 'title', '') || 'Details'
  const edge = flat ? 0 : SURFACE.padX, text = edge + CHEVRON + 10
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <div testId={`ui-${node.id}-toggle`} role="button" aria-expanded={open} aria-label={summary} tabIndex={0} onClick={() => setOpen(!open)}
      onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); setOpen(!open) } }}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, paddingTop: 8, paddingBottom: 8, paddingLeft: edge || BLEED, paddingRight: edge || BLEED, ...(flat ? { marginLeft: -BLEED, marginRight: -BLEED, borderRadius: 8 } : rowCorners(first, last && !open)), ...states }}>
      <Chevron open={open} size={CHEVRON} color={t.textSecondary} />
      <text style={{ color: t.text, fontSize: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, fontWeight: 500, fontFamily: UI_FONT, flexShrink: 1, minWidth: 0 }}>{summary}</text>
    </div>
    <Collapse open={open}>
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: 0, paddingBottom: 12, paddingLeft: text, paddingRight: edge }}>
        <Available width={width - text - edge}><Flow nodes={node.children} /></Available>
      </div>
    </Collapse>
  </div>
}
