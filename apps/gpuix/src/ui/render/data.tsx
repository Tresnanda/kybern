// Data: Stat, Table (Row/Cell), List/Item, Progress, Meter, Timeline/Event, Steps/Step, Image.
import { useState } from 'react'
import type { UiElement, UiJson, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Button } from '../../kit/Button.tsx'
import { alpha } from '../../transcript/kit.tsx'
import { ThreadImage } from '../../transcript/ThreadImage.tsx'
import { ink, Label, useTheme } from '../../ui.tsx'
import { GAP, TEXT_SIZE, UI_FONT, useUi } from './context.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, display, json, num, oneOf, onlyText, str, textOf, type Row } from './props.ts'
import { INKS, inkColor, TONES, type UiInk, type UiTone } from './tones.ts'

export const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

export function Stat({ node }: { node: UiElement }) {
  const t = useTheme()
  const label = str(node.props, 'label') ?? str(node.props, 'title')
  const value = display(json(node.props, 'value') ?? (textOf(node.children).trim() || undefined))
  const hint = str(node.props, 'hint')
  const delta = deltaOf(json(node.props, 'delta'))
  const better = oneOf(node.props, 'better', ['up', 'down', 'none'], 'up')
  const good = delta && delta.sign !== 0 && better !== 'none' ? (delta.sign > 0) === (better === 'up') : null
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
    {label && <Label color={t.textSecondary} size={12} lineHeight={17} weight={500} truncate>{label}</Label>}
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
      <text style={{ color: t.text, fontSize: 22, lineHeight: 28, fontWeight: 600, fontFamily: UI_FONT, userSelect: 'text', ...(TABULAR as object) }}>{value || '—'}</text>
      {delta && <Label color={good === null ? t.textSecondary : good ? t.green : t.red} size={13} weight={500} style={TABULAR}>{delta.text}</Label>}
    </div>
    {hint && <Label color={t.textTertiary} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{hint}</Label>}
  </div>
}

/** A delta as written: numbers get a sign and a true minus; strings keep their own sign. */
export function deltaOf(value: UiJson | undefined): { text: string; sign: number } | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value * 100) / 100
    return { text: rounded > 0 ? `+${rounded}` : rounded < 0 ? `−${Math.abs(rounded)}` : '0', sign: Math.sign(rounded) }
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim().replace(/^-/, '−')
    return { text, sign: /^[−-]/.test(text) ? -1 : /^\+/.test(text) || /^[0-9]/.test(text) && Number.parseFloat(text) > 0 ? 1 : 0 }
  }
  return null
}

type Column = { key: string; label: string; align: 'start' | 'end' }

export function Table({ node }: { node: UiElement }) {
  const t = useTheme()
  const childRows = node.children.filter((child): child is UiElement => child.kind === 'element' && child.type === 'Row')
  if (childRows.length) return <ChildTable node={node} rows={childRows} />
  const raw = json(node.props, 'rows')
  const data = Array.isArray(raw) ? raw : []
  const columns = columnsOf(json(node.props, 'columns'), data)
  const cell = (row: UiJson, column: Column, i: number): UiJson | undefined =>
    Array.isArray(row) ? row[i] : row && typeof row === 'object' ? (row as Row)[column.key] : undefined
  // A column whose values are all numbers aligns right, with tabular figures.
  for (const [i, column] of columns.entries()) {
    const values = data.map(row => cell(row, column, i)).filter(v => v !== undefined && v !== null && v !== '')
    if (values.length && values.every(v => typeof v === 'number')) column.align = 'end'
  }
  return <TableFrame testId={`ui-${node.id}`}>
    <TableRow header>{columns.map(c => <TableCell key={c.key} align={c.align} header><Label color={t.textSecondary} size={12} weight={500} truncate>{c.label}</Label></TableCell>)}</TableRow>
    {data.map((row, r) => <TableRow key={r}>{columns.map((c, i) => <TableCell key={c.key} align={c.align}><CellText value={cell(row, c, i)} numeric={c.align === 'end'} /></TableCell>)}</TableRow>)}
  </TableFrame>
}

