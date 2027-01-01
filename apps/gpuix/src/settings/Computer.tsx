// Settings › Computer use: `views/SettingsScreen.tsx` `ComputerUseSettings` and `AppNotes`.
// Access (switch, cursor mode, agent cursor, allowed apps), Setup (CuaDriver,
// permissions) and per-app notes. Status is read on open and re-read every 4 s
// only while setup is unfinished, like the desktop; nothing polls once it is ready.
import { asError, errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { useEffect, useState } from 'react'
import { PHONES_FEATURE } from '../../../../packages/kybern-client/src/types.ts'
import type { ComputerCheck, ComputerDriver, ComputerNote, ComputerPermission, ComputerStatus } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { Switch } from '../kit/Switch.tsx'
import { openSystemSettings, systemSettingsFailure } from './external.ts'
import { DRIVER_NAME, INSTALL_CHECKS, checkTitle, OWN_ROW_CHECKS, PANE_ACCESSIBILITY, PANE_SCREEN, activeDriver, computerOs, driverHint, driverSetting, noteKey, offeredDrivers, readyHint, safetyNote, thisComputer } from './computerModel.ts'
import { latestSettings, refreshSettings, updateSettings, useSettings } from './store.ts'
import { RowDetail, RowTitle } from './type.tsx'

/** Mirrors the daemon's per-app limit (`computer/notes.rs`). */
const APP_NOTE_MAX_CHARS = 1500

export function ComputerUse() {
  const t = useTheme()
  const connected = useApp((s) => s.status === 'open')
  const { settings } = useSettings()
  const [status, setStatus] = useState<ComputerStatus | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [busy, setBusy] = useState<'install' | 'grant' | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const computer = settings?.computer_use
  const enabled = computer?.enabled ?? false
  // "Always allow" on an approval card changes settings in the daemon; read them fresh so the allowed apps are current.
  useEffect(() => { if (connected) void refreshSettings() }, [connected])
  const allowed = computer?.always_allowed_apps ?? []
  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let canceled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await client.call('computer.status', {})
        if (canceled) return
        setStatus(next)
        setLoadError(null)
        // Keep checking while the user works through setup in System Settings.
        if (next.enabled && next.installed && !next.ready) timer = setTimeout(() => void poll(), 4000)
      } catch (error) {
        if (!canceled) setLoadError(asError(error))
      }
    }
    void poll()
    return () => { canceled = true; clearTimeout(timer) }
  }, [enabled, refreshKey, connected])
  const os = computerOs(status)
  const where = thisComputer(os)
  const offered = offeredDrivers(status, os)
  const driver = activeDriver(status, os, computer?.driver)
  const holder = status?.permission_holder || (driver === 'cua_driver' ? 'CuaDriver' : 'Kybern')
  const run = async (action: 'install' | 'grant_permissions') => {
    const client = getClient()
    if (!client) return
    setBusy(action === 'install' ? 'install' : 'grant')
    try {
      setStatus(await client.call('computer.setup', { action }))
      if (action === 'grant_permissions') toast(`Follow ${holder}’s prompts`, { description: `Allow Accessibility and Screen Recording for ${holder} in System Settings. This page updates when they are on.` })
      setRefreshKey((key) => key + 1)
    } catch (error) {
      toastProblem(error, { action: action === 'install' ? `${driver === 'agent_desktop' ? 'set up' : 'install'} ${DRIVER_NAME[driver]}` : 'open permission setup', retry: () => void run(action) })
    } finally {
      setBusy(null)
    }
  }
  if (!settings) return null
  // Phones don't need this computer's own screen.
  const phones = getClient()?.info?.features?.includes(PHONES_FEATURE) ? <PhonesRow /> : null
  if (loadError && !status) return <Section title="Computer use"><div style={{ padding: 16 }}><ProblemLine error={loadError} action="check computer use" retry={() => setRefreshKey((key) => key + 1)} testId="computer-problem" /></div></Section>
  if (status && !status.supported) return <Section title="Computer use"><Row title="Not available here" description="Computer use is not supported on this operating system yet." />{phones}</Section>
  const needsInstall = !!status && (!status.installed || status.checks.some((check) => INSTALL_CHECKS.includes(check.name) && check.name !== 'installed' && !check.ok))
  // Only macOS has permissions to grant; Windows and Linux show the doctor's checks instead.
  const permissions = os === 'macos' && !!status && status.enabled && status.installed && !needsInstall
  const missingPermission = !!permissions && (status.accessibility !== 'granted' || status.screen_recording !== 'granted')
  const problems = status?.checks.filter((check) => !check.ok && !OWN_ROW_CHECKS.includes(check.name)) ?? []
  const readiness = !enabled ? undefined : status?.ready ? readyHint(os) : status ? 'Finish setup below to start.' : undefined
  const onChooseDriver = (value: string) => update({ driver: driverSetting(value as ComputerDriver, offered) })
  const openPane = (address: string, pane: string) => void openSystemSettings(address).catch((error) => toast.problem('Couldn’t open System Settings', { tone: 'warning', icon: 'lock', description: systemSettingsFailure(pane, '').replace(/^Couldn’t open System Settings\. /, ''), secondary: { label: 'Copy', onClick: () => { void writeClipboardText(errorMessage(error)).catch(() => {}) } } }))
  const update = (patch: Partial<NonNullable<typeof computer>>) => void updateSettings({ computer_use: { enabled, foreground: 'ask', ...latestSettings()?.computer_use, ...patch } })
  const needsInstallMessage = status?.checks.find((check) => !check.ok && INSTALL_CHECKS.includes(check.name))?.message
  return <>
    <Section {...(enabled ? { note: `Full access never asks. Approve for me asks only before using your cursor. ${safetyNote(os)}` } : {})}>
      <Row title={`Let agents use apps on ${where}`} description="You approve each app the first time a thread uses it." status={readiness}><Switch testId="computer-enabled" aria-label={`Let agents use apps on ${where}`} checked={enabled} onCheckedChange={(checked) => update({ enabled: checked })} /></Row>
      {enabled && <Row title="Take over your cursor and keyboard"><Select testId="computer-foreground" label="Take over your cursor and keyboard" value={computer?.foreground ?? 'ask'} onChange={(foreground) => update({ foreground: foreground as 'ask' | 'never' })} options={[{ value: 'ask', label: 'Ask first' }, { value: 'never', label: 'Never' }]} /></Row>}
      {enabled && driver === 'cua_driver' && <Row title="Show the agent’s cursor" description="Can use over 1 GB of memory."><Switch testId="computer-cursor" aria-label="Show the agent’s cursor" checked={computer?.show_cursor ?? false} onCheckedChange={(checked) => update({ show_cursor: checked })} /></Row>}
      {phones}
      {allowed.length > 0 && <Row title="Apps allowed without asking" description="They still ask before taking over your cursor.">
        <div testId="computer-allowed" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, maxWidth: 320 }}>{allowed.map((app) => <AllowedApp key={app} app={app} onRemove={() => update({ always_allowed_apps: allowed.filter((item) => item !== app) })} />)}</div>
      </Row>}
    </Section>
    <Section title="Setup">
      {status && offered.length > 1 && <Row title="Driver" description={driverHint(os, true)}>
        <Select testId="computer-driver" label="Driver" value={driver} onChange={onChooseDriver} options={offered.map((value) => ({ value, label: DRIVER_NAME[value] }))} />
      </Row>}
      <Row title={DRIVER_NAME[driver]} status={needsInstall ? needsInstallMessage : undefined} description={!status ? 'Checking…' : status.installed ? <DriverVersion status={status} driver={driver} /> : driver === 'agent_desktop' ? 'The free, open-source program Kybern uses to control other apps.' : 'The free, open-source app Kybern uses to control other apps.'}>
        {needsInstall ? <InstallButton driver={driver} busy={busy === 'install'} disabled={busy !== null} update={!!status?.installed} onClick={() => void run('install')} /> : status?.installed ? <PermissionState state="granted" granted="Installed" /> : null}
      </Row>
      {os === 'macos' && driver === 'agent_desktop' && permissions && <Row title="" description={`agent-desktop acts through Kybern, so ${holder} needs both permissions in System Settings. ${holder} is the app you’ll see in each list.`} />}
      {permissions && <Row title="Accessibility" description={`Lets ${holder} read app windows and click and type in them.`}><PermissionState state={status.accessibility} />{driver === 'agent_desktop' && status.accessibility !== 'granted' && <Button testId="computer-open-accessibility" size="sm" onClick={() => openPane(PANE_ACCESSIBILITY, 'Privacy & Security › Accessibility')}>Open Accessibility</Button>}</Row>}
      {permissions && <Row title="Screen Recording" description={`Lets ${holder} take screenshots of app windows.`}><PermissionState state={status.screen_recording} />{driver === 'agent_desktop' && status.screen_recording !== 'granted' && <Button testId="computer-open-screen" size="sm" onClick={() => openPane(PANE_SCREEN, 'Privacy & Security › Screen & System Audio Recording')}>Open Screen Recording</Button>}</Row>}
      {missingPermission && <Row title="" description={`${holder} asks macOS for both permissions. This page updates when they’re on.`}><Button testId="computer-grant" variant="primary" disabled={busy !== null} onClick={() => void run('grant_permissions')}>Grant access</Button></Row>}
      {!enabled && !!status?.installed && !needsInstall && <Row title="" description={os === 'macos' ? `Turn on computer use to check ${holder}’s permissions.` : 'Turn on computer use to check that it works here.'} />}
      {os !== 'macos' && !!status?.installed && status.checks.filter((check) => !['installed', 'enabled'].includes(check.name)).map((check) => <CheckRow key={check.name} check={check} />)}
      {os === 'macos' && problems.map((check) => <Row key={check.name} title="" description={check.message} status={check.fix ?? undefined} />)}
      {os !== 'macos' && !status?.installed && problems.map((check) => <Row key={check.name} title="" description={check.message} status={check.fix ?? undefined} />)}
    </Section>
    <AppNotes />
  </>
}

