// Machines to choose from, one or several, as a list: the names stand in one column and what sets a machine apart (offline, doesn't have the
// project) at the end of its row. Several get checkboxes between hairlines; the one chosen is a filled row. The sheets that send work to another machine share it.
import { Children, type ReactNode } from 'react'
import { useControls } from '../kit/controls.ts'
import { Checkbox } from '../kit/Checkbox.tsx'
import { menuFill } from '../kit/menuRow.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { Label, rest, useTheme } from '../ui.tsx'
import { glyphOfMachine } from './index.ts'

export function MachineChoices({ label, multiple = false, children }: { label: string; multiple?: boolean; children: ReactNode }) {
  const c = useControls()
  return <div role={multiple ? 'group' : 'radiogroup'} aria-label={label} style={{ display: 'flex', flexDirection: 'column', borderRadius: 10, borderWidth: 1, borderColor: c.ink(0.1), overflow: 'hidden', ...(multiple ? {} : { padding: 4, gap: 1 }) }}>
    {Children.toArray(children).map((row, i) => <div key={i} style={{ display: 'flex', flexDirection: 'column' }}>
      {multiple && i > 0 && <div style={{ height: 1, marginLeft: 42, backgroundColor: c.ink(0.07) }} />}
      {row}
    </div>)}
  </div>
}

export function MachineChoice({ machineId, name, online, detail, checked, multiple = false, disabled = false, selectable = true, testId, onSelect }: {
  machineId: string; name: string; online: boolean; detail?: string; checked: boolean; /** Several can be chosen: a checkbox, and `onSelect` turns it on or off. */ multiple?: boolean; disabled?: boolean; /** False for one that can't be chosen: it says why instead of having a radio. */ selectable?: boolean; testId: string; onSelect: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const off = disabled || !selectable
  return <div testId={testId} role={multiple ? 'checkbox' : 'radio'} aria-checked={checked} aria-label={detail ? `${name}, ${detail}` : name} aria-disabled={off || undefined} tabIndex={off ? -1 : 0}
    onClick={off ? undefined : onSelect}
    onKeyDown={(e) => { if (!off && (e.key === 'enter' || e.key === 'space')) onSelect() }}
    style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: multiple ? 40 : 34, paddingLeft: multiple ? 12 : 8, paddingRight: multiple ? 12 : 8, cursor: off ? 'default' : 'pointer', ...(multiple ? {} : { borderRadius: 7, ...menuFill(t, { selected: checked }) }), ...(off ? {} : { hover: multiple ? { backgroundColor: c.ink(0.04) } : menuFill(t, { selected: checked, active: true }), focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } }) }}>
    <div style={{ display: 'flex', flexShrink: 0, opacity: online ? 1 : 0.55 }}><MachineBadge glyph={glyphOfMachine(machineId)} size={20} /></div>
    <Label color={selectable ? rest(t, checked) : t.textTertiary} size={14} lineHeight={20} weight={500} truncate style={{ flexGrow: 1, pointerEvents: 'none' }}>{name}</Label>
    {detail && <Label color={t.textTertiary} size={13} lineHeight={18} style={{ flexShrink: 0, pointerEvents: 'none' }}>{detail}</Label>}
    {selectable && multiple && <div style={{ display: 'flex', flexShrink: 0, pointerEvents: 'none' }}><Checkbox checked={checked} disabled={disabled} aria-label={name} /></div>}
  </div>
}
