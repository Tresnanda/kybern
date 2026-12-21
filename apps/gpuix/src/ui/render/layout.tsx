// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab, Details. Spacing is the kit's 4 pt words (`GAP`), never pixels.
import { useState, type ReactNode } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Card as KitCard } from '../../kit/Card.tsx'
import { Segmented } from '../../kit/Segmented.tsx'
import { Collapse } from '../../motion/kit.tsx'
import { Chevron } from '../../motion/Chevron.tsx'
import { useBoxWidth } from '../../usage/useBoxWidth.ts'
import { Label, useTheme } from '../../ui.tsx'
import { GAP, GAP_WORDS, UI_FONT, type GapWord } from './context.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, num, oneOf, str } from './props.ts'
import { TONES, type UiTone } from './tones.ts'

const ALIGN = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', baseline: 'baseline' } as const
const JUSTIFY = { start: 'flex-start', center: 'center', end: 'flex-end', between: 'space-between', around: 'space-around' } as const
const gapOf = (node: UiElement, fallback: GapWord) => GAP[oneOf(node.props, 'gap', GAP_WORDS, fallback)]

export function Stack({ node }: { node: UiElement }) {
  const row = oneOf(node.props, 'direction', ['column', 'row'], 'column') === 'row'
  const align = ALIGN[oneOf(node.props, 'align', Object.keys(ALIGN) as (keyof typeof ALIGN)[], row ? 'start' : 'stretch')]
  const justify = JUSTIFY[oneOf(node.props, 'justify', Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], 'start')]
  const wrap = bool(node.props, 'wrap', row)
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: row ? 'row' : 'column', gap: gapOf(node, 'md'), alignItems: align, justifyContent: justify, ...(wrap ? { flexWrap: 'wrap' } : {}), minWidth: 0 }}>
    {row ? <RowChildren nodes={node.children} /> : <UiChildren nodes={node.children} />}
  </div>
}

/** In a row, each child shares the width (a `Stat` beside a `Stat`), but never squeezes below its content. */
function RowChildren({ nodes }: { nodes: readonly UiNode[] }) {
  return <>{nodes.map(node => node.kind === 'text' && !node.text.trim() ? null
    : <div key={node.id} style={{ display: 'flex', flexDirection: 'column', flexGrow: grows(node) ? 1 : 0, flexShrink: 1, ...(grows(node) ? { flexBasis: 0 } : {}), minWidth: 0 }}><UiNodeView node={node} /></div>)}</>
}
const FIXED = new Set(['Button', 'Badge', 'Icon', 'Kbd', 'Switch', 'Checkbox', 'Spacer', 'Segmented', 'Select', 'NumberField'])
const grows = (node: UiNode) => node.kind === 'element' && !FIXED.has(node.type)

/** Width classes for `Grid min`: the narrowest a cell may get before the grid drops a column. */
const MIN = { xs: 96, sm: 140, md: 200, lg: 280, xl: 360 } as const

export function Grid({ node }: { node: UiElement }) {
  const [ref, width] = useBoxWidth()
  const gap = gapOf(node, 'md')
  const cells = node.children.filter(child => child.kind !== 'text' || child.text.trim())
  const minWord = oneOf(node.props, 'min', Object.keys(MIN) as (keyof typeof MIN)[], 'sm')
  const fromMin = width > 0 ? Math.max(1, Math.floor((width + gap) / (MIN[minWord] + gap))) : 2
  const asked = num(node.props, 'columns')
  // Asked-for columns still drop when cells would get narrower than the smallest class.
  const columns = Math.max(1, Math.min(cells.length || 1, asked ? Math.min(Math.round(asked), width > 0 ? Math.max(1, Math.floor((width + gap) / (MIN.xs + gap))) : asked) : fromMin))
  const rows: UiNode[][] = []
  for (let i = 0; i < cells.length; i += columns) rows.push(cells.slice(i, i + columns))
  return <div ref={ref} testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap, minWidth: 0 }}>
    {rows.map((row, r) => <div key={r} style={{ display: 'flex', flexDirection: 'row', gap, alignItems: 'stretch' }}>
      {Array.from({ length: columns }, (_, c) => row[c]
        ? <div key={row[c]!.id} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}><UiNodeView node={row[c]!} /></div>
        : <div key={`empty-${c}`} style={{ flexGrow: 1, flexBasis: 0 }} />)}
    </div>)}
  </div>
}

