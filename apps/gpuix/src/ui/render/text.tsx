// Text: Text, Heading, Badge, Icon, Kbd, Code, Callout.
import { Airplane01Icon, Analytics01Icon, AlertCircleIcon, Award01Icon, BedDoubleIcon, BookOpen01Icon, Briefcase01Icon, Bug01Icon, Calendar03Icon, CallIcon, Camera01Icon, Car01Icon, CloudAngledRainIcon, CloudIcon, Coffee01Icon, CpuIcon,
  DatabaseIcon, Dollar01Icon, Dumbbell01Icon, FastWindIcon, FavouriteIcon, FireIcon, Flag01Icon, FlashIcon, GaugeIcon, GiftIcon, GitCommitIcon, Idea01Icon, Layers01Icon, Leaf01Icon, Link01Icon, Location01Icon, LockIcon, Mail01Icon, MinusSignIcon,
  Mortarboard01Icon, MusicNote01Icon, PackageIcon, PaintBrush01Icon, PauseIcon, PlayIcon, Restaurant01Icon, Rocket01Icon, ServerStack01Icon, Shield01Icon, ShoppingCart01Icon, SnowIcon, SourceCodeIcon, StarIcon, Tag01Icon, Target01Icon, TestTube01Icon,
  Train01Icon, UserMultipleIcon, Wallet01Icon, Wrench01Icon } from '@hugeicons/core-free-icons'
import { useMemo } from 'react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { glyph } from '../../icons.tsx'
import { Badge as KitBadge, type BadgeVariant } from '../../kit/Badge.tsx'
import { Kbd as KitKbd } from '../../kit/Kbd.tsx'
import { N } from '../../nav/glyphs.ts'
import { FONT_MONO } from '../../theme.ts'
import { CopyAction } from '../../transcript/bubble.tsx'
import { DiffChunk } from '../../transcript/DiffChunk.tsx'
import { isDiffLanguage } from '../../transcript/diffFence.ts'
import { T } from '../../transcript/glyphs.ts'
import { cachedCodeTheme } from '../../transcript/kit.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { HEADING, HERO, TEXT_SIZE, UI_FONT } from './context.tsx'
import { Figures } from './figures.tsx'
import { Flow } from './flow.tsx'
import { INLINE, InlineRun } from './inline.tsx'
import { LeftOut } from './leftOut.tsx'
import { bool, num, oneOf, onlyText, str, textOf } from './props.ts'
import { Surface, SURFACE, surfaceFill, tintFill, useInset, WELL_RADIUS } from './surface.tsx'
import { INKS, inkColor, textColor, TONES, type UiInk, type UiTone } from './tones.ts'
import { Available, useAvailable } from './width.tsx'

const WEIGHT = { regular: 400, medium: 500, semibold: 600, bold: 700 } as const

export function Text({ node }: { node: UiElement }) {
  const t = useTheme()
  const size = TEXT_SIZE[oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'md')]
  const weight = WEIGHT[oneOf(node.props, 'weight', Object.keys(WEIGHT) as (keyof typeof WEIGHT)[], 'regular')]
  // `neutral` (the catalog's default) is the body ink: only a real tone colours text.
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
  const color = textColor(t, bool(node.props, 'muted') ? 'muted' : tone === 'neutral' ? 'ink' : tone)
  const mono = bool(node.props, 'mono')
  // Text with elements inside (a `Badge` or `Kbd` in a sentence) flows as a line.
  if (!onlyText(node.children)) return <InlineRun nodes={node.children} style={{ color, size: size.size, lineHeight: size.lineHeight, weight }} />
  return <text testId={`ui-${node.id}`} style={{ color, fontSize: mono ? size.size - 1 : size.size, lineHeight: size.lineHeight, fontWeight: weight, fontFamily: mono ? FONT_MONO : UI_FONT, userSelect: 'text', minWidth: 0 }}>{textOf(node.children).trim()}</text>
}

/** A clock, a countdown, a score: only figures and the marks between them. */
const FIGURE = /^[\d:.,/ ]{1,12}$/
export function Heading({ node }: { node: UiElement }) {
  const t = useTheme()
  const n = Math.max(1, Math.min(3, Math.round(num(node.props, 'level', 2)))) as 1 | 2 | 3
  const level = HEADING[n]
  const text = textOf(node.children).trim() || str(node.props, 'title', '')
  if (n === 1 && FIGURE.test(text) && /\d/.test(text)) return <Figures testId={`ui-${node.id}`} text={text} color={t.text} {...HERO} />
  return <text testId={`ui-${node.id}`} role="heading" style={{ color: t.text, fontSize: level.size, lineHeight: level.lineHeight, fontWeight: level.weight, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0 }}>{text}</text>
}