/** Simulators, emulators and phones of every machine. A phone somebody holds asks each time. */
function PhonesRow() {
  const { settings } = useSettings()
  const change = (agents: boolean) => void updateSettings({ phones: { ...latestSettings()?.phones, agents } })
  return <Row title="Let agents use phones" description="On all your machines. They ask before using a phone on a cable." shared="phones"><Switch testId="computer-phones" aria-label="Let agents use phones" checked={settings?.phones?.agents ?? false} onCheckedChange={change} /></Row>
}

function DriverVersion({ status, driver }: { status: ComputerStatus; driver: ComputerDriver }) {
  const t = useTheme()
  const signed = status.signed ? (driver === 'cua_driver' ? ' · Signed by Cua AI' : ' · Checksum verified') : ''
  return <div style={{ display: 'flex', flexDirection: 'column' }}><RowDetail>{`Version ${status.version ?? 'unknown'}${signed}${status.required_version ? ` · needs ${status.required_version} or newer` : ''}`}</RowDetail>{status.app_path && <RowDetail truncate>{status.app_path}</RowDetail>}</div>
}

function InstallButton({ driver, busy, disabled, update, onClick }: { driver: ComputerDriver; busy: boolean; disabled: boolean; update: boolean; onClick: () => void }) {
  const name = DRIVER_NAME[driver]
  const label = update ? `Update ${name}` : driver === 'agent_desktop' ? `Set up ${name}` : `Install ${name}`
  return <Button testId="computer-install" variant="primary" label={label} busy={busy} disabled={disabled && !busy} onClick={onClick}>{busy ? (driver === 'agent_desktop' ? 'Setting up…' : 'Installing…') : label}</Button>
}