export function Card({ node }: { node: UiElement }) {
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const title = str(node.props, 'title')
  return <KitCard testId={`ui-${node.id}`} tone={tone === 'accent' ? 'info' : tone} style={{ gap: gapOf(node, 'md') }}>
    {title && <CardTitle text={title} />}
    <UiChildren nodes={node.children} />
  </KitCard>
}

function CardTitle({ text }: { text: string }) {
  const t = useTheme()
  return <text style={{ color: t.text, fontSize: 14, lineHeight: 21, fontWeight: 600, fontFamily: UI_FONT, userSelect: 'text' }}>{text}</text>
}

export function Divider() {
  const t = useTheme()
  return <div style={{ height: 1, flexShrink: 0, backgroundColor: t.surfaceDivider, alignSelf: 'stretch' }} />
}

export function Spacer({ node }: { node: UiElement }) {
  const size = str(node.props, 'size')
  return size && size in GAP ? <div style={{ height: GAP[size as GapWord], width: GAP[size as GapWord], flexShrink: 0 }} /> : <div style={{ flexGrow: 1 }} />
}

/** `Tabs` with `Tab title` children: a segmented control over the chosen tab's content. Which tab is open is the reader's,
 *  kept by the block's node identity. */
export function Tabs({ node }: { node: UiElement }) {
  const tabs = node.children.filter((child): child is UiElement => child.kind === 'element' && child.type === 'Tab')
  const [picked, setPicked] = useState(() => Math.max(0, Math.min(tabs.length - 1, num(node.props, 'selected', 0))))
  const index = Math.min(picked, Math.max(0, tabs.length - 1))
  const current = tabs[index]
  if (!tabs.length) return <UiChildren nodes={node.children} />
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: GAP.md, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row' }}>
      <Segmented size="sm" testId={`ui-${node.id}-tabs`} aria-label={str(node.props, 'label', 'Tabs')}
        value={String(index)} onChange={value => setPicked(Number(value))}
        options={tabs.map((tab, i) => ({ value: String(i), label: str(tab.props, 'title', `Tab ${i + 1}`) }))} />
    </div>
    {current && <Tab node={current} />}
  </div>
}

export function Tab({ node }: { node: UiElement }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: gapOf(node, 'md'), minWidth: 0 }}><UiChildren nodes={node.children} /></div>
}

export function Details({ node }: { node: UiElement }) {
  const t = useTheme()
  const [open, setOpen] = useState(() => bool(node.props, 'open'))
  const summary = str(node.props, 'summary') ?? str(node.props, 'title', 'Details')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <Disclosure open={open} onToggle={() => setOpen(!open)} testId={`ui-${node.id}-toggle`}>
      <Label color={t.text} weight={500}>{summary}</Label>
    </Disclosure>
    <Collapse open={open}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: GAP.md, paddingTop: GAP.sm, paddingLeft: 22, minWidth: 0 }}><UiChildren nodes={node.children} /></div>
    </Collapse>
  </div>
}

export function Disclosure({ open, onToggle, children, testId }: { open: boolean; onToggle: () => void; children: ReactNode; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} role="button" aria-expanded={open} tabIndex={0} onClick={onToggle}
    onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onToggle() }}
    style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, cursor: 'pointer', alignSelf: 'flex-start', minHeight: 24 }}>
    <Chevron open={open} color={t.textSecondary} />
    {children}
  </div>
}
