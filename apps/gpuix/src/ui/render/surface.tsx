// The one raised surface of a block: a quiet ink fill, no border. Cards, choices, project rows and disclosures share it, so a
// block reads as one family, and a surface never sits inside another: a part that would draw its own inside a card is told so
// (`useInset`) and draws flat, separated by space or a hairline.
import { createContext, useContext, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import { useControls } from '../../kit/controls.ts'
import { alpha } from '../../transcript/kit.tsx'
import type { Theme } from '../../theme.ts'
import { ink, useTheme } from '../../ui.tsx'
import { Available, useAvailable } from './width.tsx'

export const SURFACE = { radius: 12, padX: 14, padY: 12 } as const
/** A well inside a surface (code in a card): the surface's radius less the padding around it, never sharper than 6. */
export const WELL_RADIUS = 8

/** Neutral surfaces are ink alphas, so they composite on Solid, on whole-window glass and in either theme. */
export const surfaceFill = (t: Theme) => ink(t, t.variant === 'dark' ? 0.052 : 0.036)
export const hairline = (t: Theme) => (t.contrast ? t.border : ink(t, t.variant === 'dark' ? 0.085 : 0.075))
export const rowHover = (t: Theme) => ink(t, t.variant === 'dark' ? 0.045 : 0.035)
export const rowPress = (t: Theme) => ink(t, t.variant === 'dark' ? 0.09 : 0.075)
/** A status surface: the colour at a wash. */
export const tintFill = (t: Theme, color: string) => alpha(color, t.variant === 'dark' ? 0.14 : 0.08)

const Inset = createContext(false)
/** True inside a surface: draw flat. */
export const useInset = () => useContext(Inset)

export function Surface({ children, testId, fill, edge, padded = false, style, role }: { children: ReactNode; testId?: string; fill?: string; /** The outline Increase contrast draws. */ edge?: string; padded?: boolean; style?: StyleDesc; role?: string }) {
  const t = useTheme()
  const width = useAvailable()
  return <div testId={testId} role={role} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, borderRadius: SURFACE.radius, overflow: 'hidden', backgroundColor: fill ?? surfaceFill(t),
    ...(t.contrast ? { borderWidth: 1, borderColor: edge ?? t.border } : {}),
    ...(padded ? { paddingLeft: SURFACE.padX, paddingRight: SURFACE.padX, paddingTop: SURFACE.padY, paddingBottom: SURFACE.padY } : {}), ...style }}>
    <Inset.Provider value={true}><Available width={width - (padded ? SURFACE.padX * 2 : 0)}>{children}</Available></Inset.Provider>
  </div>
}

/** The line between two rows of a surface, starting at their text. */
export function RowLine({ inset = SURFACE.padX }: { inset?: number }) {
  const t = useTheme()
  return <div style={{ height: 1, flexShrink: 0, marginLeft: inset, backgroundColor: hairline(t) }} />
}

/** States of a whole-row control: a step of fill under the pointer, a further one while pressed, the accent ring from the
 *  keyboard. Rows are wide, so they never scale (`motion/press.ts`). */
export function useRowStates(enabled = true): StyleDesc {
  const t = useTheme()
  const c = useControls()
  return enabled ? { cursor: 'pointer', hover: { backgroundColor: rowHover(t) }, active: { backgroundColor: rowPress(t) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } } : {}
}

/** The corners of a row that touch its surface's, so a hover fill and a focus ring follow the surface's shape. */
export function rowCorners(first: boolean, last: boolean): StyleDesc {
  const top = first ? SURFACE.radius : 0, bottom = last ? SURFACE.radius : 0
  return { borderTopLeftRadius: top, borderTopRightRadius: top, borderBottomLeftRadius: bottom, borderBottomRightRadius: bottom }
}
