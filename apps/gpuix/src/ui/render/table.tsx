// `Table`, from `columns`/`rows` props or `Row`/`Cell` children. Quantities align right with their units (`uiTableModel`), words
// align left, and each column is as wide as what it holds: the words share what is left over. A long table shows its first rows
// and says how many more there are.
import { memo, useMemo, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import { uiTableModel } from '../../../../../packages/kybern-client/src/ui/catalog.ts'
import type { UiElement, UiJson, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { Button } from '../../kit/Button.tsx'
import { useTheme } from '../../ui.tsx'
import { CAPTION, UI_FONT, useKept } from './context.tsx'
import { Flow } from './flow.tsx'
import { INLINE, InlineRun, isInlineCode } from './inline.tsx'
import { LeftOut } from './leftOut.tsx'
import { UiNodeView } from './Node.tsx'
import { FileLink, fileLabel } from './project.tsx'
import { bool, display, json, onlyText, str, textOf, type Row } from './props.ts'
import { hairline } from './surface.tsx'
import { Available, textWidth, useMeasuredWidth } from './width.tsx'

interface Column { label: string; numeric: boolean; width: number }
interface Cell { text: string; nodes?: readonly UiNode[] }
const GUTTER = 24
/** A table longer than `LONG` opens at `FIRST` rows: the slack keeps "Show 1 more" from ever being the answer. */
const FIRST = 12, LONG = 16

export const Table = memo(function Table({ node }: { node: UiElement }) {
  const [ref, width] = useMeasuredWidth()
  const model = useMemo(() => modelOf(node), [node])
  const columns = useMemo(() => fit(model, width), [model, width])
  // Rows that are still streaming in stay: a table never takes back what it showed.
  const [all, setAll] = useKept(`${node.id}:all`, () => !!node.open)
  const cut = !all && !node.open && model.rows.length > LONG
  const rows = cut ? model.rows.slice(0, FIRST) : model.rows
  const need = columns.reduce((sum, c) => sum + c.width, 0) + GUTTER * Math.max(0, columns.length - 1)
  const wide = width > 0 && need > width + 1
  const table = <div role="table" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(wide ? { width: need, flexShrink: 0 } : {}) }}>
    {model.columns.some(c => c.label) && <TableRow header>{columns.map((c, i) => <HeaderText key={i} column={c} />)}</TableRow>}
    {rows.map((row, r) => <TableRow key={r} last={r === rows.length - 1 && !cut}>
      {columns.map((c, i) => row[i]?.nodes ? <Box key={i} column={c} badge={!!onlyBadge(row[i]!.nodes!)}><Available width={c.width}><CellNodes nodes={row[i]!.nodes!} /></Available></Box> : <CellText key={i} text={row[i]?.text ?? ''} column={c} lead={i === 0 && !c.numeric && columns.length > 1} />)}
    </TableRow>)}
    {!model.rows.length && !node.open && <Empty />}
  </div>
  const columnsLeft = <LeftOut shown={model.columns.length} total={model.width} noun="columns" />
  return <div ref={ref} testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {/* Too many columns for the pane: the table keeps its shape and scrolls sideways, cut mid-column so it shows there is more. */}
    {wide ? <div style={{ display: 'flex', flexDirection: 'row', overflowX: 'scroll', minWidth: 0 }}>{table}</div> : table}
    {cut && <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 6, marginLeft: -8 }}>
      <Button variant="ghost" size="sm" testId={`ui-${node.id}-more`} onClick={() => setAll(true)}>{model.total > model.rows.length ? `Show ${model.rows.length} of ${model.total.toLocaleString('en-US')} rows` : `Show all ${model.rows.length} rows`}</Button>
      {columnsLeft}
    </div>}
    {!cut && (model.total > model.rows.length || model.width > model.columns.length) && <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', columnGap: 16, marginTop: 10 }}>
      <LeftOut shown={model.rows.length} total={model.total} noun="rows" />
      {columnsLeft}
    </div>}
  </div>
})

function Empty() {
  const t = useTheme()
  return <text style={{ color: t.textSecondary, fontSize: 13, lineHeight: 19, fontFamily: UI_FONT, paddingTop: 8 } as never}>No rows</text>
}

/** `total` and `width`: how many rows and columns the block gave; `rows` stops at `UI_DRAW.tableRows`, `columns` at `tableColumns`. */
interface Model { columns: { label: string; numeric: boolean }[]; rows: Cell[][]; total: number; width: number }

