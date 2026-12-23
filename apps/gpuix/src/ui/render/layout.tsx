// Layout: Stack, Grid, Card, Divider, Spacer, Tabs/Tab. A column spaces its parts by their roles (`Flow`) unless the agent asks
// for one gap; a row or a grid gives up columns before its content breaks badly. (`Details` is in `groups.tsx`.)
import { createContext, Fragment, useContext, useMemo, useRef } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { uiDrawsNothing, uiIsPlainCard } from '../../../../../packages/kybern-client/src/ui/sheet.ts'
import { Segmented } from '../../kit/Segmented.tsx'
import { Select } from '../../kit/Select.tsx'
import { useControls } from '../../kit/controls.ts'
import { N } from '../../nav/glyphs.ts'
import { alpha } from '../../transcript/kit.tsx'
import { UI_HUES, UI_HUE_TILE, UI_HUE_WASH, uiIconHue } from '../../../../../packages/kybern-client/src/ui/hues.ts'
import { ink as alphaInk, useTheme } from '../../ui.tsx'
import { FIELD_WIDTH, GAP, GAP_WORDS, GROUP, HEADING, UI_FONT, useKept, useUi, VALUE, type GapWord } from './context.tsx'
import { splitUnit } from './figures.tsx'
import { cardFits, columnSteps, fitCards, fitFigures, fitLines, fitSegments, headFits, longestWord, MARK_ROOM, measureOf, TILE, TILE_GAP, type CardLayout, type CardParts, type FigureLayout, type FigureParts } from './fit.ts'
import { Flow, isFacts } from './flow.tsx'
import { INLINE } from './inline.tsx'
import { UiChildren, UiNodeView } from './Node.tsx'
import { bool, display, handler, json, num, oneOf, str, textOf } from './props.ts'
import { Hairline, outline, Section, Sheet, SHEET, Surface, SURFACE, tintFill, useInset, useRowStates, useSheet } from './surface.tsx'
import { iconSource, Line } from './text.tsx'
import { inkColor, TONES, type UiTone } from './tones.ts'
import { Available, textWidth, useAvailable } from './width.tsx'

const ALIGN = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', baseline: 'baseline' } as const
const JUSTIFY = { start: 'flex-start', center: 'center', end: 'flex-end', between: 'space-between', around: 'space-around' } as const
const gapWord = (node: UiElement) => oneOf(node.props, 'gap', GAP_WORDS, 'md')
/** The agent's gap for a column, or undefined for the rhythm. The catalog fills the default in, so `md` reads as "no wish". */
const askedGap = (node: UiElement) => { const word = gapWord(node); return word === 'md' ? undefined : GAP[word] }
const isType = (type: string) => (node: UiNode): node is UiElement => node.kind === 'element' && node.type === type
/** The cells of a row or a grid: a line between two of them is the row's own to draw. */
const cellsOf = (nodes: readonly UiNode[]) => nodes.filter(child => !uiDrawsNothing(child) && !isType('Divider')(child))

/** Parts that take their share of a row. The rest (buttons, badges, words) keep their own size. */
const GROWS = new Set(['Stat', 'Card', 'Chart', 'Table', 'Drawing', 'Progress', 'Meter', 'Slider', 'List', 'Callout', 'Code', 'TextField', 'Choice', 'Details', 'Tabs', 'Steps', 'Timeline', 'Grid', 'Stack',
  'File', 'Diff', 'Commit', 'Pr', 'Task', 'Note', 'Thread', 'Terminal'])
const grows = (node: UiNode): boolean => node.kind === 'element' && GROWS.has(node.type) && (node.type !== 'Stack' || node.children.some(child => child.kind === 'text' ? !!child.text.trim() : child.kind === 'element' && !INLINE.has(child.type) && child.type !== 'Button'))
/** Surfaces side by side share a height, whatever the row says. */
const BOXES = new Set(['Card', 'File', 'Diff', 'Commit', 'Pr', 'Task', 'Note', 'Thread', 'Terminal', 'Callout', 'Choice'])