/** One doctor check on Windows and Linux: the same check mark as the permission rows, the fix under a failing one. */
function CheckRow({ check }: { check: ComputerCheck }) {
  const t = useTheme()
  const title = checkTitle(check.name)
  return <Row title={title} description={check.message} status={check.ok ? undefined : check.fix ?? undefined}>
    <div role="status" aria-label={check.ok ? 'OK' : 'Needs attention'} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>{check.ok && <Icon source={N.check} size={14} color={t.v('--success')} />}<Label color={check.ok ? t.textSecondary : t.text} size={13} lineHeight={18}>{check.ok ? 'OK' : 'Needs attention'}</Label></div>
  </Row>
}

/** `PermissionState`: a check and "Allowed"/"Installed", "Not allowed", or "Checking…". */
function PermissionState({ state, granted = 'Allowed' }: { state: ComputerPermission; granted?: string }) {
  const t = useTheme()
  const text = state === 'granted' ? granted : state === 'missing' ? 'Not allowed' : 'Checking…'
  return <div role="status" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{state === 'granted' && <Icon source={N.check} size={14} color={t.v('--success')} />}<Label color={state === 'missing' ? t.text : t.textSecondary} size={13} lineHeight={18}>{text}</Label></div>
}

function AllowedApp({ app, onRemove }: { app: string; onRemove: () => void }) {
  return <TokenChip testId={`computer-allowed-chip-${app}`} removeTestId={`computer-allowed-${app}`} removeLabel={`Stop allowing ${app}`} onRemove={onRemove}>{app}</TokenChip>
}

