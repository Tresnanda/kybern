// Settings → Machines: the computers of this person, their phones, and two quiet rows, the account and the network. A row says what it is
// and whether it is there; everything else about it is in its sheet (`ComputerSheet.tsx`, `Phones.tsx`, `Connect.tsx`, `NetworkSheet.tsx`),
// and how things connect is asked only where one is added. What needs the person stands at the top of the list it belongs to. Everything
// goes through the `network.*` and `connect.*` RPCs of the machine the user is at; the words come from `machinesModel.ts` and `phonesModel.ts`.
import { createPortal } from '@gpuix/react'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { inNetwork, machineHub, useMachines } from '../machines/index.ts'
import { isUpdating, type UpdateRow } from '../../../../packages/kybern-client/src/updateRun.ts'
import type { OutboxItem } from '../../../../packages/kybern-client/src/types.ts'
import { useConnect } from '../connect/store.ts'
import { configDir } from '../environments/registry.ts'
import { Button } from '../kit/Button.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { cancelOutbox, loadMachineInfo, refreshNetwork, retryMachineUpdate, retryOutbox, useNetwork, useUpdateRun } from '../machines/network.ts'
import { TAILSCALE_DOWNLOAD } from '../machines/NetworkIntro.tsx'
import { dismissNamesHint, namesHintDismissed } from '../machines/notice.ts'
import { N } from '../nav/glyphs.ts'
import { resolveAction } from '../problems/actions.ts'
import { toastProblem } from '../problems/toast.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { ink, useTheme } from '../ui.tsx'
import { EveryMachineButton } from '../updateAll/EveryMachineButton.tsx'
import { useBehind } from '../updateAll/store.ts'
import { useAccess } from './access.ts'
import { AddComputer } from './AddComputer.tsx'
import { aimAt, SettingsLayer, useAimed } from './anchor.ts'
import { ComputerSheet, RemoveComputerDialog } from './ComputerSheet.tsx'
import { AccountSection, AccountSheet } from './Connect.tsx'
import { OpenRow, Section } from './controls.tsx'
import { buildCards, inOrder, nameTrouble, outboxRows, tailscaleTrouble, type MachineCardModel } from './machinesModel.ts'
import { closeMachinesSheet, openMachinesSheet, useMachinesSheet } from './machinesSheet.ts'
import { NetworkSheet } from './NetworkSheet.tsx'
import { addPhone, Phones, PhoneSheet } from './Phones.tsx'
import { accessOf } from './phonesModel.ts'
import { RowDetail } from './type.tsx'

/** Settings that stand in a sheet, by the door that leads to it: search opens the door. */
const IN_SHEET = {
  computer: ['Reachable when Kybern is closed', 'Share clipboard with other computers'],
  account: ['Require approval for new devices', 'Use on this computer'],
  network: ['Join computers over Tailscale', 'Let phones connect over Tailscale', 'Keep all computers on the same version', 'Remember threads of offline computers', 'Check the connection'],
}