/** A stat's value, its unit in the small size it is set in. */
const figureWidth = (value: string, size: number) => { const parts = splitUnit(value); return parts ? textWidth(parts[0], size, 600) + 4 + textWidth(parts[1], size > 17 ? 14 : 13, 500) : textWidth(value, size, 600) }
/** What a change adds beside its value. */
const deltaWidth = (node: UiElement) => { const delta = json(node.props, 'delta'); return delta === undefined ? 0 : 23 + textWidth(typeof delta === 'number' ? `+${delta}` : String(delta), 12, 500) }
const figureParts = (node: UiElement): FigureParts => {
  const value = display(json(node.props, 'value') ?? (textOf(node.children).trim() || undefined))
  return { label: str(node.props, 'label', ''), hint: str(node.props, 'hint', ''), value: size => figureWidth(value, size), delta: deltaWidth(node) }
}
const widest = (nodes: readonly UiNode[]) => Math.max(0, ...nodes.map(wantedWidth))
const cardParts = (node: UiElement): CardParts => ({ title: str(node.props, 'title', ''), subtitle: str(node.props, 'subtitle', ''), icon: !!iconSource(str(node.props, 'icon')), press: !!handler(node.props, 'onClick'), content: widest(node.children) })

/** The width a part wants before its words break in a bad place. An estimate: it picks a column count, nothing else. */
export function wantedWidth(node: UiNode): number {
  if (uiDrawsNothing(node)) return 0
  if (node.kind === 'text') return Math.min(160, textWidth(node.text.trim(), 14))
  if (node.kind === 'error') return 200
  const label = () => str(node.props, 'label') ?? textOf(node.children).trim()
  switch (node.type) {
    case 'Stat': { const f = figureParts(node); return Math.min(260, Math.max(80, longestWord(f.label, 12, 500), f.value(VALUE.size), f.delta)) }
    case 'Card': {
      const card = cardParts(node), lead = card.icon ? TILE + TILE_GAP : 0
      return Math.min(300, Math.max(132, card.content, lead + Math.min(190, textWidth(card.title, 14, 600)) + (card.press ? MARK_ROOM : 0), lead + Math.min(170, textWidth(card.subtitle, 13) * 0.6)) + SURFACE.padX * 2)
    }
    case 'Text': case 'Heading': { const size = str(node.props, 'size') === 'sm' ? 13 : 14, text = textOf(node.children); return Math.max(Math.min(190, textWidth(text, size)), Math.min(300, longestWord(text, size))) }
    // It scales: a fifth smaller still reads, and keeps a row of sketches side by side.
    case 'Drawing': return Math.min(240, Math.max(96, (num(node.props, 'width') ?? 300) * 0.8))
    case 'Chart': case 'Table': case 'Code': case 'Choice': case 'Steps': return 240
    // Bullets of a few words each are read down, not one word a line.
    case 'List': return Math.max(160, Math.min(220, Math.max(0, ...node.children.map(item => (item.kind === 'element' ? textWidth(`${str(item.props, 'detail', '')} ${textOf(item.children)}`, 13) : 0))) / 3))
    case 'Icon': return 20
    case 'Kbd': return 24 + textWidth(textOf(node.children), 12)
    case 'Badge': return 20 + textWidth(label(), 12, 500) + (node.props.icon ? 16 : 0)
    case 'Button': return 26 + textWidth(label(), 13, 600) + (node.props.icon ? 18 : 0)
    case 'Switch': case 'Checkbox': return Math.min(220, 44 + textWidth(label(), 13))
    case 'NumberField': return 180
    case 'Stack': return str(node.props, 'direction') === 'row' ? Math.min(260, cellsOf(node.children).reduce((sum, child) => sum + wantedWidth(child) + 8, -8)) : Math.max(isActions(node) ? 0 : 120, widest(node.children))
    case 'Grid': return Math.max(160, widest(node.children))
    default: return BOXES.has(node.type) ? 220 : 160
  }
}
const isActions = (node: UiElement) => node.children.every(child => uiDrawsNothing(child) || isType('Button')(child))

