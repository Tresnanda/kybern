// How every menu, picker and list popup draws a row: one set of sizes and one ladder of inks, so the label is the thing that is read
// and everything beside it (icon, description, shortcut, group title) stays a step back. `nav/overlay.tsx`, `composer/Menu.tsx`,
// `Select` and `Combobox` all take their numbers from here; don't write a row height or an icon size in a popup.
import type { StyleDesc } from '@gpuix/react'
import { createContext, useContext, useState, type ReactNode } from 'react'
import { Icon } from '../icons.tsx'
import type { Theme } from '../theme.ts'
import { ink, Label, rest, restIcon, useTheme } from '../ui.tsx'
import { useControls } from './controls.ts'

/** The panel's corner is its row's corner plus the padding between them. */
export const MENU = { radius: 12, pad: 4, rowRadius: 8, row: 30, px: 10, gap: 9, icon: 14, slot: 16, /** No menu is taller: twelve rows, and half of the next to say that it scrolls. */ maxHeight: 384 } as const

/** The row is under the pointer or the keys, or is the current choice: its label and glyph step up (`MenuText`, `MenuIcon`). */
const Lit = createContext(false)
export const MenuLit = Lit.Provider

/** A row's fill: the current choice keeps one, the row under the pointer or the keys has a lighter one. No tick: the fill is the mark. */
export function menuFill(t: Theme, { active = false, selected = false }: { active?: boolean; selected?: boolean }): StyleDesc {
  const dark = t.variant === 'dark'
  if (selected) return { backgroundColor: ink(t, active ? (dark ? 0.14 : 0.105) : dark ? 0.1 : 0.075) }
  return active ? { backgroundColor: ink(t, dark ? 0.055 : 0.04) } : {}
}

/** A row's box. `tall`: a title with a line under it. */
export function menuRow(t: Theme, { active = false, selected = false, disabled = false, tall = false }: { active?: boolean; /** The current choice. */ selected?: boolean; disabled?: boolean; tall?: boolean } = {}): StyleDesc {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: MENU.gap,
    minHeight: MENU.row,
    flexShrink: 0,
    paddingLeft: MENU.px,
    paddingRight: MENU.px,
    paddingTop: tall ? 6 : 1,
    paddingBottom: tall ? 6 : 1,
    borderRadius: MENU.rowRadius,
    opacity: disabled ? 0.6 : 1,
    ...menuFill(t, { active, selected }),
  }
}

/** The kit's glyphs are drawn for 16px and up. Beside regular 14px text in a menu their stroke is lighter, like the text's own. */
const light = new Map<string, string>()
export const lighter = (source: string) => {
  let out = light.get(source)
  if (!out) light.set(source, out = source.replace(/stroke-width="2(?:\.25)?"/g, 'stroke-width="1.85"'))
  return out
}

/** A row's leading glyph. `color` only where the colour says something (a destructive action, Full access). */
export function MenuIcon({ source, color }: { source: string; color?: string }) {
  const t = useTheme()
  const lit = useContext(Lit)
  return <MenuLead><Icon source={lighter(source)} size={MENU.icon} color={color ?? restIcon(t, lit)} /></MenuLead>
}

/** The column a row's mark stands in, so labels line up whether the mark is a glyph, a logo or a machine's letter. */
export function MenuLead({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: MENU.slot, height: MENU.slot, flexShrink: 0, pointerEvents: 'none' }}>{children}</div>
}

/** A row's title, with the line under it where the title alone can't say it. */
export function MenuText({ children, description, color, weight, truncate = true }: { children: string; description?: string | null; color?: string; weight?: 400 | 500; truncate?: boolean }) {
  const t = useTheme()
  const fg = color ?? rest(t, useContext(Lit))
  if (!description) return <Label color={fg} weight={weight} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{children}</Label>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={fg} weight={weight} lineHeight={18} truncate>{children}</Label>
      <Label color={t.textTertiary} size={12} lineHeight={16} truncate={truncate}>{description}</Label>
    </div>
  )
}

/** What stands at the end of a row: a shortcut, a branch, a count. */
export function MenuTrail({ children }: { children: string }) {
  const t = useTheme()
  return <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{children}</Label>
}

/** A row that turns something on or off says which: a small switch at its end. The row is the control; this only shows it. */
export function MenuSwitch({ on }: { on: boolean }) {
  const c = useControls()
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: on ? 'flex-end' : 'flex-start', width: 24, height: 14, padding: 2, borderRadius: 7, flexShrink: 0, pointerEvents: 'none', backgroundColor: on ? c.switch.on : c.switch.off }}>
      <div style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: on ? c.switch.thumb : '#ffffff' }} />
    </div>
  )
}

/** A row that is pressed outside a menu, in a panel or a card. It lights as a menu's row does; `lit` keeps it so (its menu is open). */
export function PressRow({ children, onPress, disabled = false, lit = false, decorative = false, testId, label, expanded, role = 'button', style }: {
  children: ReactNode
  onPress?: () => void
  disabled?: boolean
  lit?: boolean
  /** A menu's trigger: the menu takes the presses. */
  decorative?: boolean
  testId?: string
  label?: string
  expanded?: boolean
  role?: string
  style?: StyleDesc
}) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const live = !disabled && (decorative || !!onPress)
  const active = live && (hover || lit)
  return (
    <div
      testId={testId}
      role={onPress ? role : undefined}
      aria-label={label}
      aria-expanded={expanded}
      tabIndex={onPress && !disabled ? 0 : -1}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={disabled ? undefined : onPress}
      onKeyDown={onPress ? (e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onPress() } : undefined}
      style={{ ...menuRow(t, { active, disabled }), ...(live ? { cursor: 'pointer' } : {}), ...style }}
    >
      <Lit.Provider value={active}>{children}</Lit.Provider>
    </div>
  )
}

/** A group's title. Only where the rows don't already say what they are. */
export function MenuGroup({ children }: { children: ReactNode }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexShrink: 0, paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 7, paddingBottom: 5 }}>
      <Label color={t.textTertiary} size={12} lineHeight={16}>{children as string}</Label>
    </div>
  )
}

/** The line between groups, on the rows' own text edge. */
export function MenuLine() {
  const t = useTheme()
  return <div style={{ height: 1, flexShrink: 0, marginTop: 4, marginBottom: 4, marginLeft: MENU.px, marginRight: MENU.px, backgroundColor: t.borderLight }} />
}
