// Data: Stat, List/Item, Progress, Meter, Timeline/Event, Steps/Step. (`Table` is in `table.tsx`, `Image` in `gallery.tsx`.)
import { useContext, useMemo, type ReactNode } from 'react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { uiLevelText } from '../../../../../packages/kybern-client/src/ui/catalog.ts'
import type { UiElement, UiJson, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Button } from '../../kit/Button.tsx'
import { DURATION, EASE } from '../../motion/kit.tsx'
import { MeterFill } from '../../motion/Meter.tsx'
import { PATCHED_NATIVE } from '../../native/local-build.ts'
import { alpha } from '../../transcript/kit.tsx'
import { ink, Label, REDUCED_MOTION, useTheme } from '../../ui.tsx'
import { CAPTION, GAP, HEADING, UI_FONT, useKept, useUi, VALUE, VALUE_LINE } from './context.tsx'
import { Figures, splitUnit } from './figures.tsx'
import { FIGURE_SIZES, longestWord, measureOf, TILE, TILE_GAP } from './fit.ts'
import { Flow } from './flow.tsx'
import { PROJECT, ProjectRows, type GroupRow } from './groups.tsx'
import { FigureSet, IconTile } from './layout.tsx'
import { iconSource, Line } from './text.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, display, json, num, oneOf, str, textOf } from './props.ts'
import { INKS, inkColor, textColor, type UiInk } from './tones.ts'
import { Available, textWidth, useAvailable, useMeasuredWidth } from './width.tsx'

export function Stat({ node }: { node: UiElement }) {
  const t = useTheme()
  const label = str(node.props, 'label') ?? str(node.props, 'title')
  const value = display(json(node.props, 'value') ?? (textOf(node.children).trim() || undefined))
  const hint = str(node.props, 'hint')
  const parts = splitUnit(value)
  const set = useContext(FigureSet), width = useAvailable()
  const row = set?.shape === 'rows'
  const delta = deltaOf(json(node.props, 'delta'))
  const better = oneOf(node.props, 'better', ['up', 'down', 'none'], 'up')
  const good = delta && delta.sign !== 0 && better !== 'none' ? (delta.sign > 0) === (better === 'up') : null
  // A value wider than its column steps down before a word of it breaks.
  const size = set?.size ?? (width > 0 && longestWord(parts?.[0] ?? value, VALUE.size, VALUE.weight) > width ? FIGURE_SIZES.row : VALUE.size)
  const figure = <text style={{ color: t.text, fontSize: size, lineHeight: VALUE_LINE[size], fontWeight: VALUE.weight, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0 }}>{parts ? parts[0] : value || '—'}</text>
  // Boxes only around what stands side by side: each is laid out and painted on every frame the reply is drawn.
  const measure = parts ? <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 4, minWidth: 0 }}>
    {figure}
    <text style={{ color: t.textSecondary, fontSize: size > 17 ? 14 : 13, lineHeight: 20, fontWeight: 500, fontFamily: UI_FONT, userSelect: 'text', flexShrink: 0 }}>{parts[1]}</text>
  </div> : figure
  const pill = delta && <Delta text={delta.text} good={good} />
  const under = hint && <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight} style={{ whiteSpace: 'normal', marginTop: row ? 1 : 2, maxWidth: measureOf(hint, CAPTION.size) }}>{hint}</Label>
  // In a column of its own a figure is a row: what it is leads, how much trails, and the figures stand in one line down the edge.
  if (row) return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 16, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
      {label && <Label color={t.textSecondary} size={13} lineHeight={18} weight={500} style={{ whiteSpace: 'normal' }}>{label}</Label>}
      {under}
    </div>
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>{pill}{measure}</div>
  </div>
  const lines = set?.labelLines ?? 1
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {label && lines === 1 ? <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight} weight={500} style={{ whiteSpace: 'normal', marginBottom: 1 }}>{label}</Label> : lines > 1 && <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', minWidth: 0, marginBottom: 1, minHeight: lines * CAPTION.lineHeight }}><Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight} weight={500} style={{ whiteSpace: 'normal' }}>{label ?? ''}</Label></div>}
    {pill && !set?.under ? <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', columnGap: 8, rowGap: 4, flexWrap: 'wrap' }}>{measure}{pill}</div> : measure}
    {pill && set?.under && <div style={{ display: 'flex', flexDirection: 'row', marginTop: 4 }}>{pill}</div>}
    {under}
  </div>
}