export function Stack({ node }: { node: UiElement }) {
  const width = useAvailable()
  const row = oneOf(node.props, 'direction', ['column', 'row'], 'column') === 'row'
  const asked = oneOf(node.props, 'align', Object.keys(ALIGN) as (keyof typeof ALIGN)[], undefined as never) as keyof typeof ALIGN | undefined
  const justify = JUSTIFY[oneOf(node.props, 'justify', Object.keys(JUSTIFY) as (keyof typeof JUSTIFY)[], 'start')]
  const children = useMemo(() => cellsOf(node.children), [node.children])
  if (!row) {
    return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', justifyContent: justify, flexGrow: 1, minWidth: 0 }}>
      <Flow nodes={node.children} gap={askedGap(node)} {...(asked && asked !== 'stretch' ? { align: ALIGN[asked] } : {})} />
    </div>
  }
  const growing = children.filter(grows)
  const gap = askedGap(node) ?? (isFacts(node) ? 6 : row && children.every(child => !grows(child)) ? GAP.sm : GAP.md)
  // Parts that all share the width are a grid of one row, and wrap like one.
  if (growing.length > (node.open ? 0 : 1) && growing.length === children.length) return <Columns id={node.id} nodes={children} gap={gap} align={asked} open={!!node.open} />
  // A field's label stands over it, so what is beside it lines up with the field itself.
  const align = asked ? ALIGN[asked] : children.some(isLabelled) && children.every(child => isLabelled(child) || !BOXES.has(typeOf(child))) ? 'flex-end' : growing.length ? 'flex-start' : 'center'
  const lift = (child: UiNode) => (align === 'flex-end' && !asked && !isLabelled(child) ? LIFT[typeOf(child)] : undefined)
  const part = (child: UiNode, room: number, grow: boolean, shrink = true) => <div key={child.id} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, maxWidth: typeOf(child) === 'TextField' ? Math.min(width, FIELD_WIDTH) : width || undefined, ...(lift(child) ? { marginBottom: lift(child) } : {}), flexShrink: shrink ? 1 : 0, ...(grow ? { flexGrow: 1, flexBasis: 0 } : {}) }}>
    <Available width={room}><UiNodeView node={child} /></Available>
  </div>
  const pushed = children.some(isPush)
  // A row with a Spacer is one line while its words have room to wrap: what follows the Spacer keeps to the far edge.
  if (!growing.length || pushed) {
    const least = children.reduce((sum, child) => sum + (isPush(child) ? 0 : wantedWidth(child)) + gap, -gap)
    return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', flexWrap: pushed && least <= width ? 'nowrap' : 'wrap', gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>
      {children.map(child => isPush(child) ? <div key={child.id} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }} /> : part(child, width, false, !pushed || isWords(child) || grows(child)))}
    </div>
  }
  // Parts that share the width know it before they are drawn, so the lines are broken here and not by the layout.
  const lines = fitLines(children.map(child => Math.min(width, wantedWidth(child))), width, gap)
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap, minWidth: 0 }}>
    {lines.map(line => {
      const parts = line.map(i => children[i]!), shared = parts.filter(grows)
      const rest = width - gap * (parts.length - 1) - parts.reduce((sum, child) => sum + (grows(child) ? 0 : wantedWidth(child)), 0)
      return <div key={parts[0]!.id} style={{ display: 'flex', flexDirection: 'row', gap, alignItems: align, justifyContent: justify, minWidth: 0 }}>{parts.map(child => part(child, grows(child) ? rest / shared.length : wantedWidth(child), grows(child)))}</div>
    })}
  </div>
}
const typeOf = (node: UiNode) => (node.kind === 'element' ? node.type : '')
const isPush = (node: UiNode) => isType('Spacer')(node) && !str(node.props, 'size')
const isWords = (node: UiNode) => node.kind === 'text' || isType('Text')(node) || isType('Heading')(node) || (isType('Stack')(node) && !isActions(node))
/** Half of what each is lower than a field, so their middles are on one line. */
const LIFT: Record<string, number> = { Button: 2, Segmented: 2, Slider: 2, Badge: 5, Text: 5, Switch: 6, Checkbox: 6 }
const LABELLED = new Set(['Select', 'TextField', 'NumberField', 'Slider'])
const isLabelled = (node: UiNode) => node.kind === 'element' && LABELLED.has(node.type) && !!str(node.props, 'label')

