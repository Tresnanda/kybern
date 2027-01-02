import { PairedDevices } from './PairedDevices.tsx'
import { ConnectSection } from './Connect.tsx'
import { askToRemove } from '../connect/Notices.tsx'
import { removeFromConnect, useConnect } from '../connect/store.ts'
import { AddMachineSheet, closeAddMachine, openAddMachine, useAddMachine } from './AddMachine.tsx'
import { useUpdateRun, retryMachineUpdate } from '../machines/network.ts'
import { isUpdating, type UpdateRow } from '../../../../packages/kybern-client/src/updateRun.ts'
import { writeClipboardText } from '../platform/os.ts'
import { useSettings, updateSettings } from './store.ts'
// Settings › Machines (design §5.2): your network. One list: each machine with its status, system and version, its hardware, the
// agents it has (the Tailscale name is a tooltip) and its own update, with Rename, Pause and Remove in its menu. Every way to add
// one is in the Add machine sheet (`AddMachine.tsx`); machines found on the tailnet stand on the page while there are any. Then
// phones, and one group of switches. Everything goes through the `network.*` RPCs of the machine the user is at, which any member
// answers for the rest. Words come from `machinesModel.ts`.
import { createPortal } from '@gpuix/react'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { DoctorReport, FoundMachine, NetworkStatus, OutboxItem } from '../../../../packages/kybern-client/src/types.ts'
import { Dialog, Menu, MenuItem, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { problemLine } from '../problems/describe.ts'
import { toast } from '../shell/toasts.tsx'
import { machineHub, useMachines } from '../machines/index.ts'
import { addFound, doctor, cancelOutbox, loadMachineInfo, mergeFound, pauseMachine, removeFromNetwork, renameMachine, retryOutbox, setFollowUpdates, setKeepReachable, setNetworkEnabled, useNetwork } from '../machines/network.ts'
import { EveryMachineButton } from '../updateAll/EveryMachineButton.tsx'
import { useBehind } from '../updateAll/store.ts'
import { stopSshTunnel } from '../environments/ssh.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { readClipboardAuto, setClipboardAuto } from '../machines/clipboard.ts'
import { S } from './glyphs.ts'
import { SettingsLayer } from './anchor.ts'
import { Row, Section } from './controls.tsx'
import { buildCards, doctorRows, doctorSummary, outboxRows, reachableRow, unnamedMachines, type MachineCardModel } from './machinesModel.ts'
import { dismissNamesHint, namesHintDismissed } from '../machines/notice.ts'
import { configDir } from '../environments/registry.ts'
import { machineGlyph } from '../../../../packages/kybern-client/src/machineMerge.ts'
import { openIntro, tailscaleNote } from '../machines/intro.ts'
import { TAILSCALE_DOWNLOAD } from '../machines/NetworkIntro.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { RowDetail, RowTitle } from './type.tsx'

/** What is done with every machine, and the one way in to adding one. With the network off the page offers turning it on first. */
export function MachinesHeaderAction() {
  const net = useNetwork()
  const several = useMachines().length > 1
  if (net.status && !net.status.enabled && !net.unavailable) return null
  return <div style={{ display: 'flex', gap: 8 }}>
    {several && <EveryMachineButton scope="kybern" size="md" />}
    {!net.unavailable && <Button testId="machines-add-open" icon={N.plus} onClick={openAddMachine}>Add machine</Button>}
  </div>
}

export function Machines() {
  const t = useTheme()
  const net = useNetwork()
  const updateRun = useUpdateRun()
  const settingsState = useSettings()
  const machines = useMachines()
  const [removing, setRemoving] = useState<MachineCardModel | null>(null)
  const adding = useAddMachine()
  const layer = useContext(SettingsLayer)
  useEffect(() => closeAddMachine, [])
  const status = net.status
  const connect = useConnect()
  const account = connect?.allowed ? connect.machines : undefined
  // Each connected machine says what it has; the page asks once per machine each time it connects (one that could not
  // answer before is asked again when it comes back).
  const online = machines.filter((machine) => !machine.offline).map((machine) => machine.machineId).join(',')
  useEffect(() => { for (const id of online.split(',').filter(Boolean)) if (!net.infos[id]) void loadMachineInfo(id) }, [online])
  const behind = useBehind()
  const cards = useMemo(() => buildCards({ rows: machines, members: status?.members ?? [], infos: net.infos, behind, ...(account ? { account } : {}), ...(status?.self_machine ? { selfName: status.self_machine.name } : {}) }).map(card => updateRun[card.machineId]?.phase === 'restarting' ? { ...card, status: 'Restarting…', tone: 'warn' as const, row: { ...card.row, offline: false } } : card), [machines, status, net.infos, behind, account, updateRun])
  // A machine that is only on the account leaves it; anything else leaves the network, or this device.
  const remove = (card: MachineCardModel) => (card.row.connect && !card.member ? askToRemove({ kind: 'machine', id: card.machineId, name: card.name }) : setRemoving(card))
  const removeDialog = removing && <RemoveDialog card={removing} onAccount={!!account?.some((machine) => machine.id === removing.machineId)} others={cards.filter((card) => card.machineId !== removing.machineId && card.member)} onClose={() => setRemoving(null)} />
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
  const found = (status?.found ?? []).filter((item) => !item.machine_id || !machines.some((machine) => machine.machineId === item.machine_id))
  // The network is off by default: the page says what it is and offers it, after what people need first.
  const off = !!status && !status.enabled && !net.unavailable
  const list = <Section>
    {cards.map((card) => <MachineCardRow key={card.machineId} card={card} run={updateRun[card.machineId]} busy={net.busy === card.machineId} onRemove={() => remove(card)} />)}
  </Section>
  if (off) return <>
    {(cards.length > 1 || !!connect?.account) && list}
    <ConnectSection />
    <PairedDevices />
    <NetworkOff tailscale={status.tailscale} busy={net.busy === 'enabled'} />
    {net.error && <Section title="Something went wrong"><Row title="" description={<ErrorText>{net.error}</ErrorText>} /></Section>}
    {removeDialog}
  </>
  return <>
    <NameYourMachines cards={cards} />
    {list}
    <ConnectSection />
    {!net.unavailable && <TailnetSection found={found} tailscale={status?.tailscale} busy={net.busy} />}
    {!net.unavailable && <Outbox items={net.outbox} machines={cards} />}
    <PairedDevices />
    {net.unavailable && <Section title="Your network"><Row title="Update this machine's daemon" description="It is older than your network features, so other machines can't be found from here yet. Update Kybern, then come back." /></Section>}
    {!net.unavailable && status && <Section title="Your network" accessory={<Button testId="machines-intro" size="sm" variant="ghost" onClick={() => openIntro()}>What is this?</Button>}>
      <Row title="Let your machines find each other" description="Machines on the same Tailscale account join without a code."><Switch aria-label="Use your network" testId="machines-enabled" checked={status.enabled} disabled={net.busy === 'enabled'} onCheckedChange={(enabled) => void setNetworkEnabled(enabled).catch((e) => toastProblem(e, { action: 'change the network' }))} /></Row>
      {reachableRow(status.keep_reachable) && <KeepReachable status={status.keep_reachable} busy={net.busy === 'reachable'} />}
      {machines.length > 1 && <ClipboardAuto machineId={machines.find((machine) => machine.isLocal)?.machineId} />}
      {machines.length > 1 && <Row title="Keep all machines on the same version" description="Each updates once it is idle."><Switch aria-label="Keep all machines on the same version" testId="machines-follow-updates" checked={!!status.follow_updates} disabled={net.busy === 'follow'} onCheckedChange={(enabled) => void setFollowUpdates(enabled).catch((e) => toastProblem(e, { action: 'change the setting' }))} /></Row>}
      {settingsState.settings?.network && machines.length > 1 && <Row title="Remember the threads of offline machines">
        <Switch aria-label="Remember the threads of offline machines" testId="machines-keep-network-data" checked={settingsState.settings.network.keep_network_data !== false}
          onCheckedChange={(enabled) => void updateSettings({ network: { ...settingsState.settings!.network!, keep_network_data: enabled } })} />
      </Row>}
      <Row title="Check the network"><Button testId="machines-doctor" busy={net.busy === 'doctor'} onClick={() => void runDoctor()}>Run check</Button></Row>
      {net.doctor && <DoctorResults report={net.doctor} names={new Map(cards.map((card) => [card.machineId, card.name]))} />}
    </Section>}
    {net.error && !net.unavailable && <Section title="Something went wrong"><Row title="" description={<ErrorText>{net.error}</ErrorText>} /></Section>}
    {removeDialog}
    {adding && (layer ? createPortal(<AddMachineSheet />, layer) : <AddMachineSheet />)}
  </>
}

/** The network is off: the intro's one line, Turn on, and the way back to the intro. */
/** Below Kybern Connect, which reaches every computer: what the network adds to that, and its switch. */
function NetworkOff({ tailscale, busy }: { tailscale: { installed: boolean; running: boolean }; busy: boolean }) {
  const t = useTheme()
  const note = tailscaleNote(tailscale)
  const turnOn = () => void setNetworkEnabled(true).then(() => openIntro('on'), (e) => toastProblem(e, { action: 'turn on the network' }))
  const missing = note === 'missing'
  const needs = missing ? 'Needs Tailscale, which isn’t installed on this computer.' : 'Needs Tailscale, which isn’t running on this computer.'
  if (useConnect()?.allowed) return <Section title="Your network">
    <Row testId="machines-off" title="Join your computers over Tailscale" description={note === 'running' ? 'Threads and files can then move between them.' : needs}>
      {missing ? <Button testId="machines-tailscale" iconAfter={S.externalLink} onClick={() => openUrl(TAILSCALE_DOWNLOAD)}>Get Tailscale</Button> : <>
        <Button testId="machines-intro" variant="ghost" onClick={() => openIntro()}>What is this?</Button>
        <Button testId="machines-turn-on" busy={busy} onClick={turnOn}>Turn on</Button>
      </>}
    </Row>
  </Section>
  return <Section title="Your network">
    <div testId="machines-off" style={{ display: 'flex', alignItems: 'flex-start', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 18, paddingBottom: 18 }}>
      <BadgeStack />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <RowTitle>Use all your computers from one window</RowTitle>
        <RowDetail>Join your computers into one private network over Tailscale: one sidebar, and agents, terminals and previews on any of them.</RowDetail>
        {note !== 'running' && <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 4 }}>
          <StatusDot tone="warn" />
          <RowDetail>{needs}</RowDetail>
        </div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 12 }}>
          <Button testId="machines-turn-on" variant="primary" size="sm" busy={busy} onClick={turnOn}>Turn on</Button>
          <Button testId="machines-intro" variant="ghost" size="sm" onClick={() => openIntro()}>What is this?</Button>
          {note === 'missing' && <Button testId="machines-tailscale" variant="ghost" size="sm" iconAfter={S.externalLink} onClick={() => openUrl(TAILSCALE_DOWNLOAD)}>Get Tailscale</Button>}
        </div>
      </div>
    </div>
  </Section>
}

