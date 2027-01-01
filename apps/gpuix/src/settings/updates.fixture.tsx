// Settings › Machines while every machine updates, or is done (`UPDATE_SHOT=done`): the real rows over made-up machines.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { Section } from './controls.tsx'
import { MachineCardRow } from './Machines.tsx'
import { buildCards } from './machinesModel.ts'
import { beginUpdate, reconcileUpdates } from '../../../../packages/kybern-client/src/updateRun.ts'
import { machineGlyph } from '../../../../packages/kybern-client/src/machineMerge.ts'
import type { MachineCard } from '../../../../packages/kybern-client/src/types.ts'

const done = process.env.UPDATE_SHOT === 'done'
const NEW = '0.36.0', OLD = '0.35.0'
const states = ['updating', 'waiting', 'restarting', 'failed', 'current'] as const
const machines = ['Studio PC', 'Build server', 'MacBook Pro', 'Home server', 'Workstation'].map((name, i) => ({ machine_id: String(i), name, os: i === 2 ? 'macos' : i === 0 ? 'windows' : 'linux', version: OLD, status: 'online', features: ['update.progress.v1'] })) as MachineCard[]
const cards = machines.map((machine, i) => {
  const current = done || states[i] === 'current'
  return { ...machine, version: current ? NEW : OLD, update: { update_id: `attempt-${i}`, current_version: current ? NEW : OLD, target_version: NEW, latest_version: NEW, status: done ? 'current' as const : states[i]!, message: '', checked_at: null, ...(i === 0 && !done ? { download_percent: 64 } : {}), ...(i === 1 && !done ? { busy_thread: 'Review network changes' } : {}) } }
}) as MachineCard[]
const run = reconcileUpdates(beginUpdate(machines), cards)
const rows = cards.map((card, i) => ({ machineId: card.machine_id, name: card.name, status: 'online' as const, offline: false, isLocal: i === 4, glyph: machineGlyph({ machineId: card.machine_id, name: card.name }), showGlyph: true, member: true, paused: false, os: card.os, version: card.version! }))

function Fixture() {
  const t = useTheme()
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, paddingTop: 24 }}>
    <div testId="machines-update-results" style={{ display: 'flex', flexDirection: 'column' }}>
      <Section>{buildCards({ rows, members: cards, infos: {}, behind: new Set(cards.filter((card) => card.version === OLD).map((card) => card.machine_id)) }).map((card) => <MachineCardRow key={card.machineId} card={card} run={run[card.machineId]} busy={false} onRemove={() => {}} />)}</Section>
    </div>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Machine updates', width: 820, height: 520, focus: false })
process.stdin.on('end', () => process.exit(0))
