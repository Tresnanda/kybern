import { useLoopRunning } from '../native/loop-visibility.ts'
import { REDUCED_MOTION } from '../ui.tsx'
// The machine filter, a button beside the thread filter (design §5.2) that only exists while more than one machine is known. Its
// tooltip sums the machines up. The choice is per window and kept with the other sidebar preferences.
import { useState } from 'react'
import { useMachines, type MachineRow } from '../machines/index.ts'
import { daemonLinkDown, footerText, LINK_DOWN_TEXT, shownStatus, statusText, statusTone, type Tone } from '../machines/format.ts'
import { useNetwork } from '../machines/network.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, muted } from '../nav/overlay.tsx'
import { setNav, useNav } from '../nav/store.ts'
import { useTheme } from '../ui.tsx'
import { SidebarIconButton } from './rows.tsx'
import { MachineBadge } from './MachineBadge.tsx'

const toneColor = (t: ReturnType<typeof useTheme>, tone: Tone) => (tone === 'good' ? t.green : tone === 'warn' ? t.warning : tone === 'bad' ? t.red : muted(t, 0.4))

export function StatusDot({ tone, busy = false }: { tone: Tone; busy?: boolean }) {
  const loop = useLoopRunning(busy && !REDUCED_MOTION)
  const t = useTheme()
  return <div ref={loop.ref} {...(loop.running ? { paintAnimation: { kind: 'breathe', cycleMs: 1600 } } : {})} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(t, tone), flexShrink: 0 }} />
}

/** The machine the filter names, or `null` for all (a machine that is gone counts as all). */
export function activeMachineFilter(machines: readonly MachineRow[], filter: string | null): MachineRow | null {
  return filter ? machines.find((machine) => machine.machineId === filter) ?? null : null
}

/**
 * The rows as the picker shows them: a machine the daemon reports online reads "Online" (`shownStatus`), and one this
 * app reaches while the daemon here has no session to it is marked (`linkDown`), so it never reads a plain "Online".
 */
export function pickerRows(machines: readonly MachineRow[], cards: readonly { machine_id: string; status: string }[] | undefined): MachineRow[] {
  if (!cards?.length) return machines as MachineRow[]
  const daemon = new Map(cards.map((card) => [card.machine_id, card.status]))
  return machines.map((machine) => {
    const reported = daemon.get(machine.machineId)
    if (daemonLinkDown(machine.status, reported, machine.isLocal)) return { ...machine, linkDown: true }
    const status = shownStatus(machine.status, reported)
    return status === machine.status ? machine : { ...machine, status, offline: false }
  })
}

/** What a picker row says beside the machine's name: nothing while it is online, as most are. */
export function pickerDetail(machine: MachineRow): string | undefined {
  if (machine.linkDown) return LINK_DOWN_TEXT
  if (machine.isLocal) return 'This computer'
  if (machine.status === 'online') return undefined
  return statusText({ status: machine.status, ...(machine.lastSeenAt !== undefined ? { lastSeenAt: machine.lastSeenAt } : {}) }).replace(/^Offline · last seen unknown$/, 'Offline').replace(/^Offline · l/, 'L')
}

export function MachineFilter() {
  const t = useTheme()
  const net = useNetwork()
  const machines = pickerRows(useMachines(), net.status?.members)
  const filter = useNav((s) => s.machineFilter)
  const [open, setOpen] = useState(false)
  // One machine: nothing to choose. Others are added in Settings › Machines.
  if (machines.length < 2) return null
  const chosen = activeMachineFilter(machines, filter)
  const offline = machines.filter((machine) => machine.offline && !machine.paused).length
  const tone: Tone = chosen ? (chosen.linkDown ? 'warn' : statusTone(chosen.status)) : offline || machines.some((machine) => machine.linkDown) ? 'warn' : 'good'
  const choose = (id: string | null) => setNav({ machineFilter: id })
  const waiting = net.status?.outbox.queued ?? 0
  return <div style={{ display: 'flex' }}>
    <Menu testId="machine-filter" open={open} onOpenChange={setOpen} width={304} align="end" trigger={(shown) =>
      <div style={{ position: 'relative', display: 'flex' }}>
        <SidebarIconButton icon={N.laptop} size="sm" glyph={15} label="Filter threads by machine" tooltip={shown ? undefined : chosen ? chosen.name : footerText(machines, waiting)} active={!!chosen || shown}>
          {chosen && <MachineBadge glyph={chosen.glyph} size={16} />}
        </SidebarIconButton>
        {/* Only what needs a look has a dot. */}
        {tone !== 'good' && <div style={{ position: 'absolute', top: 2, right: 2, pointerEvents: 'none' }}><StatusDot tone={tone} /></div>}
      </div>}>
      <MenuLabel>Machines</MenuLabel>
      <MenuItem id="all" testId="machine-filter-all" iconNode={<Icon source={N.laptop} size={16} color={t.text} />} label="All machines" checked={!chosen} onSelect={() => choose(null)} />
      <MenuSeparator />
      {machines.map((machine) => <MenuItem key={machine.machineId} id={machine.machineId} testId={`machine-filter-${machine.machineId}`}
        iconNode={<MachineBadge glyph={machine.glyph} size={16} />} label={machine.name}
        detail={pickerDetail(machine)}
        checked={chosen?.machineId === machine.machineId} onSelect={() => choose(machine.machineId)} />)}
    </Menu>
  </div>
}

/**
 * The sidebar's lists for the machine filter: threads of the chosen machine, and the projects that have a checkout there
 * (free chat always). With no filter, or a machine that is gone, nothing changes and the same arrays come back.
 */
export function filterByMachine<P extends { id: string }, T extends { machineId?: string }>(projects: P[], threads: T[], machineId: string | null, local: string | undefined, machinesOf: (projectId: string) => readonly string[], isFree: (projectId: string) => boolean): { projects: P[]; threads: T[] } {
  if (!machineId) return { projects, threads }
  const owner = (thread: T) => thread.machineId ?? local
  return {
    projects: projects.filter((project) => isFree(project.id) || (machinesOf(project.id).length ? machinesOf(project.id).includes(machineId) : machineId === local)),
    threads: threads.filter((thread) => owner(thread) === machineId),
  }
}
