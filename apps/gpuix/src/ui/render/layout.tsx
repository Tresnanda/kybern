// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab. A column spaces its parts by their roles (`Flow`) unless the agent asks
// for one gap; a row or a grid gives up columns before its content breaks badly. (`Details` is in `groups.tsx`.)
import { useMemo } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Segmented } from '../../kit/Segmented.tsx'
import { useTheme } from '../../ui.tsx'
import { GAP, GAP_WORDS, HEADING, UI_FONT, useKept, VALUE, type GapWord } from './context.tsx'
import { splitUnit } from './figures.tsx'
import { Flow } from './flow.tsx'
import { INLINE } from './inline.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, display, json, num, oneOf, str, textOf } from './props.ts'
import { hairline, Surface, SURFACE, surfaceFill, tintFill, useInset } from './surface.tsx'
import { inkColor, TONES, type UiTone } from './tones.ts'
import { Available, columnsFor, textWidth, useAvailable } from './width.tsx'

const ALIGN = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', baseline: 'baseline' } as const
const JUSTIFY = { start: 'flex-start', center: 'center', end: 'flex-end', between: 'space-between', around: 'space-around' } as const
const gapWord = (node: UiElement) => oneOf(node.props, 'gap', GAP_WORDS, 'md')
/** The agent's gap for a column, or undefined for the rhythm. The catalog fills the default in, so `md` reads as "no wish". */
const askedGap = (node: UiElement) => { const word = gapWord(node); return word === 'md' ? undefined : GAP[word] }
const blank = (node: UiNode) => node.kind === 'text' && !node.text.trim()

/** Parts that take their share of a row. The rest (buttons, badges, words) keep their own size. */
const GROWS = new Set(['Stat', 'Card', 'Chart', 'Table', 'Drawing', 'Progress', 'Meter', 'Slider', 'List', 'Callout', 'Code', 'TextField', 'Choice', 'Details', 'Tabs', 'Steps', 'Timeline', 'Grid', 'Stack',
  'File', 'Diff', 'Commit', 'Pr', 'Task', 'Note', 'Thread', 'Terminal'])
const grows = (node: UiNode): boolean => node.kind === 'element' && GROWS.has(node.type) && (node.type !== 'Stack' || node.children.some(child => child.kind === 'text' ? !blank(child) : child.kind === 'element' && !INLINE.has(child.type) && child.type !== 'Button'))
/** Surfaces side by side share a height, whatever the row says. */
const BOXES = new Set(['Card', 'File', 'Diff', 'Commit', 'Pr', 'Task', 'Note', 'Thread', 'Terminal', 'Callout', 'Choice'])

/** A stat's value, its unit in the small size it is set in. */
const figureWidth = (value: string) => { const parts = splitUnit(value); return parts ? textWidth(parts[0], VALUE.size, 600) + 4 + textWidth(parts[1], 14, 500) : textWidth(value, VALUE.size, 600) }

/** The width a part wants before its words break in a bad place. An estimate: it picks a column count, nothing else. */
export function wantedWidth(node: UiNode): number {
  if (node.kind === 'text') return Math.min(160, textWidth(node.text.trim(), 14))
  if (node.kind === 'error') return 200
  const inner = (list: readonly UiNode[]) => Math.max(0, ...list.map(wantedWidth))
  switch (node.type) {
    case 'Stat': return Math.min(260, Math.max(80, textWidth(str(node.props, 'label', ''), 12), figureWidth(display(json(node.props, 'value'))) + (json(node.props, 'delta') === undefined ? 0 : 52)))
    case 'Card': return Math.min(280, Math.max(132, inner(node.children), textWidth(str(node.props, 'title', ''), 14)) + SURFACE.padX * 2)
    case 'Text': case 'Heading': return Math.min(190, textWidth(textOf(node.children), str(node.props, 'size') === 'sm' ? 13 : 14))
    // It scales: a fifth smaller still reads, and keeps a row of sketches side by side.
    case 'Drawing': return Math.min(240, Math.max(96, (num(node.props, 'width') ?? 300) * 0.8))
    case 'Chart': case 'Table': case 'Code': case 'Choice': case 'Steps': return 240
    case 'Badge': case 'Icon': case 'Kbd': case 'Switch': case 'Checkbox': return 96
    case 'Stack': return str(node.props, 'direction') === 'row' ? Math.min(260, node.children.reduce((sum, child) => sum + (blank(child) ? 0 : wantedWidth(child) + 8), 0)) : Math.max(120, inner(node.children))
    default: return BOXES.has(node.type) ? 220 : 160
  }
}