function columnsOf(value: UiJson | undefined, data: UiJson[]): Column[] {
  if (Array.isArray(value)) {
    return value.flatMap((c, i): Column[] => typeof c === 'string' ? [{ key: c, label: c, align: 'start' }]
      : c && typeof c === 'object' && !Array.isArray(c) ? [{ key: typeof c.key === 'string' ? c.key : String(i), label: typeof c.label === 'string' ? c.label : typeof c.key === 'string' ? c.key : '', align: c.align === 'end' || c.align === 'right' ? 'end' : 'start' }]
      : [])
  }
  const first = data.find(row => row && typeof row === 'object' && !Array.isArray(row)) as Row | undefined
  return first ? Object.keys(first).map(key => ({ key, label: key, align: 'start' })) : []
}

function CellText({ value, numeric }: { value: UiJson | undefined; numeric: boolean }) {
  const t = useTheme()
  return <text style={{ color: t.text, fontSize: 13, lineHeight: 19, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0, ...(numeric ? { textAlign: 'right', ...(TABULAR as object) } : {}) }}>{display(value)}</text>
}

function ChildTable({ node, rows }: { node: UiElement; rows: UiElement[] }) {
  const t = useTheme()
  const header = bool(rows[0]!.props, 'header')
  return <TableFrame testId={`ui-${node.id}`}>
    {rows.map((row, r) => {
      const head = r === 0 && header
      const cells = row.children.filter((c): c is UiElement => c.kind === 'element')
      return <TableRow key={row.id} header={head}>{cells.map(cell => {
        const align = oneOf(cell.props, 'align', ['start', 'end', 'right', 'left'], 'start')
        const end = align === 'end' || align === 'right'
        return <TableCell key={cell.id} align={end ? 'end' : 'start'} header={head}>
          {head ? <Label color={t.textSecondary} size={12} weight={500} truncate>{textOf(cell.children).trim()}</Label>
            : onlyText(cell.children) ? <CellText value={textOf(cell.children).trim()} numeric={end} /> : <UiChildren nodes={cell.children} />}
        </TableCell>
      })}</TableRow>
    })}
  </TableFrame>
}

function TableFrame({ children, testId }: { children: React.ReactNode; testId: string }) {
  return <div testId={testId} role="table" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{children}</div>
}
function TableRow({ children, header = false }: { children: React.ReactNode; header?: boolean }) {
  const t = useTheme()
  return <div role="row" style={{ display: 'flex', flexDirection: 'row', gap: GAP.md, paddingTop: header ? 0 : 7, paddingBottom: header ? 6 : 7, borderBottomWidth: 1, borderColor: header ? t.border : t.surfaceDivider, alignItems: 'center' }}>{children}</div>
}
function TableCell({ children, align, header = false }: { children: React.ReactNode; align: 'start' | 'end'; header?: boolean }) {
  return <div role={header ? 'columnheader' : 'cell'} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, alignItems: align === 'end' ? 'flex-end' : 'flex-start' }}>{children}</div>
}
/** `Row` and `Cell` outside a `Table` draw their content. */
export const RowElement = ({ node }: { node: UiElement }) => <div style={{ display: 'flex', flexDirection: 'row', gap: GAP.md }}><UiChildren nodes={node.children} /></div>

