// The systems of a service in one quiet row, at the end of the line that heads the sizes (Run on) or over them (New sandbox). The
// chosen one is filled. It takes no line of its own where one is there already, so a standard sandbox costs no extra look.
import { sandboxSystemName } from '../../../../packages/kybern-client/src/sandboxSystems.ts'
import type { SandboxSystem } from '../../../../packages/kybern-client/src/types.ts'
import { useControls } from '../kit/controls.ts'
import { Label, useTheme } from '../ui.tsx'

export function SystemChoice({ systems, value, onChange, disabled = false, onKeyDown }: {
  systems: readonly SandboxSystem[]
  value: SandboxSystem
  onChange: (system: SandboxSystem) => void
  disabled?: boolean
  /** Makes it a stop for Tab, where nothing around it has the keys. */
  onKeyDown?: (e: { key?: string; preventDefault?: () => void }) => void
}) {
  const t = useTheme()
  const c = useControls()
  return <div role="radiogroup" aria-label="System" testId="sandbox-systems" {...(onKeyDown ? { tabIndex: 0, onKeyDown } : {})}
    style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0, borderRadius: 7, ...(onKeyDown ? { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 1 } } : {}) }}>
    {systems.map((system) => {
      const on = system === value
      return <div key={system} testId={`sandbox-system-${system}`} role="radio" aria-checked={on} aria-label={sandboxSystemName(system)} onClick={() => { if (!disabled) onChange(system) }}
        style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 7, cursor: 'default', ...(on ? { backgroundColor: c.chip.selBg } : { hover: { backgroundColor: c.ghost.hover } }) }}>
        <Label color={on ? t.text : t.textSecondary} size={12} lineHeight={16} style={{ pointerEvents: 'none', whiteSpace: 'nowrap' }}>{sandboxSystemName(system)}</Label>
      </div>
    })}
  </div>
}
