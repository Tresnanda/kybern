// One choice of several: a 14/500 title and an optional 13 px secondary description. The chosen row is filled, like a chosen
// menu row; there is no radio mark. The whole row is the hit area. The caller wraps rows in `role="radiogroup"`.
import type { StyleDesc } from '@gpuix/react'
import { useState, type ReactNode } from 'react'
import { Label, rest, useTheme } from '../ui.tsx'
import { useControls } from './controls.ts'
import { menuFill } from './menuRow.tsx'

export function RadioRow({ checked, title, description, onSelect, disabled = false, children, testId, style }: {
  checked: boolean
  title: string
  description?: string
  onSelect: () => void
  disabled?: boolean
  /** Extra content under the text (an answer field). */
  children?: ReactNode
  testId?: string
  style?: StyleDesc
}) {
  const t = useTheme()
  const c = useControls()
  const [hover, setHover] = useState(false)
  return (
    <div
      testId={testId} role="radio" aria-checked={checked} aria-label={title} aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : 0}
      onMouseEnter={disabled ? undefined : () => setHover(true)}
      onMouseLeave={disabled ? undefined : () => setHover(false)}
      onClick={disabled ? undefined : onSelect}
      onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onSelect() }}
      style={{
        display: 'flex', alignItems: 'flex-start', paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8, borderRadius: 8, opacity: disabled ? 0.5 : 1, cursor: disabled ? 'default' : 'pointer',
        ...menuFill(t, { selected: checked }),
        ...(disabled ? {} : { hover: menuFill(t, { selected: checked, active: true }), focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }),
        ...style,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <Label color={rest(t, checked || hover)} size={14} lineHeight={20} weight={500} style={{ pointerEvents: 'none' }}>{title}</Label>
        {description && <Label color={t.textTertiary} size={13} lineHeight={19} style={{ pointerEvents: 'none' }}>{description}</Label>}
        {children}
      </div>
    </div>
  )
}