function modelOf(node: UiElement): Model {
  const childRows = node.children.filter((child): child is UiElement => child.kind === 'element' && child.type === 'Row')
  if (childRows.length) {
    const cells = childRows.map(row => row.children.filter((c): c is UiElement => c.kind === 'element').map((cell): Cell & { align?: string } =>
      ({ text: textOf(cell.children).trim() || filesOf(cell.children).map(fileLabel).join(' '), align: str(cell.props, 'align'), ...(onlyText(cell.children) ? {} : { nodes: cell.children }) })))
    const header = bool(childRows[0]!.props, 'header')
    const body = header ? cells.slice(1) : cells
    const given = Math.max(0, ...cells.map(row => row.length)), count = Math.min(given, UI_DRAW.tableColumns)
    const shape = uiTableModel({ columns: Array.from({ length: count }, (_, i) => String(i)), rows: body.map(row => row.map(c => (c.nodes ? '' : c.text))) })
    return {
      columns: Array.from({ length: count }, (_, i) => ({ label: header ? cells[0]![i]?.text ?? '' : '', numeric: cells.some(row => row[i]?.align === 'end') || (shape.columns[i]?.numeric ?? false) })),
      rows: body.slice(0, UI_DRAW.tableRows),
      total: body.length,
      width: given,
    }
  }
  const raw = json(node.props, 'rows'), given = json(node.props, 'columns')
  const every = Array.isArray(raw) ? raw : []
  const data = every.slice(0, UI_DRAW.tableRows)
  const shape = uiTableModel({ rows: data, ...(Array.isArray(given) ? { columns: given.slice(0, UI_DRAW.tableColumns) } : {}) })
  const width = Math.max(shape.columns.length, Array.isArray(given) ? given.length : 0)
  shape.columns.length = Math.min(shape.columns.length, UI_DRAW.tableColumns)
  const asked = Array.isArray(given) ? given : []
  const aligned = (i: number) => { const c = asked[i]; return !!c && typeof c === 'object' && !Array.isArray(c) && (c.align === 'end' || c.align === 'right') }
  const value = (row: UiJson, i: number): UiJson | undefined => Array.isArray(row) ? row[i] : row && typeof row === 'object' ? (row as Row)[shape.columns[i]!.key] : i === 0 ? row : undefined
  return {
    columns: shape.columns.map((c, i) => ({ label: c.label, numeric: c.numeric || aligned(i) })),
    rows: data.map(row => shape.columns.map((_, i) => ({ text: display(value(row, i)) }))),
    total: every.length,
    width: width,
  }
}

/** Column widths in px: figures take what they need, words share the rest by how long they are and wrap before a figure does. */
function fit(model: Model, width: number): Column[] {
  const wants = model.columns.map((c, i) => {
    const cells = model.rows.slice(0, 60).map(row => row[i]).map(cell => (cell ? (cell.nodes ? Math.max(120, textWidth(cell.text, 13)) : textWidth(cell.text, 13)) : 0))
    const want = Math.ceil(Math.max(textWidth(c.label, CAPTION.size) + 2, ...cells) * 1.06) + 2
    return c.numeric ? Math.min(want, 160) : Math.min(want, 360)
  })
  const longest = model.columns.map((c, i) => c.numeric ? wants[i]! : Math.min(140, Math.max(0, ...[c.label, ...model.rows.slice(0, 60).map(row => row[i]?.text ?? '')].flatMap(text => text.split(/\s+/)).map(word => textWidth(word, 13))) * 1.06 + 2))
  const room = width - GUTTER * Math.max(0, wants.length - 1)
  // Too narrow even with every word on its own line: the table scrolls, so its columns take the width that reads best.
  if (longest.reduce((a, b) => a + b, 0) > room) return model.columns.map((c, i) => ({ ...c, width: Math.min(wants[i]!, 240) }))
  if (wants.reduce((a, b) => a + b, 0) > room) return squeeze(model, wants, longest, room)
  const free = width - GUTTER * Math.max(0, wants.length - 1) - wants.reduce((a, b) => a + b, 0)
  const words = model.columns.map(c => !c.numeric)
  const some = words.some(Boolean)
  const share = wants.map((w, i) => (some ? (words[i] ? w : 0) : 1))
  const total = share.reduce((a, b) => a + b, 0) || 1
  return model.columns.map((c, i) => ({ ...c, width: wants[i]! + (free * share[i]!) / total }))
}