const BADGE: Record<UiTone, BadgeVariant> = { neutral: 'secondary', info: 'info', accent: 'info', success: 'success', warning: 'warning', danger: 'error' }
export function Badge({ node }: { node: UiElement }) {
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const t = useTheme()
  const icon = iconSource(str(node.props, 'icon'))
  return <div style={{ display: 'flex', flexDirection: 'row' }}><KitBadge testId={`ui-${node.id}`} variant={BADGE[tone]} color={tone === 'info' || tone === 'accent' ? inkColor(t, tone) : textColor(t, tone)} {...(icon ? { icon } : {})} style={{ height: 22, paddingLeft: icon ? 7 : 9, paddingRight: 9, borderRadius: 11 }}>{textOf(node.children).trim() || str(node.props, 'label', '')}</KitBadge></div>
}

/** The names an agent may use for `Icon`; anything else draws nothing. */
const ICON_NAMES: Record<string, string> = {
  check: N.check, x: N.x, close: N.x, alert: N.alert, warning: N.alert, info: N.info, clock: N.clock, time: N.clock,
  file: N.file, folder: N.folder, branch: N.branch, repo: N.repo, 'pull-request': N.pullRequest, pr: N.pullRequest,
  terminal: T.terminal, search: N.search, sun: N.sun, moon: N.moon, globe: N.globe, eye: N.eye, key: T.key, plus: N.plus,
  'arrow-right': N.arrowRight, 'arrow-left': N.arrowLeft, 'arrow-up': N.arrowUp, 'arrow-down': N.arrowDown,
  'chevron-right': N.chevronRight, 'chevron-down': N.chevronDown, refresh: N.refresh, user: N.users, users: glyph(UserMultipleIcon),
  pencil: N.pencil, edit: N.pencil, trash: N.trash, pin: N.pin, note: N.note, task: N.tasks, tasks: N.tasks,
  github: T.github, question: T.question, brain: T.brain, robot: T.robot, bot: T.robot, copy: T.copy, laptop: N.laptop,
  stop: N.stop, external: N.external, filter: N.filter, settings: N.settings, bell: N.bell, home: N.home,
  minus: glyph(MinusSignIcon), error: glyph(AlertCircleIcon), calendar: glyph(Calendar03Icon), commit: glyph(GitCommitIcon),
  star: glyph(StarIcon), heart: glyph(FavouriteIcon), cloud: glyph(CloudIcon), rain: glyph(CloudAngledRainIcon), snow: glyph(SnowIcon),
  wind: glyph(FastWindIcon), link: glyph(Link01Icon), lock: glyph(LockIcon), bolt: glyph(FlashIcon), chart: glyph(Analytics01Icon),
  play: glyph(PlayIcon), pause: glyph(PauseIcon),
  'map-pin': glyph(Location01Icon), location: glyph(Location01Icon), car: glyph(Car01Icon), plane: glyph(Airplane01Icon), train: glyph(Train01Icon), bed: glyph(BedDoubleIcon),
  food: glyph(Restaurant01Icon), coffee: glyph(Coffee01Icon), book: glyph(BookOpen01Icon), music: glyph(MusicNote01Icon), camera: glyph(Camera01Icon), mail: glyph(Mail01Icon), phone: glyph(CallIcon),
  shield: glyph(Shield01Icon), database: glyph(DatabaseIcon), server: glyph(ServerStack01Icon), cpu: glyph(CpuIcon), bug: glyph(Bug01Icon), rocket: glyph(Rocket01Icon), package: glyph(PackageIcon), gift: glyph(GiftIcon),
  trophy: glyph(Award01Icon), flag: glyph(Flag01Icon), tag: glyph(Tag01Icon), money: glyph(Dollar01Icon), cart: glyph(ShoppingCart01Icon), code: glyph(SourceCodeIcon), idea: glyph(Idea01Icon), target: glyph(Target01Icon),
  leaf: glyph(Leaf01Icon), fire: glyph(FireIcon), flask: glyph(TestTube01Icon), school: glyph(Mortarboard01Icon), work: glyph(Briefcase01Icon), tool: glyph(Wrench01Icon), wallet: glyph(Wallet01Icon), fitness: glyph(Dumbbell01Icon),
  layers: glyph(Layers01Icon), gauge: glyph(GaugeIcon), paint: glyph(PaintBrush01Icon),
}
export const ICON_LIST = Object.keys(ICON_NAMES)
export const iconSource = (name: string | undefined) => (name ? ICON_NAMES[name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()] : undefined)

