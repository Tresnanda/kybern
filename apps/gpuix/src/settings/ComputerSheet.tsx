// One computer, opened from its row in Settings → Machines: what it is and has, and what can be done with it. This computer also holds
// the two switches that are about it alone.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isUpdating, type UpdateRow } from '../../../../packages/kybern-client/src/updateRun.ts'
import type { OutboxItem } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Hint } from '../kit/Dialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { SheetRows } from '../kit/SheetRows.tsx'
import { Switch } from '../kit/Switch.tsx'
import { stopSshTunnel } from '../environments/ssh.ts'
import { machineHub } from '../machines/index.ts'
import { readClipboardAuto, setClipboardAuto } from '../machines/clipboard.ts'
import { cancelOutbox, pauseMachine, removeFromNetwork, renameMachine, retryMachineUpdate, setKeepReachable, useNetwork } from '../machines/network.ts'
import { removeFromConnect } from '../connect/store.ts'
import { Dialog } from '../nav/overlay.tsx'
import { problemLine } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { checkEveryMachine, useUpdateAll } from '../updateAll/store.ts'
import { Row, useSettingsModal } from './controls.tsx'
import { outboxRows, reachableRow, type MachineCardModel } from './machinesModel.ts'
import { closeMachinesSheet, openMachinesSheet } from './machinesSheet.ts'
import { RowValue } from './type.tsx'

const fact = (title: string, value: string | null) => value && <Row key={title} title={title}><RowValue style={{ maxWidth: 300, userSelect: 'text' }} truncate>{value}</RowValue></Row>

export function ComputerSheet({ card, run, several, rename, outbox }: { card: MachineCardModel; run: UpdateRow | undefined; /** There are other computers. */ several: boolean; rename: boolean; outbox: OutboxItem[] }) {
  useSettingsModal(true)
  const net = useNetwork()
  const { row, specs } = card
  const id = card.machineId
  const busy = net.busy === id
  const facts: ReactNode[] = [
    card.canRename && <Name key="name" card={card} autoFocus={rename} />,
    <Version key="version" card={card} run={run} />,
    fact('System', card.osLabel),
    fact('Processor', specs.cpu && (specs.cores ? `${specs.cpu}, ${specs.cores}` : specs.cpu)),
    fact('Memory', specs.memory),
    fact('Graphics', specs.gpus.join(', ') || null),
    card.harnessesKnown && <Agents key="agents" card={card} />,
    fact('Connection', card.way),
    fact('Tailscale name', card.tsName),
  ]
  // Work that waits for this computer. What is stuck is on the page (`Machines.tsx`).
  const waiting = outboxRows(outbox.filter((item) => item.target === id), new Map()).filter((item) => !item.canRetry)
  const reachable = row.isLocal && net.status?.enabled ? reachableRow(net.status.keep_reachable) : null
  const pause = () => void pauseMachine(id, !row.paused).then(closeMachinesSheet, (error) => toastProblem(error, { action: row.paused ? `resume ${card.name}` : `pause ${card.name}` }))
  return <Dialog onClose={closeMachinesSheet} width={480} testId="computer-sheet">
    <DialogHeader title={card.name} description={row.isLocal && !row.offline ? 'This computer' : card.status} onClose={closeMachinesSheet} />
    <DialogBody scroll footer={!row.isLocal}>
      <SheetRows>{facts}</SheetRows>
      {waiting.length > 0 && <SheetRows label="Waiting for it">
        {waiting.map((item) => <Row key={item.id} title={item.title}>{item.canCancel && <Button testId={`outbox-cancel-${item.id}`} size="sm" busy={net.busy === `outbox:${item.id}`} onClick={() => void cancelOutbox(item.id).catch((error) => toastProblem(error, { action: 'cancel that work' }))}>Cancel</Button>}</Row>)}
      </SheetRows>}
      {row.isLocal && <SheetRows>
        {reachable && <Row key="reachable" title="Reachable when Kybern is closed" {...(reachable.description ? { description: reachable.problem ? <ErrorText>{reachable.description}</ErrorText> : reachable.description } : {})}>
          <Switch aria-label="Reachable when Kybern is closed" testId="machines-keep-reachable" checked={net.status!.keep_reachable!.enabled} disabled={net.busy === 'reachable' || reachable.locked} onCheckedChange={(enabled) => void setKeepReachable(enabled).catch((error) => toastProblem(error, { action: 'change that' }))} />
        </Row>}
        {several && net.status?.enabled && <ClipboardAuto key="clipboard" machineId={id} />}
      </SheetRows>}
    </DialogBody>
    {!row.isLocal && <DialogFooter>
      <Button size="lg" variant="ghost" danger testId="computer-remove" onClick={() => openMachinesSheet({ kind: 'remove-computer', id })}>Remove…</Button>
      <div style={{ flexGrow: 1 }} />
      {card.canPause && <Button size="lg" testId="computer-pause" busy={busy} onClick={pause}>{row.paused ? 'Resume' : 'Pause'}</Button>}
    </DialogFooter>}
  </Dialog>
}