/** A change, as a small pill in the colour of what it means. */
function Delta({ text, good }: { text: string; good: boolean | null }) {
  const t = useTheme()
  const color = good === null ? t.textSecondary : textColor(t, good ? 'success' : 'danger')
  return <div style={{ display: 'flex', alignItems: 'center', height: 20, paddingLeft: 7, paddingRight: 7, borderRadius: 10, backgroundColor: good === null ? ink(t, 0.06) : alpha(color, t.variant === 'dark' ? 0.16 : 0.1) }}>
    <Label color={color} size={12} lineHeight={16} weight={500} style={{ whiteSpace: 'nowrap' }}>{text}</Label>
  </div>
}

/** A delta as written: numbers get a sign and a true minus; strings keep their own sign. */
export function deltaOf(value: UiJson | undefined): { text: string; sign: number } | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value * 100) / 100
    return { text: rounded > 0 ? `+${display(rounded)}` : rounded < 0 ? `−${display(Math.abs(rounded))}` : '0', sign: Math.sign(rounded) }
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim().replace(/^-/, '−')
    return { text, sign: /^[−-]/.test(text) ? -1 : /^\+/.test(text) || /^[0-9]/.test(text) && Number.parseFloat(text) > 0 ? 1 : 0 }
  }
  return null
}

const isRow = (node: UiNode): boolean => node.kind === 'element' && PROJECT.has(node.type)
const blank = (node: UiNode) => node.kind === 'text' && !node.text.trim()
/** Parts with an edge of their own: a bullet beside one floats, so their list has none. */
const EDGED = new Set(['Card', 'Callout', 'Code', 'Table', 'Chart', 'Drawing', 'Choice', 'Image', 'Gallery', 'QrCode', 'Details', 'Steps'])

/** Items one under another. Items that lead with a project reference are that reference with a remark: rows of one surface. */
export function List({ node }: { node: UiElement }) {
  const t = useTheme()
  const width = useAvailable()
  const ordered = bool(node.props, 'ordered')
  const items = useMemo(() => node.children.filter(c => !blank(c)), [node.children])
  const rows = useMemo(() => {
    const out = items.map((item): GroupRow | null => {
      if (isRow(item)) return { node: item as UiElement }
      const [lead, ...rest] = item.kind === 'element' && item.type === 'Item' ? item.children.filter(c => !blank(c)) : []
      return lead && isRow(lead) && !rest.some(isRow) ? { node: lead as UiElement, note: rest } : null
    })
    return out.length && out.every(r => r !== null) ? (out as GroupRow[]) : null
  }, [items])
  if (rows) return <ProjectRows testId={`ui-${node.id}`} rows={rows} />
  const iconOf = (item: UiNode) => (item.kind === 'element' && item.type === 'Item' ? iconSource(str(item.props, 'icon')) : undefined)
  const pictured = !ordered && items.some(iconOf)
  const marker = pictured ? TILE + TILE_GAP : ordered ? 30 : 18
  const edged = (item: UiNode) => { const lead = item.kind === 'element' && item.type === 'Item' ? item.children.find(c => !blank(c)) : item; return !!lead && lead.kind === 'element' && (EDGED.has(lead.type) || PROJECT.has(lead.type)) }
  const plain = items.every(edged)
  return <div testId={`ui-${node.id}`} role="list" style={{ display: 'flex', flexDirection: 'column', gap: plain ? 12 : pictured ? 12 : ordered ? 8 : 6, minWidth: 0 }}>
    {items.map((item, i) => <div key={item.id} role="listitem" style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', minWidth: 0 }}>
      {!plain && <div style={{ width: marker, flexShrink: 0, display: 'flex', flexDirection: 'row', paddingTop: ordered || iconOf(item) ? 0 : 9 }}>
        {ordered ? <Count n={i + 1} /> : iconOf(item) ? <IconTile icon={iconOf(item)!} name={str((item as UiElement).props, 'icon')} tone="neutral" /> : edged(item) ? null : <div style={{ width: 4, height: 4, marginLeft: 3, borderRadius: 2, backgroundColor: t.textSecondary }} />}
      </div>}
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, ...(iconOf(item) ? { paddingTop: 3 } : {}) }}>
        <Available width={plain ? width : width - marker}>{item.kind === 'element' && item.type === 'Item' ? <Item node={item} /> : <UiNodeView node={item} />}</Available>
      </div>
    </div>)}
  </div>
}

/** An ordered item's number, in a disc as high as its first line. */
function Count({ n }: { n: number }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 20, minWidth: 20, paddingLeft: n > 9 ? 5 : 0, paddingRight: n > 9 ? 5 : 0, marginTop: 1, borderRadius: 10, backgroundColor: ink(t, t.variant === 'dark' ? 0.09 : 0.06) }}>
    <Label color={t.textSecondary} size={11} lineHeight={14} weight={600}>{`${n}`}</Label>
  </div>
}