/** Words give way in proportion to how long they are, none below its longest word. */
function squeeze(model: Model, wants: number[], least: number[], room: number): Column[] {
  const widths = [...least]
  let left = room - least.reduce((a, b) => a + b, 0)
  const slack = wants.map((w, i) => w - least[i]!)
  const total = slack.reduce((a, b) => a + b, 0) || 1
  left = Math.max(0, left)
  return model.columns.map((c, i) => ({ ...c, width: Math.floor(widths[i]! + (left * slack[i]!) / total) }))
}

function HeaderText({ column }: { column: Column }) {
  const t = useTheme()
  return <Words column={column} role="columnheader" style={{ color: t.textSecondary, fontSize: CAPTION.size, lineHeight: CAPTION.lineHeight, fontWeight: 500 }}>{column.label}</Words>
}
/** A cell of text. Words are the cell themselves (a box around each is laid out and painted every frame); a figure stands at the
 *  end of one, because a selection is drawn from the left of its text whatever `textAlign` says. */
function Words({ column, role, style, children }: { column: Column; role: 'cell' | 'columnheader'; style: StyleDesc; children: string }) {
  if (!column.numeric) return <text role={role} style={{ ...style, fontFamily: UI_FONT, width: column.width, flexShrink: 0, minWidth: 0 }}>{children}</text>
  return <Box column={column} role={role}><text style={{ ...style, fontFamily: UI_FONT, minWidth: 0, textAlign: 'right' }}>{children}</text></Box>
}
/** A badge is a little taller than its line: it borrows the row's padding, so its words sit level with the cells beside it. */
const BORROW = { marginTop: -2, marginBottom: -2 } as const
/** The files of a cell that holds nothing else. */
const filesOf = (nodes: readonly UiNode[]) => { const drawn = nodes.filter(n => n.kind !== 'text' || n.text.trim()); return drawn.every((n): n is UiElement => n.kind === 'element' && n.type === 'File') ? drawn : [] }
/** A cell that is one badge, the usual status column. */
const onlyBadge = (nodes: readonly UiNode[]) => { const drawn = nodes.filter(n => n.kind !== 'text' || n.text.trim()); return drawn.length === 1 && drawn[0]!.kind === 'element' && drawn[0]!.type === 'Badge' ? drawn[0]! : null }
/** One line of text, code and badges reads as text does: a piece of code alone in a cell is no code box. */
function CellNodes({ nodes }: { nodes: readonly UiNode[] }) {
  const t = useTheme()
  const files = filesOf(nodes)
  if (files.length) return <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>{files.map(file => <FileLink key={file.id} node={file} />)}</div>
  const badge = onlyBadge(nodes)
  if (badge) return <UiNodeView node={badge} />
  const line = nodes.every(n => n.kind === 'text' || isInlineCode(n) || (n.kind === 'element' && INLINE.has(n.type)))
  if (line && nodes.some(n => n.kind === 'element' && n.type === 'Badge')) return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...BORROW }}><InlineRun nodes={nodes} style={{ color: t.text, size: 13, lineHeight: 19, weight: 400 }} /></div>
  return line ? <InlineRun nodes={nodes} style={{ color: t.text, size: 13, lineHeight: 19, weight: 400 }} /> : <Flow nodes={nodes} />
}
function CellText({ text, column, lead = false }: { text: string; column: Column; lead?: boolean }) {
  const t = useTheme()
  return <Words column={column} role="cell" style={{ color: t.text, fontSize: 13, lineHeight: 19, fontWeight: lead ? 500 : 400, userSelect: 'text' }}>{text}</Words>
}
function TableRow({ children, header = false, last = false }: { children: ReactNode; header?: boolean; last?: boolean }) {
  const t = useTheme()
  return <div role="row" style={{ display: 'flex', flexDirection: 'row', gap: GUTTER, paddingTop: header ? 0 : 10, paddingBottom: header ? 8 : 10, alignItems: header ? 'flex-end' : 'flex-start', ...(last ? {} : { borderBottomWidth: 1, borderColor: hairline(t) }) }}>{children}</div>
}
function Box({ children, column, role = 'cell', badge = false }: { children: ReactNode; column: Column; role?: 'cell' | 'columnheader'; badge?: boolean }) {
  return <div role={role} style={{ display: 'flex', flexDirection: 'column', width: column.width, flexShrink: 0, minWidth: 0, alignItems: column.numeric ? 'flex-end' : 'stretch', ...(badge ? BORROW : {}) }}>{children}</div>
}