export function Icon({ node }: { node: UiElement }) {
  const t = useTheme()
  const source = iconSource(str(node.props, 'name'))
  if (!source) return null
  const size = TEXT_SIZE[oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'md')].size + 2
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'muted')
  const ink: UiInk = tone === 'neutral' ? 'muted' : tone
  return <svg source={source} style={{ width: size, height: size, flexShrink: 0, color: inkColor(t, ink) }} />
}

export function Kbd({ node }: { node: UiElement }) {
  const text = textOf(node.children).trim() || str(node.props, 'keys', '')
  const keys = text.includes('+') ? text.split('+').map(k => k.trim()).filter(Boolean) : text.split(/\s+/).filter(Boolean)
  return keys.length ? <div style={{ display: 'flex', flexDirection: 'row' }}><KitKbd keys={keys} /></div> : null
}

/** Code on its own: the transcript's code surface with every corner round (no header), and Copy where the eye ends. */
export function Code({ node }: { node: UiElement }) {
  const t = useTheme()
  const inset = useInset()
  const text = (str(node.props, 'code') ?? textOf(node.children)).replace(/^\n+|\s+$/g, '')
  const language = str(node.props, 'lang') ?? str(node.props, 'language')
  // Copy takes the whole of it; the page draws a screenful or ten.
  const lines = useMemo(() => text.split('\n'), [text])
  const shown = lines.length > UI_DRAW.codeLines ? lines.slice(0, UI_DRAW.codeLines).join('\n') : text
  const one = lines.length === 1
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: one ? 'center' : 'flex-start', minWidth: 0, borderRadius: inset ? WELL_RADIUS : SURFACE.radius - 2, overflow: 'hidden', backgroundColor: t.codeSurface, ...(t.contrast ? { borderWidth: 1, borderColor: t.border } : {}) }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
      {isDiffLanguage(language) ? <DiffChunk text={shown} wrap first last />
        : <CodeText text={shown} {...(language ? { language } : {})} style={{ paddingTop: 7, paddingBottom: 7, paddingLeft: 12 }} />}
      {shown !== text && <div style={{ display: 'flex', paddingLeft: 12, paddingBottom: 9 }}><LeftOut shown={UI_DRAW.codeLines} total={lines.length} noun="lines" /></div>}
    </div>
    <div style={{ display: 'flex', flexShrink: 0, padding: 5 }}><CopyAction testId={`ui-${node.id}-copy`} text={text} /></div>
  </div>
}

/** Highlighted code with the transcript's face and leading, and no surface of its own. */
export function CodeText({ text, language, style, wrap = true }: { text: string; language?: string; style?: object; wrap?: boolean }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...style }}><code softWrap={wrap} code={text} {...(language ? { language } : {})} theme={cachedCodeTheme(t, language)} style={{ minWidth: 0, userSelect: 'text' }} /></div>
}

const isInline = (node: { type: string }) => INLINE.has(node.type)
const CALLOUT_ICON: Record<string, string> = { info: N.info, success: N.circleCheck, warning: N.alert, danger: N.alert }
/** A remark set apart: a wash and one glyph in its tone. `info` is the everyday one, so it stays neutral and the colours keep
 *  their meaning. Inside a card or a disclosure it drops the wash: the glyph is enough. */
export function Callout({ node }: { node: UiElement }) {
  const t = useTheme()
  const inset = useInset()
  const width = useAvailable()
  const tone = oneOf(node.props, 'tone', ['info', 'success', 'warning', 'danger'] as const, 'info')
  const title = str(node.props, 'title')
  const color = inkColor(t, tone)
  const row = <div testId={inset ? `ui-${node.id}` : undefined} style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
    <svg source={CALLOUT_ICON[tone]!} style={{ width: 16, height: 16, marginTop: 3, flexShrink: 0, color }} />
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
      {title && <text style={{ color: t.text, fontSize: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, fontWeight: 600, fontFamily: UI_FONT, userSelect: 'text', ...(node.children.some(c => c.kind === 'element' && c.type !== 'Text' && !isInline(c)) ? { marginBottom: 6 } : {}) }}>{title}</text>}
      <Available width={width - 26 - (inset ? 0 : SURFACE.padX * 2)}><Flow nodes={node.children} /></Available>
    </div>
  </div>
  if (inset) return row
  return <Surface testId={`ui-${node.id}`} fill={tone === 'info' ? surfaceFill(t) : tintFill(t, color)} edge={color} padded style={{ paddingTop: 12, paddingBottom: 12 }}>{row}</Surface>
}
