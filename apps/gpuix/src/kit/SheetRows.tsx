// Rows in a sheet: one filled group with hairlines, as `settings/controls.tsx` `Section` draws them on a page.
import { Children, isValidElement, type ReactNode } from 'react'
import { Hint } from './Dialog.tsx'
import { useControls } from './controls.ts'

export function SheetRows({ label, accessory, testId, children }: { label?: string; accessory?: ReactNode; testId?: string; children: ReactNode }) {
  const c = useControls()
  const rows = Children.toArray(children).filter((row) => row !== '')
  if (!rows.length) return null
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    {label && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 24 }}><Hint>{label}</Hint>{accessory}</div>}
    <div style={{ display: 'flex', flexDirection: 'column', borderRadius: 12, backgroundColor: c.chip.bg }}>
      {rows.map((row, i) => <div key={isValidElement(row) && row.key != null ? row.key : i} style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {i > 0 && <div style={{ position: 'absolute', left: 16, right: 16, top: 0, height: 1, backgroundColor: c.ink(0.07), pointerEvents: 'none' }} />}
        {row}
      </div>)}
    </div>
  </div>
}