export function Item({ node }: { node: UiElement }) {
  const t = useTheme()
  const title = str(node.props, 'title')
  const detail = str(node.props, 'detail')
  const more = node.children.some(c => !blank(c))
  const width = useAvailable()
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {title && <Line text={title} width={width} color={t.text} size={14} lineHeight={22} weight={600} style={{ maxWidth: measureOf(title, 14, 600) }} />}
    {detail && <Line text={detail} width={width} color={t.textSecondary} size={13} lineHeight={19} weight={400} style={{ maxWidth: measureOf(detail, 13), ...(title ? { marginTop: 1 } : {}) }} />}
    {more && <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(title || detail ? { marginTop: 6 } : {}) }}><Flow nodes={node.children} /></div>}
  </div>
}

/** A bar that fills by sliding, never by layout (`motion/Meter.tsx`): it retargets from where it is. */
function Bar({ ratio, color, height = 6 }: { ratio: number; color: string; height?: number }) {
  const t = useTheme()
  const [ref, width] = useMeasuredWidth()
  return <div ref={ref} style={{ display: 'flex', height, borderRadius: height / 2, overflow: 'hidden', backgroundColor: color === t.text ? ink(t, 0.1) : alpha(color, t.variant === 'dark' ? 0.2 : 0.14) }}>
    <MeterFill value={ratio} length={width} thickness={height} radius={height / 2} color={color} />
  </div>
}

/** A label and its figure on one line over the bar they describe. */
function Measured({ label, value, children, testId, role, now, max }: { label?: string; value?: string; children: ReactNode; testId: string; role: string; now: number; max: number }) {
  const t = useTheme()
  return <div testId={testId} role={role} aria-label={label} aria-valuenow={now} aria-valuemax={max} style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
    {(label || value) && <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ whiteSpace: 'normal', flexShrink: 1, minWidth: 0 }}>{label ?? ''}</Label>
      {value && <Figures text={value} color={t.textSecondary} size={13} lineHeight={18} />}
    </div>}
    {children}
  </div>
}

export function Progress({ node }: { node: UiElement }) {
  const t = useTheme()
  const max = num(node.props, 'max', 100) || 100
  const value = num(node.props, 'value', 0)
  const label = str(node.props, 'label')
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
  const ratio = Math.max(0, Math.min(1, value / max))
  const shown = label && uiLevelText(value, max, { label })
  return <Measured testId={`ui-${node.id}`} role="progressbar" now={value} max={max} label={label} {...(shown ? { value: shown } : {})}>
    <Bar ratio={ratio} color={inkColor(t, tone)} />
  </Measured>
}

/** A value on a scale (`min`–`max`), with its formatted value beside the label. `low`/`high` turn it amber/red past them. */
export function Meter({ node }: { node: UiElement }) {
  const t = useTheme()
  const min = num(node.props, 'min', 0), max = num(node.props, 'max', 100)
  const value = num(node.props, 'value', min)
  const high = num(node.props, 'high'), low = num(node.props, 'low')
  const asked = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
  const tone: UiInk = high !== undefined && value >= high ? 'danger' : low !== undefined && value >= low ? 'warning' : asked
  const label = str(node.props, 'label')
  const shown = label && uiLevelText(value, max, { min, label })
  return <Measured testId={`ui-${node.id}`} role="meter" now={value} max={max} label={label} {...(shown ? { value: shown } : {})}>
    <Bar ratio={(value - min) / ((max - min) || 1)} color={inkColor(t, tone)} />
  </Measured>
}

export function Timeline({ node }: { node: UiElement }) {
  const events = node.children.filter((c): c is UiElement => c.kind === 'element')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {events.map((event, i) => <TimelineEvent key={event.id} node={event} last={i === events.length - 1} />)}
  </div>
}

function TimelineEvent({ node, last }: { node: UiElement; last: boolean }) {
  const t = useTheme()
  const width = useAvailable()
  if (node.type !== 'Event') return <UiNodeView node={node} />
  const title = str(node.props, 'title')
  const time = str(node.props, 'time') ?? str(node.props, 'date')
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'neutral')
  return <div style={{ display: 'flex', flexDirection: 'row', gap: 12, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 10, flexShrink: 0 }}>
      <div style={{ width: 9, height: 9, borderRadius: 5, marginTop: 7, flexShrink: 0, backgroundColor: inkColor(t, tone) }} />
      {!last && <div style={{ width: 1.5, flexGrow: 1, marginTop: 5, marginBottom: -2, borderRadius: 1, backgroundColor: ink(t, 0.12) }} />}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0, paddingBottom: last ? 0 : 14 }}>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        {title && <text style={{ color: t.text, fontSize: 14, lineHeight: 22, fontWeight: 500, fontFamily: UI_FONT, userSelect: 'text' }}>{title}</text>}
        {time && <Label color={t.textSecondary} size={12}>{time}</Label>}
      </div>
      <UiChildren nodes={node.children} />
    </div>
  </div>
}