export function Stack({ node }: { node: UiElement }) {
  const width = useAvailable()
  const row = oneOf(node.props, 'direction', ['column', 'row'], 'column') === 'row'
  const asked = oneOf(node.props, 'align', Object.keys(ALIGN) as (keyof typeof ALIGN)[], undefined as never) as keyof typeof ALIGN | undefined
  const justify = JUSTIFY[oneOf(node.props, 'justify', Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], 'start')]
  const children = useMemo(() => node.children.filter(child => !blank(child)), [node.children])
  if (!row) {
    return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', justifyContent: justify, flexGrow: 1, minWidth: 0 }}>
      <Flow nodes={node.children} gap={askedGap(node)} {...(asked && asked !== 'stretch' ? { align: ALIGN[asked] } : {})} />
    </div>
  }
  const growing = children.filter(grows)
  const gap = GAP[gapWord(node)]
  // Parts that all share the width are a grid of one row, and wrap like one.
  if (growing.length > (node.open ? 0 : 1) && growing.length === children.length) return <Columns id={node.id} nodes={children} gap={gap} align={asked} open={!!node.open} />
  const align = asked ? ALIGN[asked] : growing.length ? 'flex-start' : 'center'
  const fixed = children.filter(child => !grows(child)).reduce((sum, child) => sum + wantedWidth(child) + gap, 0)
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>
    {children.map(child => {
      const grow = grows(child)
      // A Spacer takes the room left over, which pushes what follows it to the far edge.
      if (child.kind === 'element' && child.type === 'Spacer' && !str(child.props, 'size')) return <div key={child.id} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }} />
      return <div key={child.id} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, maxWidth: width || undefined, flexShrink: 1, ...(grow ? { flexGrow: 1, flexBasis: Math.min(width || 200, wantedWidth(child)) } : {}) }}>
        <Available width={grow ? Math.max(120, (width - fixed) / Math.max(1, growing.length)) : width}><UiNodeView node={child} /></Available>
      </div>
    })}
  </div>
}

/** Width classes for `Grid min`: the narrowest a cell may get before the grid drops a column. */
const MIN = { xs: 96, sm: 140, md: 200, lg: 280, xl: 360 } as const

export function Grid({ node }: { node: UiElement }) {
  const cells = useMemo(() => node.children.filter(child => !blank(child)), [node.children])
  const min = oneOf(node.props, 'min', Object.keys(MIN) as (keyof typeof MIN)[], 'sm')
  const asked = num(node.props, 'columns')
  return <Columns id={node.id} nodes={cells} open={!!node.open} gap={GAP[gapWord(node)]} {...(asked ? { columns: Math.round(asked) } : {})} {...(min !== 'sm' ? { min: MIN[min] } : {})} />
}

