// Rows in a sheet: one filled group with hairlines, as `settings/controls.tsx` `Section` draws them on a page. Search lands on a row
// here as it does on a page (`settings/anchor.ts`): the sheet is open by then, so the row only shows its tint.
import { Children, isValidElement, useRef, useState, type ReactNode } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { EASE } from '../motion/tokens.ts'
import { RowPlace } from '../settings/anchor.ts'
import { Hint } from './Dialog.tsx'
import { useControls } from './controls.ts'

export function SheetRows({ label, accessory, testId, children }: { label?: string; accessory?: ReactNode; testId?: string; children: ReactNode }) {
  const c = useControls()
  const rows = Children.toArray(children).filter((row) => row !== '')
  if (!rows.length) return null
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    {label && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 24 }}><Hint>{label}</Hint>{accessory}</div>}
    <div style={{ display: 'flex', flexDirection: 'column', borderRadius: 12, backgroundColor: c.chip.bg }}>
      {rows.map((row, i) => <SheetRow key={isValidElement(row) && row.key != null ? row.key : i} first={i === 0} last={i === rows.length - 1}>{row}</SheetRow>)}
    </div>
  </div>
}

function SheetRow({ first, last, children }: { first: boolean; last: boolean; children: ReactNode }) {
  const c = useControls()
  const block = useRef<PublicInstance>(null)
  const [lit, light] = useState(false)
  const [tinted, setTinted] = useState(false)
  if (lit && !tinted) setTinted(true)
  const [place] = useState(() => ({ reveal: () => { block.current?.scrollIntoView?.() }, light }))
  const top = first ? 12 : 0, bottom = last ? 12 : 0
  return <div ref={block} style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
    {!first && <div style={{ position: 'absolute', left: 16, right: 16, top: 0, height: 1, backgroundColor: c.ink(0.07), pointerEvents: 'none' }} />}
    <RowPlace.Provider value={place}>{children}</RowPlace.Provider>
    {tinted && <div paintTransform={{ initial: { opacity: 0 }, animate: { opacity: lit ? 1 : 0 }, transition: { duration: lit ? 0.2 : 0.4, ease: [...EASE.out] } }} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderTopLeftRadius: top, borderTopRightRadius: top, borderBottomLeftRadius: bottom, borderBottomRightRadius: bottom, backgroundColor: c.optionSelected, pointerEvents: 'none' }} />}
  </div>
}
