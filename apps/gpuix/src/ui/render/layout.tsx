// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab. A column spaces its parts by their roles (`Flow`) unless the agent asks
// for one gap; a row or a grid gives up columns before its content breaks badly. (`Details` is in `groups.tsx`.)
import { Fragment, useMemo } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { uiIsPlainCard } from '../../../../../packages/kybern-client/src/ui/sheet.ts'
import { Segmented } from '../../kit/Segmented.tsx'
import { useControls } from '../../kit/controls.ts'
import { N } from '../../nav/glyphs.ts'
import { alpha } from '../../transcript/kit.tsx'
import { UI_HUES, UI_HUE_TILE, UI_HUE_WASH, uiIconHue } from '../../../../../packages/kybern-client/src/ui/hues.ts'
import { ink as alphaInk, useTheme } from '../../ui.tsx'
import { DeltaUnder, GAP, GAP_WORDS, HEADING, UI_FONT, useKept, useUi, VALUE, type GapWord } from './context.tsx'
import { splitUnit } from './figures.tsx'
import { Flow, isFacts } from './flow.tsx'
import { INLINE } from './inline.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, display, handler, json, num, oneOf, str, textOf } from './props.ts'
import { Hairline, outline, Section, Sheet, SHEET, Surface, SURFACE, tintFill, useInset, useRowStates, useSheet } from './surface.tsx'
import { iconSource } from './text.tsx'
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
/** What a change adds beside its value. */
const deltaWidth = (node: UiElement) => { const delta = json(node.props, 'delta'); return delta === undefined ? 0 : 23 + textWidth(typeof delta === 'number' ? `+${delta}` : String(delta), 12, 500) }
export function wantedWidth(node: UiNode): number {
  if (node.kind === 'text') return Math.min(160, textWidth(node.text.trim(), 14))
  if (node.kind === 'error') return 200
  const inner = (list: readonly UiNode[]) => Math.max(0, ...list.map(wantedWidth))
  switch (node.type) {
    case 'Stat': return Math.min(260, Math.max(80, textWidth(str(node.props, 'label', ''), 12), figureWidth(display(json(node.props, 'value')))) + deltaWidth(node))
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
  const gap = askedGap(node) ?? (isFacts(node) ? 6 : row && children.every(child => !grows(child)) ? GAP.sm : GAP.md)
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

/** The room either side of the line between two columns. */
const SPLIT = { figures: 16, close: 11, cards: 20 } as const

/** Equal columns, as many as fit without squeezing the widest cell; rows share a height. */
function Columns({ id, nodes, gap, columns: asked, min, align, open }: { id: string; nodes: readonly UiNode[]; gap: number; columns?: number; min?: number; align?: keyof typeof ALIGN; open: boolean }) {
  const width = useAvailable()
  const inset = useInset()
  const sheet = useSheet()
  // Figures side by side are one strip, and plain cards side by side on a sheet are its columns: a hairline between them, no
  // boxes. A strip that is on nothing yet brings its own sheet.
  const figures = nodes.length > 1 && nodes.every(n => n.kind === 'element' && n.type === 'Stat')
  const cards = !figures && sheet && nodes.length > 1 && nodes.every(uiIsPlainCard)
  // A strip needs room for its values alone: a change that does not fit beside one goes under it.
  const wanted = useMemo(() => (min ?? Math.max(80, ...nodes.map(n => wantedWidth(n) - (figures && n.kind === 'element' ? deltaWidth(n) : 0)))) - (cards ? SURFACE.padX * 2 : 0), [nodes, min, cards, figures])
  // Four figures that miss one row by a few points stand a little closer rather than two by two.
  const split = figures ? (width >= (wanted + SPLIT.figures * 2 + 1) * nodes.length - SPLIT.figures * 2 - 1 ? SPLIT.figures : SPLIT.close) : cards ? SPLIT.cards : 0
  // Parts with no edge stand apart by space alone, so their columns need more of it than boxes do.
  const apart = split ? split * 2 + 1 : nodes.every(n => n.kind === 'element' && BOXES.has(n.type)) ? gap : Math.max(gap, 20)
  // Three figures that miss their row by a few points close up rather than stack three deep.
  const tight = !split && apart > 12 && nodes.length <= 3 && width >= wanted * nodes.length + 12 * (nodes.length - 1)
  const between = tight ? Math.min(apart, Math.floor((width - wanted * nodes.length) / Math.max(1, nodes.length - 1))) : apart
  // A row still being written keeps room for the usual three, so a part that arrives finds its place instead of making it.
  const columns = columnsFor(open ? Math.max(nodes.length, asked ?? 3) : nodes.length || 1, Math.floor((width + between) / (wanted + between)), asked)
  const cell = (width - between * (columns - 1)) / columns
  // Changes stand beside their values or under them, the same in the whole strip.
  const under = useMemo(() => figures && nodes.some(n => n.kind === 'element' && deltaWidth(n) > 0 && figureWidth(display(json(n.props, 'value'))) + deltaWidth(n) > cell), [figures, nodes, cell])
  const boxes = !split && nodes.some(n => n.kind === 'element' && BOXES.has(n.type))
  const rows: UiNode[][] = []
  for (let i = 0; i < nodes.length; i += columns) rows.push(nodes.slice(i, i + columns))
  if (figures && !sheet && !inset) return <Sheet pad={16}><Columns id={id} nodes={nodes} gap={gap} open={open} {...(asked ? { columns: asked } : {})} {...(min ? { min } : {})} {...(align ? { align } : {})} /></Sheet>
  if (split) return <DeltaUnder.Provider value={under}><div testId={`ui-${id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <Available width={cell}>
      {rows.map((row, r) => <div key={r} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {r > 0 && <div style={{ display: 'flex', flexDirection: 'column', paddingTop: split, paddingBottom: split }}><Hairline /></div>}
        <div style={{ display: 'flex', flexDirection: 'row', gap: split, alignItems: 'stretch' }}>
          {Array.from({ length: columns }, (_, c) => <Fragment key={row[c]?.id ?? `empty-${c}`}>
            {c > 0 && (row[c] ? <Hairline vertical /> : <div style={{ width: 1, flexShrink: 0 }} />)}
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{row[c] && <UiNodeView node={row[c]!} />}</div>
          </Fragment>)}
        </div>
      </div>)}
    </Available>
  </div></DeltaUnder.Provider>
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

/** A group: an optional header (an icon in its own small tile, a title, a line under it), then its parts. With
 *  `onClick` the whole card is the target, and `selected` marks it. On a sheet a plain one is a section between hairlines, and
 *  inside another surface it is the group alone: a title and space, never a box in a box. Only a card on nothing, one to press
 *  and one with a tone draw an edge. */
export function Card({ node }: { node: UiElement }) {
  const t = useTheme()
  const c = useControls()
  const inset = useInset()
  const sheet = useSheet()
  const { dispatch, interactive } = useUi()
  const states = useRowStates(interactive)
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const title = str(node.props, 'title'), subtitle = str(node.props, 'subtitle')
  const named = str(node.props, 'icon')
  const icon = iconSource(named)
  const color = inkColor(t, tone)
  const press = handler(node.props, 'onClick')
  const selected = bool(node.props, 'selected')
  const filled = node.children.some(child => !blank(child))
  const head = (title || subtitle || icon) && <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0, ...(filled ? { marginBottom: subtitle || icon ? 14 : 12 } : {}) }}>
    {icon && <IconTile icon={icon} name={named} tone={tone} />}
    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
      {title && <text style={{ color: t.text, fontSize: HEADING[3].size, lineHeight: HEADING[3].lineHeight, fontWeight: HEADING[3].weight, fontFamily: UI_FONT, userSelect: press ? 'none' : 'text' }}>{title}</text>}
      {subtitle && <text style={{ color: t.textSecondary, fontSize: 13, lineHeight: 18, fontFamily: UI_FONT, userSelect: press ? 'none' : 'text' }}>{subtitle}</text>}
    </div>
    {press && selected && <CheckDisc />}
  </div>
  const body = <>{head}<Flow nodes={node.children} /></>
  const run = () => { if (interactive && press) dispatch(press, []) }
  const target = press ? {
    role: 'button', tabIndex: interactive ? 0 : -1, 'aria-label': title ?? textOf(node.children).trim(), 'aria-pressed': selected, onClick: run,
    onKeyDown: (e: { key?: string; preventDefault?: () => void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); run() } },
  } : {}
  if (inset) return <div testId={`ui-${node.id}`} {...target} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(press ? { borderRadius: 8, ...states } : {}) }}>{body}</div>
  if (sheet && uiIsPlainCard(node)) return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Section>{body}</Section></div>
  const tinted = tone !== 'neutral' && !icon
  if (!press && !tinted && !selected) return <Sheet testId={`ui-${node.id}`} pad={SHEET.pad - 4}><Section>{body}</Section></Sheet>
  const fill = tinted ? tintFill(t, color) : 'transparent'
  if (!press) return <Surface testId={`ui-${node.id}`} padded fill={fill} edge={color}>{body}</Surface>
  // The wash of a hover lies over the card's own fill, and the edge of the chosen one takes no room.
  return <div testId={`ui-${node.id}`} {...target} style={{ display: 'flex', flexDirection: 'column', position: 'relative', flexGrow: 1, minWidth: 0, borderRadius: SURFACE.radius, ...states }}>
    <Surface padded fill={selected ? alpha(c.accent, t.variant === 'dark' ? 0.12 : 0.05) : fill}>{body}</Surface>
    <div style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: SURFACE.radius, borderWidth: selected ? 1.5 : 1, borderColor: selected ? c.accent : outline(t), pointerEvents: 'none' }} />
  </div>
}

/** An icon with a home: a small rounded tile in the tone asked for, else in the icon's own hue (`hues.ts`). */
export function IconTile({ icon, name, tone, size = 32 }: { icon: string; name?: string; tone: UiTone; size?: number }) {
  const t = useTheme()
  const hue = tone === 'neutral' ? uiIconHue(name) : undefined
  const color = hue ? UI_HUES[t.variant][hue] : tone === 'neutral' ? t.text : inkColor(t, tone)
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, borderRadius: Math.round(size * 0.28), backgroundColor: tone === 'neutral' && !hue ? alphaInk(t, t.variant === 'dark' ? 0.09 : 0.06) : alpha(hue ? UI_HUE_TILE[hue] : color, UI_HUE_WASH[t.variant]) }}>
    <svg source={icon} style={{ width: Math.round(size * 0.54), height: Math.round(size * 0.54), color, flexShrink: 0 }} />
  </div>
}

function CheckDisc() {
  const c = useControls()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, borderRadius: 9, flexShrink: 0, backgroundColor: c.check.on }}><svg source={N.check} style={{ width: 11, height: 11, color: c.check.tick }} /></div>
}

export const Divider = () => <Hairline />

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
    <Segmented size="md" tone="neutral" testId={`ui-${node.id}-tabs`} aria-label={str(node.props, 'label', 'Tabs')} fill={segmentsWidth(titles) > width}
      value={String(index)} onChange={value => setPicked(Number(value))} options={titles.map((label, i) => ({ value: String(i), label }))} />
    {current && <Tab key={current.id} node={current} />}
  </div>
}
/** The natural width of a `md` segmented control. */
export const segmentsWidth = (labels: readonly string[]) => labels.reduce((sum, label) => sum + textWidth(label, 13) + 25, 4)

export function Tab({ node }: { node: UiElement }) {
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Flow nodes={node.children} /></div>
}