/** Width classes for `Grid min`: the narrowest a cell may get before the grid drops a column. */
const MIN = { xs: 96, sm: 140, md: 200, lg: 280, xl: 360 } as const

export function Grid({ node }: { node: UiElement }) {
  const cells = useMemo(() => cellsOf(node.children), [node.children])
  const min = oneOf(node.props, 'min', Object.keys(MIN) as (keyof typeof MIN)[], 'sm')
  const asked = num(node.props, 'columns')
  return <Columns id={node.id} nodes={cells} open={!!node.open} gap={GAP[gapWord(node)]} {...(asked ? { columns: Math.round(asked) } : {})} {...(min !== 'sm' ? { min: MIN[min] } : {})} />
}

/** The strip a figure stands in, and the set a card belongs to: what they share so that they line up. */
export const FigureSet = createContext<FigureLayout | null>(null)
const CardSet = createContext<CardLayout | null>(null)

/** Equal columns, as many as fit without squeezing the widest cell; rows share a height. */
export function Columns({ id, nodes, gap, columns: asked, min, align, open = false }: { id: string; nodes: readonly UiNode[]; gap: number; columns?: number; min?: number; align?: keyof typeof ALIGN; open?: boolean }) {
  const width = useAvailable()
  const inset = useInset()
  const sheet = useSheet()
  // Figures side by side are one strip, and plain cards side by side on a sheet are its columns: a hairline between them, no
  // boxes. A strip that is on nothing yet brings its own sheet.
  const figures = nodes.length > 1 && nodes.every(isType('Stat'))
  if (figures && !sheet && !inset) return <Sheet pad={16}><Columns id={id} nodes={nodes} gap={gap} open={open} {...(asked ? { columns: asked } : {})} {...(min ? { min } : {})} {...(align ? { align } : {})} /></Sheet>
  const cards = nodes.length > 1 && nodes.every(isType('Card'))
  // A row still being written keeps room for the usual three, so a part that arrives finds its place instead of making it.
  const expected = open ? Math.max(nodes.length, asked ?? 3) : nodes.length
  if (figures) return <FigureColumns id={id} nodes={nodes as UiElement[]} width={width} expected={expected} {...(asked ? { asked } : {})} {...(min ? { min } : {})} />
  if (cards) return <CardColumns id={id} nodes={nodes as UiElement[]} width={width} gap={gap} expected={expected} split={sheet && nodes.every(uiIsPlainCard)} {...(asked ? { asked } : {})} {...(min ? { min } : {})} />
  const wanted = min ?? Math.max(80, widest(nodes))
  const boxes = nodes.some(n => n.kind === 'element' && BOXES.has(n.type))
  // Parts with no edge stand apart by space alone, so their columns need more of it than boxes do; three that miss their row by a few
  // points close up rather than stack.
  const only = nodes.every(n => n.kind === 'element' && BOXES.has(n.type)), apart = only ? gap : Math.max(gap, 20)
  const across = (between: number) => columnSteps(expected || 1, expected || 1, asked).find(c => c <= Math.floor((width + between) / (wanted + between))) ?? 1
  const between = across(Math.min(apart, 12)) > across(apart) ? 12 : apart
  const columns = across(between)
  return <Rows id={id} nodes={nodes} columns={columns} between={between} below={only ? gap : columns === 1 ? Math.max(gap, GROUP) : Math.max(gap, 16)} width={width} align={boxes ? 'stretch' : align ? ALIGN[align] : 'stretch'} />
}