export function List({ node }: { node: UiElement }) {
  const t = useTheme()
  const ordered = bool(node.props, 'ordered')
  const items = node.children.filter(c => c.kind !== 'text' || c.text.trim())
  return <div testId={`ui-${node.id}`} role="list" style={{ display: 'flex', flexDirection: 'column', gap: GAP.xs, minWidth: 0 }}>
    {items.map((item, i) => <div key={item.id} role="listitem" style={{ display: 'flex', flexDirection: 'row', gap: 8, alignItems: 'flex-start', minWidth: 0 }}>
      <div style={{ width: ordered ? 18 : 14, flexShrink: 0, display: 'flex', flexDirection: 'row', justifyContent: ordered ? 'flex-end' : 'center', paddingTop: ordered ? 0 : 9 }}>
        {ordered ? <Label color={t.textSecondary} size={14} lineHeight={22} style={TABULAR}>{`${i + 1}.`}</Label> : <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: t.textSecondary }} />}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{item.kind === 'element' && item.type === 'Item' ? <Item node={item} /> : <UiNodeView node={item} />}</div>
    </div>)}
  </div>
}

export function Item({ node }: { node: UiElement }) {
  const t = useTheme()
  const title = str(node.props, 'title')
  const detail = str(node.props, 'detail')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
    {title && <text style={{ color: t.text, fontSize: 14, lineHeight: 22, fontWeight: 500, fontFamily: UI_FONT, userSelect: 'text' }}>{title}</text>}
    {onlyText(node.children) ? (textOf(node.children).trim() && <text style={{ color: title ? t.textSecondary : t.text, fontSize: 14, lineHeight: 22, fontFamily: UI_FONT, userSelect: 'text' }}>{textOf(node.children).trim()}</text>) : <UiChildren nodes={node.children} />}
    {detail && <Label color={t.textSecondary} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{detail}</Label>}
  </div>
}

function Bar({ ratio, color, height = 6 }: { ratio: number; color: string; height?: number }) {
  const t = useTheme()
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  return <div style={{ display: 'flex', flexDirection: 'row', height, borderRadius: height / 2, backgroundColor: ink(t, 0.08), overflow: 'hidden' }}>
    <div style={{ width: `${clamped * 100}%` as never, height, borderRadius: height / 2, backgroundColor: color }} />
  </div>
}

export function Progress({ node }: { node: UiElement }) {
  const t = useTheme()
  const max = num(node.props, 'max', 100) || 100
  const value = num(node.props, 'value', 0)
  const label = str(node.props, 'label')
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'accent')
  const ratio = value / max
  return <div testId={`ui-${node.id}`} role="progressbar" aria-valuenow={value} aria-valuemax={max} style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    {label && <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
      <Label color={t.text} size={13} truncate>{label}</Label>
      <Label color={t.textSecondary} size={13} style={TABULAR}>{`${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`}</Label>
    </div>}
    <Bar ratio={ratio} color={inkColor(t, tone)} />
  </div>
}

/** A value on a scale (`min`–`max`), with its formatted value beside the label. `low`/`high` turn it amber/red past them. */
export function Meter({ node }: { node: UiElement }) {
  const t = useTheme()
  const min = num(node.props, 'min', 0), max = num(node.props, 'max', 100)
  const value = num(node.props, 'value', min)
  const high = num(node.props, 'high'), low = num(node.props, 'low')
  const asked = oneOf<UiInk>(node.props, 'tone', INKS, 'accent')
  const tone: UiInk = high !== undefined && value >= high ? 'danger' : low !== undefined && value >= low ? 'warning' : asked
  const label = str(node.props, 'label')
  const shown = str(node.props, 'valueLabel') ?? display(value)
  return <div testId={`ui-${node.id}`} role="meter" style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    {label && <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
      <Label color={t.text} size={13} truncate>{label}</Label>
      <Label color={t.textSecondary} size={13} style={TABULAR}>{shown}</Label>
    </div>}
    <Bar ratio={(value - min) / ((max - min) || 1)} color={inkColor(t, tone)} />
  </div>
}

export function Timeline({ node }: { node: UiElement }) {
  const events = node.children.filter((c): c is UiElement => c.kind === 'element')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {events.map((event, i) => <TimelineEvent key={event.id} node={event} last={i === events.length - 1} />)}
  </div>
}

