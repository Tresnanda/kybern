// Text: Text, Heading, Badge, Icon, Kbd, Code, Callout.
import { Analytics01Icon, AlertCircleIcon, Calendar03Icon, CloudAngledRainIcon, CloudIcon, FastWindIcon, FavouriteIcon, FlashIcon, GitCommitIcon, Link01Icon, LockIcon, MinusSignIcon, SnowIcon, StarIcon } from '@hugeicons/core-free-icons'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { glyph } from '../../icons.tsx'
import { Badge as KitBadge, type BadgeVariant } from '../../kit/Badge.tsx'
import { Card as KitCard } from '../../kit/Card.tsx'
import { Kbd as KitKbd } from '../../kit/Kbd.tsx'
import { N } from '../../nav/glyphs.ts'
import { FONT_MONO } from '../../theme.ts'
import { T } from '../../transcript/glyphs.ts'
import { CodeChunk } from '../../transcript/markdown.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { GAP, HEADING, TEXT_SIZE, UI_FONT } from './context.tsx'
import { UiChildren } from './Node.tsx'
import { bool, num, oneOf, onlyText, str, textOf } from './props.ts'
import { INKS, inkColor, kitTone, TONES, type UiInk, type UiTone } from './tones.ts'

const WEIGHT = { regular: 400, medium: 500, semibold: 600, bold: 700 } as const

export function Text({ node }: { node: UiElement }) {
  const t = useTheme()
  const size = TEXT_SIZE[oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'md')]
  const weight = WEIGHT[oneOf(node.props, 'weight', Object.keys(WEIGHT) as (keyof typeof WEIGHT)[], 'regular')]
  // `neutral` (the catalog's default) is the body ink: only a real tone colours text.
  const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
  const ink: UiInk = bool(node.props, 'muted') ? 'muted' : tone === 'neutral' ? 'ink' : tone
  const mono = bool(node.props, 'mono')
  // Text with elements inside (a `Badge` or `Kbd` in a sentence) flows as a wrapping row.
  if (!onlyText(node.children)) {
    return <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: GAP.xs, minWidth: 0 }}><UiChildren nodes={node.children} /></div>
  }
  return <text testId={`ui-${node.id}`} style={{ color: inkColor(t, ink), fontSize: mono ? size.size - 1 : size.size, lineHeight: size.lineHeight, fontWeight: weight, fontFamily: mono ? FONT_MONO : UI_FONT, userSelect: 'text', minWidth: 0 }}>{textOf(node.children).trim()}</text>
}

export function Heading({ node }: { node: UiElement }) {
  const t = useTheme()
  const level = HEADING[Math.max(1, Math.min(3, Math.round(num(node.props, 'level', 2)))) as 1 | 2 | 3]
  return <text testId={`ui-${node.id}`} role="heading" style={{ color: t.text, fontSize: level.size, lineHeight: level.lineHeight, fontWeight: level.weight, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0 }}>{textOf(node.children).trim() || str(node.props, 'title', '')}</text>
}

const BADGE: Record<UiTone, BadgeVariant> = { neutral: 'secondary', info: 'info', accent: 'info', success: 'success', warning: 'warning', danger: 'error' }
export function Badge({ node }: { node: UiElement }) {
  const tone = oneOf<UiTone>(node.props, 'tone', TONES, 'neutral')
  const icon = iconSource(str(node.props, 'icon'))
  return <div style={{ display: 'flex', flexDirection: 'row' }}><KitBadge testId={`ui-${node.id}`} variant={BADGE[tone]} {...(icon ? { icon } : {})}>{textOf(node.children).trim() || str(node.props, 'label', '')}</KitBadge></div>
}

/** The names an agent may use for `Icon`; anything else draws nothing. */
const ICON_NAMES: Record<string, string> = {
  check: N.check, x: N.x, close: N.x, alert: N.alert, warning: N.alert, info: N.info, clock: N.clock, time: N.clock,
  file: N.file, folder: N.folder, branch: N.branch, repo: N.repo, 'pull-request': N.pullRequest, pr: N.pullRequest,
  terminal: T.terminal, search: N.search, sun: N.sun, moon: N.moon, globe: N.globe, eye: N.eye, key: T.key, plus: N.plus,
  'arrow-right': N.arrowRight, 'arrow-left': N.arrowLeft, 'arrow-up': N.arrowUp, 'arrow-down': N.arrowDown,
  'chevron-right': N.chevronRight, 'chevron-down': N.chevronDown, refresh: N.refresh, user: N.users, users: N.users,
  pencil: N.pencil, edit: N.pencil, trash: N.trash, pin: N.pin, note: N.note, task: N.tasks, tasks: N.tasks,
  github: T.github, question: T.question, brain: T.brain, robot: T.robot, bot: T.robot, copy: T.copy, laptop: N.laptop,
  stop: N.stop, external: N.external, filter: N.filter, settings: N.settings, bell: N.bell, home: N.home,
  minus: glyph(MinusSignIcon), error: glyph(AlertCircleIcon), calendar: glyph(Calendar03Icon), commit: glyph(GitCommitIcon),
  star: glyph(StarIcon), heart: glyph(FavouriteIcon), cloud: glyph(CloudIcon), rain: glyph(CloudAngledRainIcon), snow: glyph(SnowIcon),
  wind: glyph(FastWindIcon), link: glyph(Link01Icon), lock: glyph(LockIcon), bolt: glyph(FlashIcon), chart: glyph(Analytics01Icon),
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

export function Code({ node }: { node: UiElement }) {
  const text = (str(node.props, 'code') ?? textOf(node.children)).replace(/^\n+|\s+$/g, '')
  const language = str(node.props, 'lang') ?? str(node.props, 'language')
  // A one-liner inside a sentence reads as inline code; anything longer is a block.
  if (bool(node.props, 'inline')) return <InlineCode text={text} />
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><CodeChunk text={text} {...(language ? { language } : {})} wrap={true} /></div>
}

function InlineCode({ text }: { text: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', paddingLeft: 4, paddingRight: 4, borderRadius: 5, backgroundColor: t.codeSurface }}><Label color={t.text} size={13} font={FONT_MONO}>{text}</Label></div>
}

const CALLOUT_ICON: Record<string, string> = { info: N.info, success: N.circleCheck, warning: N.alert, danger: N.alert }
export function Callout({ node }: { node: UiElement }) {
  const t = useTheme()
  const tone = oneOf(node.props, 'tone', ['info', 'success', 'warning', 'danger'] as const, 'info')
  const title = str(node.props, 'title')
  const color = inkColor(t, tone)
  return <KitCard testId={`ui-${node.id}`} tone={kitTone(tone)} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingTop: 11, paddingBottom: 11 }}>
    <svg source={CALLOUT_ICON[tone]!} style={{ width: 16, height: 16, marginTop: 3, flexShrink: 0, color }} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: GAP.xs, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      {title && <text style={{ color: t.text, fontSize: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, fontWeight: 600, fontFamily: UI_FONT, userSelect: 'text' }}>{title}</text>}
      <UiChildren nodes={node.children} />
    </div>
  </KitCard>
}
