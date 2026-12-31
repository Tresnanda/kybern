// Whether one machine has a thing (a skill, a plugin): its letter, full where it has it, faint where it doesn't, with an amber dot
// for a different version. The words are in the tooltip.
import { toneColor } from '../kit/tone.ts'
import { useControls } from '../kit/controls.ts'
import { Tip } from '../nav/overlay.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { useTheme } from '../ui.tsx'
import { glyphOfMachine } from './index.ts'

const WORDS = { same: 'Has it', different: 'Has a different version', missing: 'Doesn’t have it', unknown: 'Didn’t report' }

export function MachineCell({ machine, state, pending = false }: { machine: { id: string; name: string }; state: keyof typeof WORDS; /** A copy is on its way there. */ pending?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const has = state === 'same' || state === 'different'
  const words = pending ? 'A copy is on its way' : WORDS[state]
  return <Tip label={`${machine.name} · ${words}`}>
    <div aria-label={`${machine.name}: ${words}`} style={{ display: 'flex', position: 'relative', width: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ display: 'flex', opacity: has ? 1 : 0.28 }}><MachineBadge glyph={glyphOfMachine(machine.id)} size={18} /></div>
      {state === 'different' && <div style={{ position: 'absolute', right: 0, bottom: 0, width: 8, height: 8, borderRadius: 4, borderWidth: 1.5, borderColor: t.v('--popover'), backgroundColor: toneColor(t, 'warning') }} />}
      {pending && <div style={{ position: 'absolute', right: 0, bottom: 0, width: 8, height: 8, borderRadius: 4, borderWidth: 1.5, borderColor: t.v('--popover'), backgroundColor: c.accent }} />}
    </div>
  </Tip>
}
