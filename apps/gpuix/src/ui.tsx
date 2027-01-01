// Shared primitives and the active theme. Sizes mirror the desktop kit: 28px
// rows and controls with a 10px radius, 14px UI text, SF Pro for UI and
// JetBrains Mono for code.
import { plainModelId } from '../../../packages/kybern-client/src/models.ts'
import { spawnSync } from 'node:child_process'
import './locale.ts'
import { createContext, useContext, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import { useGpuix } from '@gpuix/react'
import { useAppearance } from './settings/appearance.ts'
import { installThemeFade } from './motion/themeFade.tsx'
import { useSyncWindowAppearance, useSystemVariant } from './shell/appearance.ts'
import { FONT_UI, THEMES, materialFor, themeFor, type Material, type Theme } from './theme.ts'
import { useAccessibilityDisplay } from './platform/material.ts'
import { resolveScope } from './platform/translucency.ts'
import { DESKTOP_MATERIAL } from './platform/desktopMaterial.ts'
import { useWindowMaterial } from './shell/windowMaterial.ts'
import { REDUCED_MOTION } from './platform/reducedMotion.ts'
import { readSystemVariant } from './platform/systemPrefs.ts'
import { Icon } from './icons.tsx'
import { PROVIDER_IMAGES, PROVIDER_VECTORS } from './providerMarks.ts'
import { EASE } from './motion/tokens.ts'

function systemVariant(): 'dark' | 'light' {
  const forced = process.env.KYBERN_APPEARANCE
  if (forced === 'dark' || forced === 'light') return forced
  // Windows (`AppsUseLightTheme`) and Linux (GNOME `color-scheme`) at launch; GPUI's appearance follows it live (`shell/windowChrome.ts`).
  if (process.platform !== 'darwin') return readSystemVariant() ?? 'light'
  const r = spawnSync('defaults', ['read', '-g', 'AppleInterfaceStyle'], { encoding: 'utf8' })
  return r.stdout?.trim() === 'Dark' ? 'dark' : 'light'
}

export const VARIANT = systemVariant()
/** Reduce Motion, followed live (`platform/reducedMotion.ts`). */
export { REDUCED_MOTION }
/** Strong ease-out for UI entering or moving (Emil Kowalski's `--ease-out`). */
export const EASE_OUT: [number, number, number, number] = [...EASE.out]

const ThemeContext = createContext<Theme>(THEMES[VARIANT])
// The surfaces that follow the glass opacities live apart from the theme: a slider step changes this value and re-renders its readers only.
const MaterialContext = createContext<Material>(materialFor(VARIANT, 'none', 100))
export const ThemeProvider = ({ children }: { children: ReactNode }) => {
  const prefs = useAppearance()
  // "System" follows macOS live (`shell/appearance.ts`); KYBERN_APPEARANCE pins a variant.
  const system = useSystemVariant(VARIANT)
  const forced = process.env.KYBERN_APPEARANCE === 'light' || process.env.KYBERN_APPEARANCE === 'dark'
  const variant = forced ? VARIANT : prefs.theme === 'system' ? system : prefs.theme
  // The window material is per theme variant (`platform/translucency.ts`); Reduce transparency and Increase contrast win.
  const a11y = useAccessibilityDisplay()
  const material = prefs.window[variant]
  const scope = resolveScope(material, a11y)
  useSyncWindowAppearance(variant)
  useWindowMaterial(variant, material, scope)
  const theme = themeFor(variant, scope, a11y.increaseContrast, a11y.reduceTransparency)
  const glass = materialFor(variant, scope, material.sidebarOpacity, material.contentOpacity, material.surfaceOpacity, DESKTOP_MATERIAL)
  installThemeFade(useGpuix()?.renderer)
  return <ThemeContext.Provider value={theme}><MaterialContext.Provider value={glass}>{children}</MaterialContext.Provider></ThemeContext.Provider>
}
export const useTheme = () => useContext(ThemeContext)
/** A subtree that reads a variant of the active theme (quiet text lifted on a frosted panel, `frostQuietTheme`). */
export const ThemeScope = ({ theme, children }: { theme: Theme; children: ReactNode }) => <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
/** The frame, panel and content fills and the glass tints (`GlassTokens`), which follow the glass opacities; read the rest from `useTheme`. */
export const useMaterial = () => useContext(MaterialContext)

/** The ink colour at an opacity, like Tailwind's `text-foreground/58`. */
export function ink(t: Theme, alpha: number): string {
  const [r, g, b] = t.variant === 'dark' ? [252, 252, 252] : [13, 13, 13]
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/**
 * A text or glyph colour from the theme's ladder: any strength asked for snaps to the nearest of its four levels, so a screen
 * never mixes a dozen greys. Fills, borders and tracks keep the exact alpha of `ink`.
 */
export function tone(t: Theme, strength: number): string {
  if (strength >= 0.84) return t.text
  if (strength >= 0.62) return t.textSecondary
  return strength >= 0.36 ? t.textTertiary : ink(t, t.levels.quaternary)
}

/**
 * What can be pressed but isn't in use: a destination, a thread, a menu's row, a button in a sheet. Its label rests well below
 * full ink and its glyph further (`REST_LEVELS`), so the eye goes to what is open, chosen, at work or under the pointer (full ink, with a fill or a mark).
 * Titles, what someone wrote and other reading text are not at rest: they keep `t.text`.
 */
export const rest = (t: Theme, lit = false): string => (lit ? t.text : t.textRest)
export const restIcon = (t: Theme, lit = false): string => (lit ? t.text : t.iconTertiary)

export function Label({
  children,
  color,
  size = 14,
  lineHeight,
  weight,
  font = FONT_UI,
  truncate,
  style,
  paintAnimation,
  ref,
}: {
  children: ReactNode
  color: string
  size?: number
  lineHeight?: number
  weight?: number
  font?: string
  truncate?: boolean
  style?: StyleDesc
  ref?: import('react').Ref<import('@gpuix/react').PublicInstance>
  /** `shimmer` with `highlight`: a band of that colour sweeps across the text (`.t-shimmer`); without it, a brightness pulse. `hue`: a hue loop. */
  paintAnimation?: { kind: 'shimmer' | 'pop' | 'hue'; cycleMs: number; delayMs?: number; highlight?: string }
}) {
  return (
    <text ref={ref}
      {...(paintAnimation ? { paintAnimation } : {})}
      style={{
        color,
        // UI labels also appear in anchored overlays outside the app root.
        userSelect: 'none',
        fontSize: size,
        fontFamily: font,
        ...(lineHeight ? { lineHeight } : {}),
        ...(weight ? { fontWeight: weight } : {}),
        ...(truncate
          ? { whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', minWidth: 0, flexShrink: 1 }
          : {}),
        ...style,
      }}
    >
      {children}
    </text>
  )
}

/** `quiet`: in a list of threads, where the titles are what people read. */
export function ProviderMark({ kind, size = 14, tone = 'default', quiet = false }: { kind: string; size?: number; tone?: 'default' | 'header'; quiet?: boolean }) {
  const t = useTheme()
  const rest = quiet && !t.contrast ? 0.7 : 1
  const style = { width: size, height: size, flexShrink: 0, pointerEvents: 'none' as const, opacity: rest }
  if (kind === 'opencode') return <img src={PROVIDER_IMAGES.opencode[t.variant]} objectFit="contain" style={style} />
  if (kind === 'omp' || kind === 'antigravity') return <img src={PROVIDER_IMAGES[kind]} objectFit="contain" style={style} />
  const source = PROVIDER_VECTORS[kind]
  if (source) return <svg source={source} style={{ ...style, color: kind === 'claude-code' || kind === 'claudeAgent' ? '#D97757' : kind === 'codex' && tone === 'header' ? t.textSecondary : t.text, opacity: kind === 'codex' && tone === 'header' ? 0.85 : rest }} />
  return <Icon name="bot" size={size} color={t.iconTertiary} />
}

/** The Kybern mark from `components/kybern/bits.tsx`. */
export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 504 315"><path fill="#000" transform="matrix(0.99941953434 0 0 1.115949597003 0 0)" d="M423.91998 0.59084c105.84003 15.68001 112.56 281.67997-12.31997 281.67997-62.72004 0-101.92002-73.35997-136.64002-92.39998-10.08002-5.04-21.28-7.27999-33.04001-4.48001-34.15999 7.84003-63.27998 67.76001-118.15999 90.15996-8.96 3.36005-20.16 6.72003-33.03999 6.16004-54.88 1.11999-90.72-66.07998-90.72-141.11998 0-75.04001 36.4-142.23999 90.72-140.56 60.47998 0.56 91.84 53.76001 127.12 81.76001 13.43997 10.63998 23.51999 15.67998 37.51999 15.11999 40.88-1.68001 62.16-52.08002 112.55999-82.88 13.44001-7.84 33.04001-15.12 56-13.44z"/></svg>`

/** `claude-opus-5-5` → `Opus 5.5`; other ids are shown as the harness reports them. */
export function modelLabel(id: string | null | undefined): string {
  if (!id) return 'Default model'
  const model = plainModelId(id)
  const claude = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/)
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  return model
    .split('-')
    .map((part) => (/^gpt$/i.test(part) ? 'GPT' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('-')
}

export function clockDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rs = s % 60
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h}h ${rm}m` : `${h}h`
}