export function Machines() {
  const net = useNetwork()
  const updateRun = useUpdateRun()
  const machines = useMachines()
  const connect = useConnect()
  const access = useAccess()
  const sheet = useMachinesSheet()
  const layer = useContext(SettingsLayer)
  useEffect(() => closeMachinesSheet, [])
  const { status } = net
  const account = connect?.allowed ? connect.machines : undefined
  // Each connected machine says what it has; the page asks once per machine each time it connects (one that could not
  // answer before is asked again when it comes back).
  const online = machines.filter((machine) => !machine.offline).map((machine) => machine.machineId).join(',')
  useEffect(() => { for (const id of online.split(',').filter(Boolean)) if (!net.infos[id]) void loadMachineInfo(id) }, [online])
  const behind = useBehind()
  const cards = useMemo(() => inOrder(buildCards({ rows: machines, members: status?.members ?? [], infos: net.infos, behind, ...(account ? { account } : {}), ...(status?.self_machine ? { selfName: status.self_machine.name } : {}) })).map((card) => (updateRun[card.machineId]?.phase === 'restarting' ? { ...card, status: 'Restarting…', tone: 'warn' as const, row: { ...card.row, offline: false } } : card)), [machines, status, net.infos, behind, account, updateRun])
  // A machine the daemon reports online and this app has not reached: open the page, and it is dialed now instead of
  // after its backoff, once per visit (ADE-124).
  const reaching = cards.filter((card) => card.reaching && !card.row.connecting).map((card) => card.machineId).join(',')
  const dialed = useRef(new Set<string>())
  useEffect(() => {
    for (const id of reaching.split(',').filter(Boolean)) {
      if (dialed.current.has(id)) continue
      dialed.current.add(id)
      void machineHub().set.reach(id).catch(() => {})
    }
  }, [reaching])

  const { phones, others } = useMemo(() => accessOf({
    devices: connect?.allowed ? connect.devices : [], waiting: connect?.waiting.map((item) => item.device_id) ?? [], tokens: access.tokens,
    computers: [...cards.map((card) => card.name), ...machines.map((machine) => machine.name), ...(account ?? []).map((machine) => machine.name)],
    computerIds: cards.map((card) => card.machineId),
  }), [connect, access.tokens, cards, machines, account])
  const several = cards.length > 1
  const local = cards.find((card) => card.row.isLocal)
  // Joined over Tailscale, and no account: this person has a way of their own.
  const ownNetwork = !!status?.enabled && !connect?.account && inNetwork(machines).length > 1
  const found = (status?.found ?? []).filter((item) => !item.machine_id || !cards.some((card) => card.machineId === item.machine_id))

  // Search opens the sheet that has the setting, and the row in it lights up. A setting that isn't there now leads to its door.
  const aimed = useAimed()
  useEffect(() => {
    if (!aimed) return
    if (IN_SHEET.network.includes(aimed)) openMachinesSheet({ kind: 'network' })
    else if (IN_SHEET.account.includes(aimed)) { if (connect?.account || connect?.allowed === false) openMachinesSheet({ kind: 'account' }); else aimAt('Kybern Connect') }
    else if (IN_SHEET.computer.includes(aimed)) { if (local) openMachinesSheet({ kind: 'computer', id: local.machineId }) }
    else if (aimed === 'Add computer') { aimAt(null); openMachinesSheet({ kind: 'add' }) }
    else if (aimed === 'Add phone') { aimAt(null); addPhone(connect, ownNetwork) }
  }, [aimed, local?.machineId])
  // A row search looked for that the sheet doesn't have is forgotten with it.
  useEffect(() => { if (!sheet) return; return () => aimAt(null) }, [sheet])

  const open = cards.find((card) => 'id' in (sheet ?? {}) && card.machineId === (sheet as { id: string }).id)
  const phone = sheet?.kind === 'phone' ? phones.find((item) => item.id === sheet.id) : undefined
  const names = new Map(cards.map((card) => [card.machineId, card.name]))
  const tailscale = tailscaleTrouble(status, cards)
  // Asked until it is renamed or put off.
  const [named, setNamed] = useState(() => namesHintDismissed(configDir()))
  const name = named ? null : nameTrouble(cards)
  const shown = sheet?.kind === 'computer' && open ? <ComputerSheet key={open.machineId} card={open} run={updateRun[open.machineId]} several={several} rename={!!sheet.rename} outbox={net.outbox} />
    : sheet?.kind === 'remove-computer' && open ? <RemoveComputerDialog card={open} onAccount={!!account?.some((machine) => machine.id === open.machineId)} others={addedBy(open.machineId)} />
      : phone ? <PhoneSheet phone={phone} />
        : sheet?.kind === 'account' && connect ? <AccountSheet status={connect} />
          : sheet?.kind === 'network' ? <NetworkSheet several={several} names={names} others={others} />
            : sheet?.kind === 'add' ? <AddComputer found={found} ownNetwork={ownNetwork} code={!!sheet.code} /> : null
  function addedBy(id: string) {
    // An older daemon doesn't say who added a computer: then the person picks.
    const added = new Set((status?.members ?? []).filter((member) => member.added_by === id || member.added_by === undefined).map((member) => member.machine_id))
    return cards.filter((card) => card.machineId !== id && !card.row.isLocal && card.member && added.has(card.machineId))
  }

  return <>
    <Section title="Computers" accessory={<>
      {several && <EveryMachineButton scope="kybern" size="md" whenBehind />}
      <Button testId="machines-add-open" icon={N.plus} onClick={() => openMachinesSheet({ kind: 'add' })}>Add computer</Button>
    </>}>
      {net.unavailable && <Notice key="old" id="machines-update-first" quiet title="Update Kybern to add computers" body="This version can’t find other computers yet." action={update()} />}
      {tailscale && <Notice key="tailscale" id="machines-tailscale-off" title={tailscale === 'missing' ? 'Tailscale isn’t installed' : 'Tailscale isn’t running'} body={`${tailscale === 'missing' ? 'Install' : 'Start'} it to reach your other computers.`}
        action={tailscale === 'missing' ? { label: 'Get Tailscale', onClick: () => openUrl(TAILSCALE_DOWNLOAD) } : { label: 'Try again', onClick: () => void refreshNetwork() }} />}
      {name && <Notice key="name" id="machines-name" quiet title={name.kind === 'same' ? `Two computers are called ${name.name}` : `Give ${name.name} a name you know`}
        action={{ label: 'Rename…', onClick: () => openMachinesSheet({ kind: 'computer', id: name.machineId, rename: true }) }}
        secondary={{ label: 'Not now', testId: 'machines-names-dismiss', onClick: () => { dismissNamesHint(configDir()); setNamed(true) } }} />}
      {stuck(net.outbox, names, net.busy)}
      {cards.map((card) => <ComputerRow key={card.machineId} card={card} run={updateRun[card.machineId]} />)}
    </Section>
    <Phones phones={phones} ownNetwork={ownNetwork} />
    <AccountSection first={!several && !phones.length} />
    <Section>
      <OpenRow testId="machines-network" title="Network" onOpen={() => openMachinesSheet({ kind: 'network' })} />
    </Section>
    {shown && (layer ? createPortal(shown, layer) : shown)}
  </>
}