/**
 * One step at a time. The open step is the reader's (local to the node), starting at `current`. Back and Next stand beside the
 * title, above the content: steps differ in height, and a button under them would move away between two clicks.
 */
export function Steps({ node }: { node: UiElement }) {
  const t = useTheme()
  const { interactive } = useUi()
  const width = useAvailable()
  const steps = node.children.filter((c): c is UiElement => c.kind === 'element' && c.type === 'Step')
  const [index, setIndex] = useKept(`${node.id}:step`, () => Math.max(0, Math.round(num(node.props, 'current', 0))))
  if (!steps.length) return <UiChildren nodes={node.children} />
  const at = Math.min(index, steps.length - 1)
  const step = steps[at]!
  // "1. Prepare" under "Step 1 of 9" would count twice.
  const named = (i: number) => str(steps[i]!.props, 'title', '').replace(/^(\d+)[.):]\s+(?=\S)/, (own, n: string) => (Number(n) === i + 1 ? '' : own))
  const title = named(at) || `Step ${at + 1}`
  const beside = steps.length < 2 || steps.every((_, i) => textWidth(named(i), HEADING[2].size, 600) * 1.04 <= width - STEP_BUTTONS)
  const heading = <Line text={title} width={width} color={t.text} {...HEADING[2]} />
  const go = (to: number) => { if (interactive) setIndex(Math.max(0, Math.min(steps.length - 1, to))) }
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', gap: 4 }}>
      {/* A thin line with a hand-sized target: press a segment to jump to its step. */}
      {steps.map((s, i) => <div key={s.id} testId={`ui-${node.id}-step-${i}`} role="button" aria-label={`Step ${i + 1}: ${named(i)}`} onClick={() => go(i)}
        style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', flexGrow: 1, flexBasis: 0, minWidth: 0, height: 16, marginTop: -6, cursor: 'pointer' }}>
        <div style={{ height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: ink(t, t.variant === 'dark' ? 0.12 : 0.08) }}>
          <div paintTransform={fillTransform(i <= at)} style={{ height: 4, borderRadius: 2, backgroundColor: t.text, ...(PATCHED_NATIVE || i <= at ? {} : { opacity: 0 }) }} />
        </div>
      </div>)}
    </div>
    {/* Every title beside the buttons, or every one under them: the buttons are in one place whatever step is open. */}
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: beside ? 'flex-end' : 'center', gap: 12, marginTop: 8 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
        <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight}>{`Step ${at + 1} of ${steps.length}`}</Label>
        {beside && heading}
      </div>
      {steps.length > 1 && <div role="group" aria-label="Steps" style={{ display: 'flex', flexDirection: 'row', gap: 4, flexShrink: 0 }}
        onKeyDown={e => { const by = e.key === 'right' ? 1 : e.key === 'left' ? -1 : 0; if (by) { e.preventDefault?.(); go(at + by) } }}>
        <Button variant="ghost" disabled={at === 0} testId={`ui-${node.id}-back`} onClick={() => go(at - 1)}>Back</Button>
        <Button variant="primary" disabled={at === steps.length - 1} testId={`ui-${node.id}-next`} onClick={() => go(at + 1)}>Next</Button>
      </div>}
    </div>
    {!beside && <div style={{ display: 'flex', flexDirection: 'column', marginTop: 4 }}>{heading}</div>}
    <div style={{ display: 'flex', flexDirection: 'column', marginTop: 14, minWidth: 0 }}><Flow key={step.id} nodes={step.children} /></div>
  </div>
}
/** Back and Next, and the space before them. */
const STEP_BUTTONS = 128
/** A segment fills from its leading end; going back empties it the same way. Reduce Motion swaps it. */
function fillTransform(full: boolean): PaintTransformProps | undefined {
  if (!PATCHED_NATIVE) return undefined
  return { initial: false, animate: { scaleX: full ? 1 : 0.001, opacity: full ? 1 : 0 }, origin: [0, 0.5], transition: { duration: REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.out] } }
}
export const Step = ({ node }: { node: UiElement }) => <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Flow nodes={node.children} /></div>

/** `Row` and `Cell` outside a `Table` draw their content. */
export const RowElement = ({ node }: { node: UiElement }) => <div style={{ display: 'flex', flexDirection: 'row', gap: GAP.md }}><UiChildren nodes={node.children} /></div>

/** Plain nodes in a block's text fallback (copy, notifications). */
export const nodeText = (nodes: readonly UiNode[]): string => nodes.map(n => n.kind === 'text' ? n.text : n.kind === 'element' ? nodeText(n.children) : '').join('')