/** Three machine badges in a small cluster: this computer and two others. */
function BadgeStack() {
  const local = useMachines().find((machine) => machine.isLocal)
  const glyphs = [local?.glyph ?? machineGlyph({ machineId: 'example-macbook', name: 'MacBook' }), machineGlyph({ machineId: 'example-windows-pc', name: 'Windows PC' }), machineGlyph({ machineId: 'example-linux-server', name: 'Linux server' })]
  const at = [{ left: 0, top: 12 }, { left: 23, top: 1 }, { left: 23, top: 23 }]
  return <div style={{ display: 'flex', position: 'relative', width: 43, height: 44, flexShrink: 0 }}>
    {glyphs.map((glyph, i) => <div key={i} style={{ position: 'absolute', ...at[i] }}><MachineBadge glyph={glyph} size={20} /></div>)}
  </div>
}

/** Off by default and only for this machine: another machine's copies appear here only when both turned it on. */
function ClipboardAuto({ machineId }: { machineId: string | undefined }) {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { void readClipboardAuto().then(setOn, () => setOn(false)) }, [])
  if (!machineId) return null
  const change = (next: boolean) => {
    setBusy(true)
    void setClipboardAuto(machineId, next).then(() => setOn(next), (e) => toastProblem(e, { action: 'change the clipboard setting' })).finally(() => setBusy(false))
  }
  return <Row title="Share clipboard automatically" description="Passwords and keys are never shared."><Switch aria-label="Share clipboard automatically" testId="machines-clipboard-auto" checked={!!on} disabled={on === null || busy} onCheckedChange={change} /></Row>
}