function AppNotes() {
  const t = useTheme()
  const connected = useApp((s) => s.status === 'open')
  const [notes, setNotes] = useState<ComputerNote[] | null>(null)
  const [editing, setEditing] = useState<{ bundleId: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let live = true
    client.call('computer.notes.list', {}).then((result) => live && setNotes(result.notes)).catch(() => live && setNotes([]))
    return () => { live = false }
  }, [connected])
  const save = async (note: ComputerNote, text: string) => {
    const client = getClient()
    if (!client) return
    setBusy(true)
    try {
      setNotes((await client.call('computer.notes.set', { bundle_id: note.bundle_id, text, app: note.app })).notes)
      setEditing(null)
      if (!text.trim()) toast(`Deleted the notes on ${note.app}`, { action: { label: 'Undo', onClick: () => void save(note, note.text) } })
    } catch (error) {
      toastProblem(error, { action: `save the notes on ${note.app}`, retry: () => void save(note, text) })
    } finally {
      setBusy(false)
    }
  }
  if (!notes?.length) return null
  return <Section title="App notes" note="What agents learned about each app, for the next thread that uses it.">
    {notes.map((note) => editing?.bundleId === noteKey(note)
      ? <div key={noteKey(note)} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 16 }}>
        <RowTitle>{note.app}</RowTitle>
        <TextArea testId="computer-note-text" label={`Notes on ${note.app}`} disabled={busy} value={editing.text} onChange={(text) => setEditing({ bundleId: noteKey(note), text })} minRows={5} maxRows={12} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Label color={editing.text.length > APP_NOTE_MAX_CHARS ? t.v('--destructive') : t.textSecondary} size={12} lineHeight={16}>{`${editing.text.length} of ${APP_NOTE_MAX_CHARS} characters`}</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
            <Button testId="computer-note-save" size="sm" variant="secondary" disabled={busy || editing.text === note.text || editing.text.length > APP_NOTE_MAX_CHARS} onClick={() => void save(note, editing.text)}>Save notes</Button>
          </div>
        </div>
      </div>
      : <Row key={noteKey(note)} title={note.app} description={<RowDetail>{note.text.split('\n').slice(0, 4).join('\n')}</RowDetail>}>
        <Button testId={`computer-note-edit-${noteKey(note)}`} disabled={busy} onClick={() => setEditing({ bundleId: noteKey(note), text: note.text })}>Edit</Button>
        <IconButton testId={`computer-note-delete-${noteKey(note)}`} icon={N.x} label={`Delete the notes on ${note.app}`} size="sm" disabled={busy} onClick={() => void save(note, '')} />
      </Row>)}
  </Section>
}