/** Rows of equal cells. `split`: the room either side of a hairline between two. */
function Rows({ id, nodes, columns, between, below, width, align = 'stretch', split }: { id: string; nodes: readonly UiNode[]; columns: number; between: number; below: number; width: number; align?: string; split?: number }) {
  const rows: UiNode[][] = []
  for (let i = 0; i < nodes.length; i += columns) rows.push(nodes.slice(i, i + columns))
  return <div testId={`ui-${id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(split ? {} : { gap: below }) }}>
    <Available width={(width - between * (columns - 1)) / columns}>
      {rows.map((row, r) => <Fragment key={r}>
        {split && r > 0 ? <Hairline above={below} below={below} /> : null}
        <div style={{ display: 'flex', flexDirection: 'row', gap: split ?? between, alignItems: align as 'stretch' }}>
          {Array.from({ length: columns }, (_, c) => <Fragment key={row[c]?.id ?? `empty-${c}`}>
            {split && c > 0 ? row[c] ? <Hairline vertical /> : <div style={{ width: 1, flexShrink: 0 }} /> : null}
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{row[c] && <UiNodeView node={row[c]!} />}</div>
          </Fragment>)}
        </div>
      </Fragment>)}
    </Available>
  </div>
}

function FigureColumns({ id, nodes, width, expected, asked, min }: { id: string; nodes: readonly UiElement[]; width: number; expected: number; asked?: number; min?: number }) {
  // Values change while the reader drags or a clock runs. A strip that had to give up columns keeps to that, or it would hop back and forth.
  const kept = useRef({ width, columns: Infinity })
  if (kept.current.width !== width) kept.current = { width, columns: Infinity }
  const layout = useMemo(() => {
    const figures = nodes.map(figureParts)
    while (figures.length < expected) figures.push(figures[0]!)
    return fitFigures(figures, width, Math.min(asked ?? expected, kept.current.columns), min)
  }, [nodes, width, expected, asked, min])
  if (nodes.length === expected) kept.current.columns = Math.min(kept.current.columns, layout.columns)
  const strip = layout.shape === 'strip'
  return <FigureSet.Provider value={layout}>
    <Rows id={id} nodes={nodes} columns={layout.columns} between={strip ? layout.split * 2 + 1 : 0} split={layout.split} below={strip ? Math.max(layout.split, 14) : layout.split} width={width} />
  </FigureSet.Provider>
}

/** The room either side of the line between two sections of a sheet. */
const SPLIT = 20
function CardColumns({ id, nodes, width, gap, expected, split, asked, min }: { id: string; nodes: readonly UiElement[]; width: number; gap: number; expected: number; split: boolean; asked?: number; min?: number }) {
  const inset = useInset()
  const layout = useMemo(() => {
    const cards = nodes.map(cardParts)
    while (cards.length < expected) cards.push(cards[0]!)
    // Groups inside a card have no edge, and stand apart by space.
    const boxed = !split && !(inset && nodes.every(node => !isBoxed(node)))
    return fitCards(cards, width, { gap: boxed ? Math.max(8, gap) : gap, boxed, ...(asked ? { asked } : {}), ...(split ? {} : { split: Math.max(gap, 24) }), ...(min ? { least: min } : {}) })
  }, [nodes, width, gap, expected, split, asked, min, inset])
  const { columns, shape } = layout
  return <CardSet.Provider value={layout}>
    <Rows id={id} nodes={nodes} columns={columns} between={layout.gap} width={width}
      {...(split ? { split: columns > 1 ? (layout.gap - 1) / 2 : SPLIT, below: SPLIT } : { below: shape === 'row' ? layout.gap : gap })} />
  </CardSet.Provider>
}
/** A card that draws an edge or a fill wherever it stands. */
const isBoxed = (node: UiElement) => !!handler(node.props, 'onClick')

/** A group: an optional header (an icon in its own small tile, a title, a line under it), then its parts. With
 *  `onClick` the whole card is the target, and `selected` marks it. On a sheet a plain one is a section between hairlines, and
 *  inside another surface it is the group alone: a title and space, never a box in a box. Only a card on nothing, one to press
 *  and one with a tone draw an edge; one to press draws it anywhere, or nobody would press it. */
export function Card({ node }: { node: UiElement }) {
  const t = useTheme()
  const c = useControls()
  const inset = useInset()
  const sheet = useSheet()
  const width = useAvailable()
  const set = useContext(CardSet)
  const { dispatch, interactive } = useUi()
  const states = useRowStates(interactive)
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const named = str(node.props, 'icon')
  const icon = iconSource(named)
  const color = inkColor(t, tone)
  const press = handler(node.props, 'onClick')
  const selected = bool(node.props, 'selected')
  const tinted = tone !== 'neutral' && !icon
  const section = !press && (inset || (sheet && uiIsPlainCard(node)))
  const boxed = !!press || (!section && (tinted || selected))
  const filled = !node.children.every(uiDrawsNothing)
  const parts = useMemo(() => cardParts(node), [node])
  const { title, subtitle } = parts
  // One card to press on its own is a row, as in a column of them.
  const alone = !set && !!press && !filled, compact = alone || set?.shape === 'row'
  // A washed card under or over a plain one shares its edges.
  const pad = boxed ? set?.pad ?? (alone ? 12 : press ? SURFACE.padX : SHEET.pad + 1) : 0
  const side = set?.pad ? set.pad - 1 : SHEET.pad
  const inner = width - (boxed ? pad * 2 : section ? 0 : side * 2 + 2)
  const shape = set?.shape ?? (cardFits({ ...parts, content: 0 }, 'beside', inner) ? 'beside' : 'above')
  const centred = set ? set.centred : headFits(parts, shape, inner)
  const above = shape === 'above' && !!icon
  // The icon stands at the middle of a line or two, on the first line of more. The mark has room in every card to press: on the title's line,
  // or across from an icon that stands over the words.
  const wrap = icon ? TILE + TILE_GAP : 0
  const room = inner - (above ? 0 : wrap)
  const top = icon && !above && !centred ? 4 : 0
  const head = (title || subtitle || icon) && <div style={{ display: 'flex', flexDirection: above ? 'column' : 'row', alignItems: above ? 'stretch' : centred ? 'center' : 'flex-start', gap: above ? 10 : TILE_GAP, minWidth: 0, ...(filled ? { marginBottom: subtitle || icon ? 14 : 12 } : {}) }}>
    {icon && <IconTile icon={icon} name={named} tone={tone} />}
    {(title || subtitle) && <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, ...(top ? { paddingTop: top } : {}), ...(above ? {} : { flexGrow: 1, flexShrink: 1, flexBasis: 0 }), ...(press && centred ? { paddingRight: MARK_ROOM } : {}) }}>
      {title && <Line text={title} width={room - (press && !above ? MARK_ROOM : 0)} color={t.text} {...HEADING[3]} select={!press} style={press && !above && !centred ? { paddingRight: MARK_ROOM } : {}} />}
      {subtitle && <Line text={subtitle} width={room} color={t.textSecondary} size={13} lineHeight={18} weight={400} select={!press} style={{ maxWidth: measureOf(subtitle, 13) }} />}
    </div>}
  </div>
  // Cards side by side end on one line: a button that closes one stands at its foot.
  const foot = !!set && set.columns > 1
  const body = <CardSet.Provider value={null}>{head}<Flow nodes={node.children} foot={foot} /></CardSet.Provider>
  const run = () => { if (interactive && press) dispatch(press, []) }
  const target = press ? {
    role: 'button', tabIndex: interactive ? 0 : -1, 'aria-label': title || textOf(node.children).trim(), 'aria-pressed': selected, onClick: run,
    onKeyDown: (e: { key?: string; preventDefault?: () => void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); run() } },
  } : {}
  if (section) return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(foot ? { flexGrow: 1 } : {}) }}>{inset ? body : <Section>{body}</Section>}</div>
  if (!boxed) return <Sheet testId={`ui-${node.id}`} pad={set?.pad ? side : SHEET.pad - 4} side={side} fills={foot}><Section>{body}</Section></Sheet>
  const fill = tinted ? tintFill(t, color) : 'transparent'
  if (!press) return <Surface testId={`ui-${node.id}`} pad={pad} fill={fill} edge={color} style={set ? {} : { paddingTop: SURFACE.padX, paddingBottom: SURFACE.padX }}>{body}</Surface>
  // The wash of a hover lies over the card's own fill. The edge and the mark of the chosen one lie over its room and take none.
  const markTop = above ? pad + (TILE - MARK) / 2 : centred ? undefined : pad + top + 1
  return <div testId={`ui-${node.id}`} {...target} style={{ display: 'flex', flexDirection: 'column', position: 'relative', flexGrow: 1, minWidth: 0, borderRadius: SURFACE.radius, ...states }}>
    <Surface pad={pad} fill={selected ? alpha(c.accent, t.variant === 'dark' ? 0.12 : 0.05) : fill} style={compact ? { justifyContent: 'center', minHeight: 56 } : {}}>{body}</Surface>
    <div testId={`ui-${node.id}-edge`} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: SURFACE.radius, borderWidth: selected ? 1.5 : 1, borderColor: selected ? c.accent : outline(t), pointerEvents: 'none' }} />
    {selected && <div style={{ position: 'absolute', right: pad, display: 'flex', flexDirection: 'column', justifyContent: 'center', pointerEvents: 'none', ...(markTop !== undefined ? { top: markTop } : compact ? { top: 0, bottom: 0 } : { top: pad, height: Math.max(icon ? TILE : 0, subtitle ? 39 : 20) }) }}><CheckDisc /></div>}
  </div>
}

/** An icon with a home: a small rounded tile in the tone asked for, else in the icon's own hue (`hues.ts`). */
export function IconTile({ icon, name, tone, size = TILE }: { icon: string; name?: string; tone: UiTone; size?: number }) {
  const t = useTheme()
  const hue = tone === 'neutral' ? uiIconHue(name) : undefined
  const color = hue ? UI_HUES[t.variant][hue] : tone === 'neutral' ? t.text : inkColor(t, tone)
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, borderRadius: Math.round(size * 0.28), backgroundColor: tone === 'neutral' && !hue ? alphaInk(t, t.variant === 'dark' ? 0.09 : 0.06) : alpha(hue ? UI_HUE_TILE[hue] : color, UI_HUE_WASH[t.variant]) }}>
    <svg source={icon} style={{ width: Math.round(size * 0.54), height: Math.round(size * 0.54), color, flexShrink: 0 }} />
  </div>
}

const MARK = 18
function CheckDisc() {
  const c = useControls()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: MARK, height: MARK, borderRadius: MARK / 2, flexShrink: 0, backgroundColor: c.check.on }}><svg source={N.check} style={{ width: 11, height: 11, color: c.check.tick }} /></div>
}

/** One on its own; between the parts of a column it is the line above the next (`uiRuled`). */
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
  const pad = fitSegments(titles, width), options = titles.map((label, i) => ({ value: String(i), label })), pick = (value: string) => setPicked(Number(value))
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
    {pad === null ? <div style={{ display: 'flex', flexDirection: 'row' }}><Select testId={`ui-${node.id}-tabs`} label={str(node.props, 'label', 'Tabs')} width={Math.min(FIELD_WIDTH, width)} value={String(index)} onValueChange={pick} options={options} /></div>
      : <Segmented size="md" tone="neutral" testId={`ui-${node.id}-tabs`} aria-label={str(node.props, 'label', 'Tabs')} segmentPadX={pad} value={String(index)} onChange={pick} options={options} />}
    {current && <Tab key={current.id} node={current} />}
  </div>
}

export function Tab({ node }: { node: UiElement }) {
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Flow nodes={node.children} /></div>
}