const update = () => resolveAction({ id: 'update', label: 'Check for updates' }, {}) ?? undefined

/** What needs the person, as the first rows of the list it is about. */
function Notice({ id, title, body, detail, action, secondary, quiet = false }: { id: string; title: string; /** Nothing is broken. */ quiet?: boolean; body?: string; detail?: string; action?: { label: string; onClick: () => void; busy?: boolean }; secondary?: { label: string; onClick: () => void; testId?: string } }) {
  return <div style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
    <ProblemRow flush tone={quiet ? 'neutral' : 'warning'} testId={id} title={title} {...(body ? { body } : {})} {...(detail ? { detail } : {})} {...(action ? { primary: action } : {})} {...(secondary ? { secondary } : {})} />
  </div>
}

/** Work that didn't reach its computer and won't by itself. What still waits is in that computer's sheet. */
function stuck(items: OutboxItem[], names: ReadonlyMap<string, string>, busy: string | null) {
  const fail = (action: string) => (error: unknown) => { toastProblem(error, { action }) }
  return outboxRows(items, names).filter((row) => row.canRetry).map((row) => {
    const item = items.find((one) => one.id === row.id)!
    const detail = [item.last_error, row.editText].filter(Boolean).join('\n\n')
    return <Notice key={`outbox:${row.id}`} id={`outbox-${row.id}`} title={`${row.title} didn’t reach ${names.get(item.target) ?? 'another computer'}`} {...(detail ? { detail } : {})}
      action={{ label: 'Try again', busy: busy === `outbox:${row.id}`, onClick: () => void retryOutbox(row.id).catch(fail('send that again')) }}
      secondary={{ label: 'Discard', testId: `outbox-cancel-${row.id}`, onClick: () => void cancelOutbox(row.id).catch(fail('discard that')) }} />
  })
}

/** One computer: its name, whether it is there, and an update while there is one. */
export function ComputerRow({ card, run }: { card: MachineCardModel; run?: UpdateRow }) {
  const t = useTheme()
  const { row } = card
  const updating = !!run && isUpdating(run)
  const failed = run?.phase === 'failed'
  const fetching = run?.phase === 'downloading' || run?.phase === 'installing'
  const canUpdate = !updating && !row.offline && (card.behind || failed)
  const here = row.isLocal && !row.offline
  // How its update ended: "Updated", or why it was left out.
  const ended = run && !updating && !failed && !row.offline && !run.text.startsWith('Already on') ? run.text : null
  const status = updating ? (fetching && run.targetVersion ? `${run.text} ${run.targetVersion}` : run.text) : failed ? run.text.replace(' Retry the update.', '').replace(/\.$/, '') : ended ? `${card.status} · ${ended}` : card.status
  const again = () => void retryMachineUpdate(card.machineId).catch((error) => toastProblem(error, { action: `update ${card.name}`, machine: card.name }))
  return <OpenRow testId={`machine-${card.machineId}`} title={card.name} {...(here ? { aside: 'This computer' } : {})} label={`${card.name}, ${here ? 'this computer, ' : ''}${status}`} lead={<MachineBadge glyph={row.glyph} size={20} />}
    onOpen={() => openMachinesSheet({ kind: 'computer', id: card.machineId })}
    detail={<>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>{!failed && <StatusDot tone={updating ? 'warn' : card.tone} busy={updating} />}<RowDetail {...(failed ? { color: t.red } : {})} style={{ flexShrink: 1, minWidth: 0 }}>{status}</RowDetail></div>
      {run?.phase === 'downloading' && run.progress !== undefined && <div aria-label={`Downloaded ${run.progress}%`} style={{ height: 3, borderRadius: 2, marginTop: 3, backgroundColor: ink(t, 0.1), width: 160 }}><div style={{ height: 3, borderRadius: 2, width: `${run.progress}%`, backgroundColor: t.textSecondary }} /></div>}
    </>}>
    {canUpdate && <Button testId={`machine-update-${card.machineId}`} size="sm" label={`Update ${card.name}`} onClick={again}>{failed ? 'Try again' : 'Update'}</Button>}
  </OpenRow>
}