/** Equal columns, as many as fit without squeezing the widest cell; rows share a height. */
function Columns({ id, nodes, gap, columns: asked, min, align, open }: { id: string; nodes: readonly UiNode[]; gap: number; columns?: number; min?: number; align?: keyof typeof ALIGN; open: boolean }) {
  const width = useAvailable()
  const wanted = useMemo(() => min ?? Math.max(80, ...nodes.map(wantedWidth)), [nodes, min])
  // Figures stand apart by space alone, so their columns need more of it than boxes do.
  const apart = nodes.every(n => n.kind === 'element' && BOXES.has(n.type)) ? gap : Math.max(gap, 20)
  // Three figures that miss their row by a few points close up rather than stack three deep.
  const tight = apart > 12 && nodes.length <= 3 && width >= wanted * nodes.length + 12 * (nodes.length - 1)
  const between = tight ? Math.min(apart, Math.floor((width - wanted * nodes.length) / Math.max(1, nodes.length - 1))) : apart
  // A row still being written keeps room for the usual three, so a part that arrives finds its place instead of making it.
  const columns = columnsFor(open ? Math.max(nodes.length, asked ?? 3) : nodes.length || 1, Math.floor((width + between) / (wanted + between)), asked)
  const cell = (width - between * (columns - 1)) / columns
  const boxes = nodes.some(n => n.kind === 'element' && BOXES.has(n.type))
  const rows: UiNode[][] = []
  for (let i = 0; i < nodes.length; i += columns) rows.push(nodes.slice(i, i + columns))
  return <div testId={`ui-${id}`} style={{ display: 'flex', flexDirection: 'column', gap: boxes ? gap : Math.max(gap, 16), minWidth: 0 }}>
    <Available width={cell}>
      {rows.map((row, r) => <div key={r} style={{ display: 'flex', flexDirection: 'row', gap: between, alignItems: boxes ? 'stretch' : align ? ALIGN[align] : 'stretch' }}>
        {Array.from({ length: columns }, (_, c) => row[c]
          ? <div key={row[c]!.id} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}><UiNodeView node={row[c]!} /></div>
          : <div key={`empty-${c}`} style={{ flexGrow: 1, flexBasis: 0 }} />)}
      </div>)}
    </Available>
  </div>
}

/** A group with a surface. Inside another surface it is the group alone: a title and space, never a box in a box. */
export function Card({ node }: { node: UiElement }) {
  const t = useTheme()
  const inset = useInset()
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const title = str(node.props, 'title')
  const color = inkColor(t, tone)
  const body = <>
    {title && <text style={{ color: t.text, fontSize: HEADING[3].size, lineHeight: HEADING[3].lineHeight, fontWeight: HEADING[3].weight, fontFamily: UI_FONT, userSelect: 'text', ...(node.children.some(c => !blank(c)) ? { marginBottom: 8 } : {}) }}>{title}</text>}
    <Flow nodes={node.children} />
  </>
  if (inset) return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{body}</div>
  return <Surface testId={`ui-${node.id}`} padded fill={tone === 'neutral' ? surfaceFill(t) : tintFill(t, color)} edge={tone === 'neutral' ? t.border : color}>{body}</Surface>
}

export function Divider() {
  const t = useTheme()
  return <div style={{ height: 1, flexShrink: 0, backgroundColor: hairline(t), alignSelf: 'stretch' }} />
}

export function Spacer({ node }: { node: UiElement }) {
  const size = str(node.props, 'size')
  return size && size in GAP ? <div style={{ height: GAP[size as GapWord], width: GAP[size as GapWord], flexShrink: 0 }} /> : <div style={{ flexGrow: 1 }} />
}

/** `Tabs` with `Tab title` children: a segmented control over the chosen tab's content. Which tab is open is the reader's,
 *  kept by the block's node identity. The indicator travels; the content changes at once. */
export function Tabs({ node }: { node: UiElement }) {
  const tabs = node.children.filter((child): child is UiElement => child.kind === 'element' && child.type === 'Tab')
  const [picked, setPicked] = useKept(`${node.id}:tab`, () => Math.max(0, Math.min(tabs.length - 1, num(node.props, 'selected', 0))))
  const width = useAvailable()
  const index = Math.min(picked, Math.max(0, tabs.length - 1))
  const current = tabs[index]
  if (!tabs.length) return <UiChildren nodes={node.children} />
  const titles = tabs.map((tab, i) => str(tab.props, 'title', '') || `Tab ${i + 1}`)
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
    <Segmented size="md" testId={`ui-${node.id}-tabs`} aria-label={str(node.props, 'label', 'Tabs')} fill={segmentsWidth(titles) > width}
      value={String(index)} onChange={value => setPicked(Number(value))} options={titles.map((label, i) => ({ value: String(i), label }))} />
    {current && <Tab key={current.id} node={current} />}
  </div>
}
/** The natural width of a `md` segmented control. */
export const segmentsWidth = (labels: readonly string[]) => labels.reduce((sum, label) => sum + textWidth(label, 13) + 25, 4)

export function Tab({ node }: { node: UiElement }) {
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Flow nodes={node.children} /></div>
}
