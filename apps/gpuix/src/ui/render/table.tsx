// `Table`, from `columns`/`rows` props or `Row`/`Cell` children. Quantities align right with their units (`uiTableModel`), words
// align left, and each column is as wide as what it holds: what is left over parts them evenly (`fitTable`). A long table shows its first rows
// and says how many more there are.
import { memo, useMemo, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import { uiTableModel } from '../../../../../packages/kybern-client/src/ui/catalog.ts'
import type { UiElement, UiJson, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { Button } from '../../kit/Button.tsx'
import { useTheme } from '../../ui.tsx'
import { CAPTION, UI_FONT, useKept } from './context.tsx'
import { fitTable, longestWord } from './fit.ts'
import { Flow } from './flow.tsx'
import { INLINE, InlineRun, isInlineCode } from './inline.tsx'
import { LeftOut } from './leftOut.tsx'
import { UiNodeView } from './Node.tsx'
import { FileLink, fileLabel } from './project.tsx'
import { bool, display, json, onlyText, str, textOf, type Row } from './props.ts'
import { hairline } from './surface.tsx'
import { Available, textWidth, useMeasuredWidth } from './width.tsx'

interface Column { label: string; numeric: boolean; width: number; /** The space before it. */ gap: number }
interface Cell { text: string; nodes?: readonly UiNode[] }
/** A table longer than `LONG` opens at `FIRST` rows: the slack keeps "Show 1 more" from ever being the answer. */
const FIRST = 12, LONG = 16

export const Table = memo(function Table({ node }: { node: UiElement }) {
  const [ref, width] = useMeasuredWidth()
  const model = useMemo(() => modelOf(node), [node])
  const { columns, wide } = useMemo(() => fit(model, width), [model, width])
  // Rows that are still streaming in stay: a table never takes back what it showed.
  const [all, setAll] = useKept(`${node.id}:all`, () => !!node.open)
  const cut = !all && !node.open && model.rows.length > LONG
  const rows = cut ? model.rows.slice(0, FIRST) : model.rows
  const need = columns.reduce((sum, c) => sum + c.gap + c.width, 0)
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
    {wide ? <div testId={`ui-${node.id}-pan`} style={{ display: 'flex', flexDirection: 'row', overflowX: 'scroll', minWidth: 0 }}>{table}</div> : table}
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

/** The first column names its row, an hour or a rank as much as a word: it keeps the table's leading edge. */
const isFigure = (i: number, count: number, numeric: boolean) => numeric && (i > 0 || count === 1)
function modelOf(node: UiElement): Model {
  const childRows = node.children.filter((child): child is UiElement => child.kind === 'element' && child.type === 'Row')
  if (childRows.length) {
    const cells = childRows.map(row => row.children.filter((c): c is UiElement => c.kind === 'element').map((cell): Cell & { align?: string } =>
      ({ text: textOf(cell.children).trim() || filesOf(cell.children).map(fileLabel).join(' '), align: str(cell.props, 'align'), ...(onlyText(cell.children) ? {} : { nodes: cell.children }) })))
    const header = bool(childRows[0]!.props, 'header')
    const body = header ? cells.slice(1) : cells
    const given = Math.max(0, ...cells.map(row => row.length)), count = Math.min(given, UI_DRAW.tableColumns)
    const shape = uiTableModel({ columns: Array.from({ length: count }, (_, i) => String(i)), rows: body.map(row => row.map(c => (c.nodes && !c.nodes.every(isMark) ? '' : c.text))) })
    return {
      columns: Array.from({ length: count }, (_, i) => ({ label: header ? cells[0]![i]?.text ?? '' : '', numeric: cells.some(row => row[i]?.align === 'end') || isFigure(i, count, shape.columns[i]?.numeric ?? false) })),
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
    columns: shape.columns.map((c, i) => ({ label: c.label, numeric: isFigure(i, shape.columns.length, c.numeric) || aligned(i) })),
    rows: data.map(row => shape.columns.map((_, i) => ({ text: display(value(row, i)) }))),
    total: every.length,
    width: width,
  }
}

/** Text, or a badge or code around it: a column of badges that hold figures is a column of figures. */
const isMark = (n: UiNode) => n.kind === 'text' || isInlineCode(n) || (n.kind === 'element' && INLINE.has(n.type))
/** A cell on one line, and the widest thing in it that must stay whole. */
function needOf(cell: Cell | undefined): { want: number; least: number } {
  if (!cell) return { want: 0, least: 0 }
  const plain = { want: textWidth(cell.text, 13), least: longestWord(cell.text, 13) }
  if (!cell.nodes) return plain
  if (onlyBadge(cell.nodes)) { const wide = textWidth(cell.text, 12, 500) + 20 + (cell.nodes.some(n => n.kind === 'element' && n.props.icon) ? 16 : 0); return { want: wide, least: Math.min(160, wide) } }
  // Code runs wider than text and brings its own edge.
  if (cell.nodes.every(isMark)) return { want: plain.want * 1.1 + cell.nodes.filter(n => n.kind === 'element').length * 16, least: Math.min(180, plain.least * 1.15 + 14) }
  return { want: Math.max(120, plain.want), least: Math.max(96, Math.min(140, plain.least)) }
}
/** Squeezed to its longest word a column reads one word at a time. A name keeps to two lines and a sentence keeps this much, or the table scrolls. */
const SENTENCE = 100

function fit(model: Model, width: number): { columns: Column[]; wide: boolean } {
  const needs = model.columns.map((c, i) => {
    const cells = model.rows.slice(0, 60).map(row => needOf(row[i])), head = textWidth(c.label, CAPTION.size, 500)
    const body = Math.max(0, ...cells.map(cell => cell.want)), word = Math.max(longestWord(c.label, CAPTION.size, 500), ...cells.map(cell => cell.least))
    const round = (w: number) => Math.ceil(w * 1.06) + 2
    // A heading wraps before a figure does.
    if (c.numeric) return { numeric: true, want: Math.min(round(Math.max(head, body)), Math.max(160, round(body))), least: round(Math.max(word, body)) }
    const want = Math.min(round(Math.max(head, body)), 360)
    return { numeric: false, want, least: Math.min(want, Math.max(round(Math.min(word, 160)), want > 200 ? SENTENCE : want * 0.55)) }
  })
  const { widths, gaps, scrolls } = fitTable(needs, width)
  return { wide: scrolls && width > 0, columns: model.columns.map((c, i) => ({ ...c, width: widths[i]!, gap: gaps[i]! })) }
}

function HeaderText({ column }: { column: Column }) {
  const t = useTheme()
  return <Words column={column} role="columnheader" style={{ color: t.textSecondary, fontSize: CAPTION.size, lineHeight: CAPTION.lineHeight, fontWeight: 500 }}>{column.label}</Words>
}
/** A cell of text. Words are the cell themselves (a box around each is laid out and painted every frame); a figure stands at the
 *  end of one, because a selection is drawn from the left of its text whatever `textAlign` says. */
function Words({ column, role, style, children }: { column: Column; role: 'cell' | 'columnheader'; style: StyleDesc; children: string }) {
  if (!column.numeric) return <text role={role} style={{ ...style, fontFamily: UI_FONT, width: column.width, marginLeft: column.gap, flexShrink: 0, minWidth: 0 }}>{children}</text>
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
  return <div role="row" style={{ display: 'flex', flexDirection: 'row', paddingTop: header ? 0 : 10, paddingBottom: header ? 8 : 10, alignItems: header ? 'flex-end' : 'flex-start', ...(last ? {} : { borderBottomWidth: 1, borderColor: hairline(t) }) }}>{children}</div>
}
function Box({ children, column, role = 'cell', badge = false }: { children: ReactNode; column: Column; role?: 'cell' | 'columnheader'; badge?: boolean }) {
  return <div role={role} style={{ display: 'flex', flexDirection: 'column', width: column.width, marginLeft: column.gap, flexShrink: 0, minWidth: 0, alignItems: column.numeric ? 'flex-end' : 'stretch', ...(badge ? BORROW : {}) }}>{children}</div>
}