function runDoctor() {
  // The result stays on the page (`DoctorResults`); a toast only says when the check itself could not run.
  return doctor().catch((e) => { toastProblem(e, { action: 'check the network' }) })
}

/** What "Run check" found: failures first, each with what to do next. It stays until the next check. */
function DoctorResults({ report, names }: { report: DoctorReport; names: ReadonlyMap<string, string> }) {
  const t = useTheme()
  const rows = doctorRows(report, names)
  return <div testId="machines-doctor-results" style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 14 }}>
    <RowTitle>{doctorSummary(report)}</RowTitle>
    {rows.map((row) => <div key={row.id} testId={`doctor-${row.id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 20 }}><StatusDot tone={row.tone === 'bad' ? 'bad' : row.tone === 'warn' ? 'warn' : 'good'} /></div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1 }}>
        <RowTitle>{row.title}</RowTitle>
        {row.next && <RowDetail>{row.next}</RowDetail>}
      </div>
    </div>)}
  </div>
}

/** Hosts name machines `srv1544252` and `VM-3-60-ubuntu`, and nobody can tell them apart: a one-time hint with a field per such machine. */
function NameYourMachines({ cards }: { cards: MachineCardModel[] }) {
  const t = useTheme()
  const [dismissed, setDismissed] = useState(() => namesHintDismissed(configDir()))
  const [names, setNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const unnamed = unnamedMachines(cards) as MachineCardModel[]
  if (dismissed || unnamed.length === 0) return null
  const save = (card: MachineCardModel) => {
    const next = (names[card.machineId] ?? '').trim()
    if (!next) return
    setBusy(card.machineId)
    void renameMachine(card.machineId, next).catch((e) => toastProblem(e, { action: 'rename the machine' })).finally(() => setBusy(null))
  }
  const dismiss = () => { dismissNamesHint(configDir()); setDismissed(true) }
  return <Section title="Name your machines" accessory={<Button testId="machines-names-dismiss" size="sm" variant="secondary" onClick={dismiss}>Not now</Button>}>
    <Row title="" description={<Hint>{`${unnamed.length === 1 ? 'This machine has a name its host made up.' : 'These machines have names their hosts made up.'} A name you recognise shows on its badge, in the thread header and in the machine picker.`}</Hint>} />
    {unnamed.map((card) => <div key={card.machineId} testId={`name-hint-${card.machineId}`} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 6, paddingBottom: 10 }}>
      <MachineBadge glyph={card.row.glyph} size={18} />
      <RowDetail truncate style={{ width: 150, flexShrink: 0 }}>{card.name}</RowDetail>
      <TextField testId={`name-hint-input-${card.machineId}`} label={`New name for ${card.name}`} width="100%" shell={{ flexGrow: 1 }} value={names[card.machineId] ?? ''} onChange={(value) => setNames({ ...names, [card.machineId]: value })} placeholder="For example, Studio PC" onSubmit={() => save(card)} />
      <Button testId={`name-hint-save-${card.machineId}`} variant="primary" size="sm" busy={busy === card.machineId} disabled={!(names[card.machineId] ?? '').trim()} onClick={() => save(card)}>Rename</Button>
    </div>)}
  </Section>
}

/** One machine: its name, then one line of what matters now, a running update included, then what it is. What you can do with it is in its menu. */
export function MachineCardRow({ card, run, busy, onRemove }: { card: MachineCardModel; run?: UpdateRow; busy: boolean; onRemove: () => void }) {
  const t = useTheme()
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(card.name)
  const { row, specs } = card
  const save = () => {
    setRenaming(false)
    const next = name.trim()
    if (next && next !== card.name) void renameMachine(card.machineId, next).catch((e) => toastProblem(e, { action: 'rename the machine' }))
    else setName(card.name)
  }
  const nameLabel = <RowTitle truncate style={{ flexShrink: 1, minWidth: 0 }}>{card.name}</RowTitle>
  const hardware = [specs.cpu && (specs.cores ? `${specs.cpu}, ${specs.cores}` : specs.cpu), specs.memory, ...specs.gpus].filter(Boolean).join(' · ')
  const signedOut = card.harnesses.filter((harness) => harness.signedOut).map((harness) => harness.label)
  const ready = card.harnesses.filter((harness) => !harness.signedOut)
  const updating = !!run && isUpdating(run)
  const failed = run?.phase === 'failed'
  const said = run && !updating && !failed && !run.text.startsWith('Already on') ? run.text : null
  const fetching = run?.phase === 'downloading' || run?.phase === 'installing'
  const version = !updating ? card.version : fetching && run.targetVersion ? `${run.text} ${run.targetVersion}` : run.text === card.status ? null : run.text
  const canUpdate = !updating && !row.offline && (card.behind || failed)
  const update = () => void retryMachineUpdate(card.machineId).catch((e) => toastProblem(e, { action: `update ${card.name}`, machine: card.name }))
  const line = (text: string, color = t.textTertiary) => <RowDetail color={color}>{text}</RowDetail>
  return <div testId={`machine-${card.machineId}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 12, paddingLeft: 16, paddingRight: 12, paddingTop: 12, paddingBottom: 12, opacity: row.offline && !row.paused && card.tone !== 'warn' ? 0.78 : 1 }}>
    <div style={{ display: 'flex', flexShrink: 0 }}><MachineBadge glyph={row.glyph} size={20} /></div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {renaming
          ? <TextField testId={`machine-name-${card.machineId}`} label="Machine name" size="md" width={240} autoFocus value={name} onChange={setName} onSubmit={save} onBlur={save} />
          : card.tsName ? <Tip label={card.tsName} side="bottom" size={Math.min(240, [...card.name].length * 8)}><div style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}>{nameLabel}</div></Tip> : nameLabel}
        {row.isLocal && <RowDetail style={{ flexShrink: 0, paddingTop: 2 }}>This computer</RowDetail>}
      </div>
      <div testId={`machine-specs-${card.machineId}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 }}><StatusDot tone={updating ? 'warn' : card.tone} busy={updating} />{line([card.status.replace(' · last seen unknown', ''), card.osLabel, version, said && said.length < 20 ? said : null, card.behind && row.offline && 'Needs an update'].filter(Boolean).join(' · '))}</div>
      {run?.phase === 'downloading' && run.progress !== undefined && <div aria-label={`Downloaded ${run.progress}%`} style={{ height: 3, borderRadius: 2, marginTop: 3, marginBottom: 3, backgroundColor: ink(t, 0.1), width: 160 }}><div style={{ height: 3, borderRadius: 2, width: `${run.progress}%`, backgroundColor: t.textSecondary }} /></div>}
      {failed && line(run.text.replace(' Retry the update.', ''), t.red)}
      {said && said.length >= 20 && line(said)}
      {hardware && line(hardware)}
      {signedOut.length > 0 && line(`Signed out of ${signedOut.join(', ')}`, t.warning)}
      {card.harnessesKnown && card.harnesses.length === 0 && line('No agents installed')}
      {!card.member && !row.isLocal && !row.connect && line('Saved on this device, not in your network.')}
    </div>
    {ready.length > 0 && <div testId={`machine-harnesses-${card.machineId}`} style={{ display: 'flex', alignItems: 'center', gap: 8, height: 28, flexShrink: 0 }}>
      {ready.map((harness) => <Tip key={harness.kind} label={harness.label} size={14}><div aria-label={harness.label} style={{ display: 'flex' }}><ProviderMark kind={harness.kind} size={14} quiet /></div></Tip>)}
    </div>}
    {canUpdate && <Button testId={`machine-update-${card.machineId}`} size="sm" label={`Update ${card.name}`} onClick={update}>{failed ? 'Try again' : 'Update'}</Button>}
    {(card.canRename || card.canPause || !row.isLocal) && <Menu testId={`machine-more-${card.machineId}`} align="end" minWidth={176} trigger={() => <IconButton label={`More for ${card.name}`} icon={N.ellipsis} size="md" disabled={busy} />}>
      {card.canRename && <MenuItem id="rename" testId={`machine-rename-${card.machineId}`} label="Rename" onSelect={() => { setName(card.name); setRenaming(true) }} />}
      {card.canPause && <MenuItem id="pause" testId={`machine-pause-${card.machineId}`} label={row.paused ? 'Resume' : 'Pause'} onSelect={() => void pauseMachine(card.machineId, !row.paused).catch((e) => toastProblem(e, { action: 'change the machine' }))} />}
      {card.member && !row.offline && !canUpdate && <MenuItem id="check" testId={`machine-check-${card.machineId}`} label="Check for updates" disabled={updating} onSelect={update} />}
      {!row.isLocal && <MenuItem id="remove" testId={`machine-remove-${card.machineId}`} label="Remove…" destructive onSelect={onRemove} />}
    </Menu>}
  </div>
}

function TailnetSection({ found, tailscale, busy }: { found: FoundMachine[]; tailscale: { installed: boolean; running: boolean; detail?: string | null } | undefined; busy: string | null }) {
  const t = useTheme()
  const away = tailscale && (!tailscale.installed || !tailscale.running)
  if (!found.length && !away) return null
  return <Section title="Found on your tailnet">
    {found.map((item) => <Row key={item.found_id} title={item.name} description={[item.os, item.ts_name, item.version ? `Version ${item.version}` : null].filter(Boolean).join(' · ') || 'Running Kybern'}>
      {item.action === 'code'
        ? <Button testId={`found-${item.found_id}`} size="sm" onClick={openAddMachine}>Enter its code…</Button>
        : <Button testId={`found-${item.found_id}`} size="sm" busy={busy === `found:${item.found_id}`} onClick={() => void (item.action === 'merge' ? mergeFound(item.found_id) : addFound(item.found_id).then((r) => { if (r.needs_code) { openAddMachine(); toast.info(`Enter the code shown on ${item.name}`) } })).catch((e) => toastProblem(e, { action: `add ${item.name}`, machine: item.name }))}>{item.action === 'merge' ? 'Merge' : 'Add'}</Button>}
    </Row>)}
    {away && <Row title="" description={<Hint>{!tailscale!.installed ? "Tailscale isn't installed on this computer, so other machines can't be found. Add one with a code instead." : tailscale!.detail || "Tailscale isn't running. Start it to find your other machines."}</Hint>} />}
  </Section>
}

/** "Keep this machine reachable when Kybern is closed" (ADE-119): the daemon starts at login while this machine is in a network. */
function KeepReachable({ status, busy }: { status: NetworkStatus['keep_reachable']; busy: boolean }) {
  const row = reachableRow(status)
  if (!status || !row) return null
  return <Row title="Keep this machine reachable when Kybern is closed" description={row.problem ? <ErrorText>{row.description}</ErrorText> : row.description}>
    <Switch aria-label="Keep this machine reachable when Kybern is closed" testId="machines-keep-reachable" checked={status.enabled} disabled={busy || row.locked} onCheckedChange={(enabled) => void setKeepReachable(enabled).catch((e) => toastProblem(e, { action: 'change the setting' }))} />
  </Row>
}

/** Work waiting for a machine that is away, or stuck: Retry sends it again, Cancel drops it (design §6.4). */
function Outbox({ items, machines }: { items: OutboxItem[]; machines: MachineCardModel[] }) {
  const t = useTheme()
  const net = useNetwork()
  const rows = outboxRows(items, new Map(machines.map((card) => [card.machineId, card.name])))
  if (rows.length === 0) return null
  const fail = (action: string) => (e: unknown) => { toastProblem(e, { action }) }
  return <Section title="Outbox" accessory={<RowDetail>{`${rows.length} waiting`}</RowDetail>}>
    {rows.map((row) => <Row key={row.id} title={row.title} description={row.detail}>
      {row.editText !== undefined && <Button testId={`outbox-copy-${row.id}`} size="sm" variant="secondary" onClick={() => void writeClipboardText(row.editText!).then(() => toast('Edit copied'), fail('copy your edit'))}>Copy edit</Button>}
      {row.canRetry && <Button testId={`outbox-retry-${row.id}`} size="sm" busy={net.busy === `outbox:${row.id}`} onClick={() => void retryOutbox(row.id).catch(fail('retry that work'))}>Retry</Button>}
      {row.canCancel && <Button testId={`outbox-cancel-${row.id}`} size="sm" variant="secondary" disabled={net.busy === `outbox:${row.id}`} onClick={() => void cancelOutbox(row.id).catch(fail('cancel that work'))}>Cancel</Button>}
    </Row>)}
  </Section>
}

function RemoveDialog({ card, others, onAccount, onClose }: { card: MachineCardModel; others: MachineCardModel[]; /** On the Kybern Connect account too: it leaves both, or it would still be reached. */ onAccount: boolean; onClose: () => void }) {
  const t = useTheme()
  const [stolen, setStolen] = useState(false)
  const [also, setAlso] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const remove = async () => {
    setBusy(true); setError('')
    try {
      if (card.member && onAccount) await removeFromConnect('machine', card.machineId)
      if (card.member) await removeFromNetwork({ machine_id: card.machineId, stolen, also_remove: others.filter((other) => also[other.machineId]).map((other) => other.machineId) })
      else {
        const profile = machineHub().set.connection(card.machineId)?.record.legacyProfileId
        await machineHub().set.removeMachine(card.machineId)
        if (profile) stopSshTunnel(profile)
      }
      onClose()
    } catch (e) { setError(problemLine(e, { action: 'remove the machine' })); setBusy(false) }
  }
  return <Dialog onClose={onClose} width={480} testId="machine-remove-dialog">
    <DialogHeader title={`Remove ${card.name}?`} description={card.member ? `${card.name} leaves your network on every machine. Its projects and threads stay on it.` : `${card.name} is forgotten on this device. Its projects and threads stay on it.`} onClose={onClose} />
    <DialogBody footer>
      {card.member && <Field label="If it is lost or stolen"><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Checkbox testId="machine-remove-stolen" aria-label="This machine might be lost or stolen" checked={stolen} onCheckedChange={setStolen} /><Label color={t.text} size={14} lineHeight={21}>This machine might be lost or stolen</Label></div><Hint>Every machine then drops the keys and device tokens it gave it.</Hint></Field>}
      {card.member && others.length > 0 && <Field label="Also remove machines it added">{others.map((other) => <div key={other.machineId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Checkbox testId={`machine-remove-also-${other.machineId}`} aria-label={`Also remove ${other.name}`} checked={!!also[other.machineId]} onCheckedChange={(checked) => setAlso({ ...also, [other.machineId]: checked })} /><Label color={t.text} size={14} lineHeight={21}>{other.name}</Label></div>)}</Field>}
      {error && <ErrorText testId="machine-remove-error">{error}</ErrorText>}
    </DialogBody>
    <DialogFooter><Button size="lg" onClick={onClose}>Cancel</Button><Button size="lg" variant="destructive" testId="machine-remove-confirm" busy={busy} onClick={() => void remove()}>{card.member ? 'Remove from network' : 'Forget machine'}</Button></DialogFooter>
  </Dialog>
}