function TimelineEvent({ node, last }: { node: UiElement; last: boolean }) {
  const t = useTheme()
  if (node.type !== 'Event') return <UiNodeView node={node} />
  const title = str(node.props, 'title')
  const time = str(node.props, 'time') ?? str(node.props, 'date')
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'faint')
  return <div style={{ display: 'flex', flexDirection: 'row', gap: 12, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 10, flexShrink: 0 }}>
      <div style={{ width: 9, height: 9, borderRadius: 5, marginTop: 7, flexShrink: 0, backgroundColor: inkColor(t, tone) }} />
      {!last && <div style={{ width: 1.5, flexGrow: 1, marginTop: 4, backgroundColor: t.border }} />}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0, paddingBottom: last ? 0 : GAP.md }}>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        {title && <text style={{ color: t.text, fontSize: 14, lineHeight: 22, fontWeight: 500, fontFamily: UI_FONT, userSelect: 'text' }}>{title}</text>}
        {time && <Label color={t.textTertiary} size={12} style={TABULAR}>{time}</Label>}
      </div>
      <UiChildren nodes={node.children} />
    </div>
  </div>
}

/** One step at a time with Back and Next. The open step is the reader's (local to the node), starting at `current`. */
export function Steps({ node }: { node: UiElement }) {
  const t = useTheme()
  const { interactive } = useUi()
  const steps = node.children.filter((c): c is UiElement => c.kind === 'element' && c.type === 'Step')
  const [index, setIndex] = useState(() => Math.max(0, Math.round(num(node.props, 'current', 0))))
  if (!steps.length) return <UiChildren nodes={node.children} />
  const at = Math.min(index, steps.length - 1)
  const step = steps[at]!
  const title = str(step.props, 'title', `Step ${at + 1}`)
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: GAP.md, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', gap: 4 }} aria-hidden>
      {steps.map((s, i) => <div key={s.id} style={{ flexGrow: 1, flexBasis: 0, height: 3, borderRadius: 2, backgroundColor: i <= at ? t.link : ink(t, 0.1) }} />)}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Label color={t.textTertiary} size={12} style={TABULAR}>{`${at + 1} of ${steps.length}`}</Label>
      <text style={{ color: t.text, fontSize: 16, lineHeight: 23, fontWeight: 600, fontFamily: UI_FONT, userSelect: 'text' }}>{title}</text>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: GAP.md, minWidth: 0 }}><UiChildren nodes={step.children} /></div>
    <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
      <Button variant="ghost" size="sm" disabled={at === 0} testId={`ui-${node.id}-back`} onClick={() => interactive && setIndex(at - 1)}>Back</Button>
      {at < steps.length - 1 && <Button variant="secondary" size="sm" testId={`ui-${node.id}-next`} onClick={() => interactive && setIndex(at + 1)}>Next</Button>}
    </div>
  </div>
}
export const Step = ({ node }: { node: UiElement }) => <div style={{ display: 'flex', flexDirection: 'column', gap: GAP.md }}><UiChildren nodes={node.children} /></div>

export function Image({ node }: { node: UiElement }) {
  const t = useTheme()
  const { threadId } = useUi()
  const src = str(node.props, 'src')
  const alt = str(node.props, 'alt', '')
  // `height`: the tallest it draws (16–640), as wide as the block allows; without it, the transcript's 280-wide image.
  const height = num(node.props, 'height')
  if (!src || !(/^https:\/\//.test(src) || !/^[a-z]+:/i.test(src))) return <Label color={t.textSecondary} size={13}>{alt || 'Image'}</Label>
  return <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0, borderRadius: 8, overflow: 'hidden', alignSelf: 'flex-start', backgroundColor: alpha(t.text, 0.03) }}>
    <ThreadImage threadId={threadId} source={src} alt={alt} {...(height ? { box: { maxHeight: height, maxWidth: 560 } } : {})} />
  </div>
}

/** Plain nodes in a block's text fallback (copy, notifications). */
export const nodeText = (nodes: readonly UiNode[]): string => nodes.map(n => n.kind === 'text' ? n.text : n.kind === 'element' ? nodeText(n.children) : '').join('')