/** Its name is a field, saved when it is left. */
function Name({ card, autoFocus }: { card: MachineCardModel; autoFocus: boolean }) {
  const [name, setName] = useState(card.name)
  const saved = useRef(card.name)
  const save = () => {
    const next = name.trim()
    if (!next) return setName(saved.current)
    if (next === saved.current) return
    const before = saved.current
    saved.current = next
    void renameMachine(card.machineId, next).catch((error) => { saved.current = before; setName(before); toastProblem(error, { action: `rename ${before}` }) })
  }
  const latest = useRef(save)
  latest.current = save
  // Closing the sheet leaves the field too.
  useEffect(() => () => latest.current(), [])
  return <Row title="Name"><TextField testId="computer-name" label="Name" width={240} autoFocus={autoFocus} value={name} onChange={setName} onSubmit={save} onBlur={save} /></Row>
}

function Version({ card, run }: { card: MachineCardModel; run: UpdateRow | undefined }) {
  const checking = useUpdateAll((s) => !!s.checking.kybern)
  const updating = !!run && isUpdating(run)
  if (!card.version) return null
  const update = () => void retryMachineUpdate(card.machineId).catch((error) => toastProblem(error, { action: `update ${card.name}`, machine: card.name }))
  // Looking for a newer version is the same for every computer: whoever is behind gets its button, here and on its row.
  return <Row title="Kybern">
    <RowValue>{card.version}</RowValue>
    {updating ? <Button size="sm" busy>Updating</Button>
      : card.row.offline ? null
        : card.behind ? <Button testId="computer-update" size="sm" onClick={update}>Update</Button>
          : <Button testId="computer-check" size="sm" busy={checking} onClick={() => void checkEveryMachine('kybern')}>Check for updates</Button>}
  </Row>
}

function Agents({ card }: { card: MachineCardModel }) {
  const t = useTheme()
  const out = card.harnesses.filter((agent) => agent.signedOut).map((agent) => agent.label)
  return <Row title="Agents" {...(out.length ? { description: <Label color={t.warning} size={13} lineHeight={18}>{`Signed out of ${out.join(', ')}`}</Label> } : {})}>
    {card.harnesses.length === 0 ? <RowValue>None</RowValue> : card.harnesses.map((agent) => <div key={agent.kind} aria-label={agent.label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}><ProviderMark kind={agent.kind} size={14} quiet={agent.signedOut} />{card.harnesses.length < 3 && <RowValue>{agent.label}</RowValue>}</div>)}
  </Row>
}

/** Off by default and only for this computer: another one's copies appear here only when both turned it on. */
function ClipboardAuto({ machineId }: { machineId: string }) {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { void readClipboardAuto().then(setOn, () => setOn(false)) }, [])
  const change = (next: boolean) => {
    setBusy(true)
    void setClipboardAuto(machineId, next).then(() => setOn(next), (error) => toastProblem(error, { action: 'change the clipboard setting' })).finally(() => setBusy(false))
  }
  return <Row title="Share clipboard with other computers" description="Passwords and keys are never shared."><Switch aria-label="Share clipboard with other computers" testId="machines-clipboard-auto" checked={!!on} disabled={on === null || busy} onCheckedChange={change} /></Row>
}

export function RemoveComputerDialog({ card, others, onAccount }: { card: MachineCardModel; /** The computers it added to the network. */ others: MachineCardModel[]; /** On the Kybern Connect account too: it leaves both, or it would still be reached. */ onAccount: boolean }) {
  const t = useTheme()
  useSettingsModal(true)
  const [stolen, setStolen] = useState(false)
  const [also, setAlso] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const id = card.machineId
  const remove = async () => {
    setBusy(true); setError('')
    try {
      if (onAccount) await removeFromConnect('machine', id)
      if (card.member) await removeFromNetwork({ machine_id: id, stolen, also_remove: others.filter((other) => also[other.machineId]).map((other) => other.machineId) })
      else if (!onAccount) {
        const profile = machineHub().set.connection(id)?.record.legacyProfileId
        await machineHub().set.removeMachine(id)
        if (profile) stopSshTunnel(profile)
      }
      closeMachinesSheet()
    } catch (e) { setError(problemLine(e, { action: `remove ${card.name}` })); setBusy(false) }
  }
  const check = (key: string, label: string, checked: boolean, change: (checked: boolean) => void) => <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
    <Checkbox testId={key} aria-label={label} checked={checked} onCheckedChange={change} /><Label color={t.text} size={14} lineHeight={20}>{label}</Label>
  </div>
  return <Dialog onClose={closeMachinesSheet} width={440} busy={busy} testId="machine-remove-dialog">
    <DialogHeader title={`Remove ${card.name}?`} description={`${card.member || onAccount ? 'Your phones and other computers can’t reach it any more.' : 'This computer can’t reach it any more.'} Its projects and threads stay on it.`} onClose={closeMachinesSheet} />
    <DialogBody footer scroll>
      {card.member && <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {check('machine-remove-stolen', 'It may be lost or stolen', stolen, setStolen)}
        <div style={{ paddingLeft: 24 }}><Hint>Your other computers then also drop every key it gave out.</Hint></div>
      </div>}
      {card.member && others.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><Hint>Also remove what it added</Hint>{others.map((other) => check(`machine-remove-also-${other.machineId}`, other.name, !!also[other.machineId], (checked) => setAlso({ ...also, [other.machineId]: checked })))}</div>}
      {error && <ErrorText testId="machine-remove-error">{error}</ErrorText>}
    </DialogBody>
    <DialogFooter><Button size="lg" onClick={closeMachinesSheet}>Cancel</Button><Button size="lg" variant="destructive" testId="machine-remove-confirm" busy={busy} onClick={() => void remove()}>Remove</Button></DialogFooter>
  </Dialog>
}
