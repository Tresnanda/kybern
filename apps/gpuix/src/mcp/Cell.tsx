// One server in the Tools page's grids.
import type { ReactNode } from 'react'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { RowDetail, RowTitle } from '../settings/type.tsx'
import { useTheme } from '../ui.tsx'

/**
 * One grid cell: the tile, the name and one line, then trailing controls. The pressable part fills the cell up to the trailing
 * controls, which stay siblings so their clicks never open it; without trailing controls the whole cell is the button and `mark`
 * (the "+") sits at its end.
 */
export function Cell({ tile, title, line, trailing, mark, onPress, pressLabel, testId, lit = false, tip, disabled = false }: {
  tile: ReactNode
  title: string
  line: ReactNode
  trailing?: ReactNode
  mark?: ReactNode
  onPress?: () => void
  pressLabel?: string
  testId?: string
  lit?: boolean
  /** A tooltip over the line (where a found server's config is). */
  tip?: string
  disabled?: boolean
}) {
  const t = useTheme()
  const c = useControls()
  const lineNode = tip ? <Tip label={tip} side="bottom" size={18}><div style={{ display: 'flex', minWidth: 0 }}>{line}</div></Tip> : line
  const body = <>
    {tile}
    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <RowTitle truncate>{title}</RowTitle>
      {lineNode}
    </div>
    {mark}
  </>
  const pressable = !!onPress && !disabled
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, minWidth: 0, minHeight: 60, paddingLeft: 8, paddingRight: 8, borderRadius: 12, ...(lit ? { backgroundColor: c.optionSelected } : {}), ...(pressable ? { hover: { backgroundColor: t.hover } } : {}) }}>
    {onPress
      ? <div testId={testId ? `${testId}-open` : undefined} role="button" tabIndex={disabled ? -1 : 0} aria-label={pressLabel} aria-disabled={disabled || undefined} onClick={() => { if (pressable) onPress() }} onKeyDown={(e) => { if (pressable && (e.key === 'enter' || e.key === 'space')) onPress() }} style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: 'stretch', cursor: pressable ? 'pointer' : 'default', opacity: disabled ? 0.55 : 1, borderRadius: 12, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>{body}</div>
      : <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{body}</div>}
    {trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>{trailing}</div>}
  </div>
}

export function Line({ children, color }: { children: string; color?: string }) {
  const t = useTheme()
  return <RowDetail color={color ?? t.textTertiary} truncate>{children}</RowDetail>
}

/** The "+" at the end of a row that adds. */
export function Plus({ busy = false }: { busy?: boolean }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0 }}>
    <Icon source={N.plus} size={16} color={busy ? t.textTertiary : t.textSecondary} />
  </div>
}
