// Settings › About (desktop `SettingsScreen.tsx` `About`, `AppUpdateRow`,
// `CommandLineRow`): the app version with its update action, the update track,
// the connected daemon, and the bundled `kybern` command (`platform/cli.ts`).
import { useEffect, useState } from 'react'
import { Label, useTheme } from '../ui.tsx'
import { toast } from '../shell/toasts.tsx'
import { canCheckForUpdates, checkForAppUpdate, installAppUpdate, manualUpdateText, updateTrackChanged, useAppUpdate, type UpdateTrack } from '../platform/update.ts'
import { CopyUpdateCommand } from '../platform/UpdateSurface.tsx'
import { cliStatus, installCli, managedCliCopy, removeOtherCli, uninstallCli, type CliStatus } from '../platform/cli.ts'
import { PageBlock, Row, Section } from './controls.tsx'
import { errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { cliActionPhrase, cliRefusedCopy } from './cliProblem.ts'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { getClient } from '../state.ts'
import { problemSentence } from '../problems/sentence.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { useResource } from './resource.ts'
import { RowDetail, RowTitle, RowValue } from './type.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

type Line = { text: string; tone?: 'muted' | 'warning' | 'error' }

/** `Row` with a description of several lines (desktop rows use spans with roles). */
function DetailRow({ title, lines, children, testId }: { title: string; lines: Line[]; children?: React.ReactNode; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, minHeight: 48, paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
      <RowTitle>{title}</RowTitle>
      {lines.map((line, i) => <RowDetail key={i} color={line.tone === 'error' ? t.red : line.tone === 'warning' ? t.warning : t.textTertiary}>{line.text}</RowDetail>)}
    </div>
    {children && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{children}</div>}
  </div>
}

function AppUpdateRow() {
  const update = useAppUpdate(s => s)
  const busy = update.phase === 'checking' || update.phase === 'installing'
  const label = update.phase === 'checking' ? 'Checking…'
    : update.phase === 'installing' ? (update.progress === null ? 'Installing…' : `Installing… ${Math.round(update.progress * 100)}%`)
    : update.phase === 'available' ? (update.manual ? `Download ${update.version}` : `Update to ${update.version}`)
    : 'Check for updates'
  const status = update.phase === 'available' ? (update.manual ? `${update.version} is out. ${manualUpdateText(update.manual)}` : `${update.version} is ready. Installing restarts the app and the agents running on this machine.`)
    : update.phase === 'error' ? update.error
    : update.phase === 'current' && update.unpublished ? `Kybern ${update.unpublished} is out. This preview updates once its build is published.`
    : update.phase === 'current' && update.checkedAt ? `Up to date · Checked ${new Date(update.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : null
  // Up to date is one short line with the version; anything to read or do gets a line of its own.
  const version = update.appVersion ?? '…'
  const lines: Line[] = !status ? [{ text: version }]
    : update.phase === 'current' && !update.unpublished ? [{ text: `${version} · ${status}` }]
    : [{ text: version }, { text: status, tone: update.phase === 'error' ? 'error' : 'muted' }]
  return <DetailRow title="Kybern" testId="about-app" lines={lines}>
    {update.phase === 'available' && update.manual?.command && <CopyUpdateCommand command={update.manual.command} testId="about-update-copy" />}
    {canCheckForUpdates() && <Button testId="about-update" disabled={busy} onClick={() => void (update.phase === 'available' ? installAppUpdate() : checkForAppUpdate({ manual: true }))}>{label}</Button>}
  </DetailRow>
}

const TRACK_OPTIONS = [{ value: 'stable', label: 'Stable' }, { value: 'dev', label: 'Dev' }] as const

/** A version with a prerelease part (`0.21.0-dev.2`) is a dev build. */
const isDevBuild = (version: string | null) => !!version && /^v?\d+\.\d+\.\d+-/.test(version)

/**
 * The daemon's `update_track` setting (shared across the machine network): this app and every daemon that updates
 * itself read it. Leaving Dev never downgrades; its line says so.
 */
function UpdateTrackRow() {
  const { settings } = useSettings()
  const appVersion = useAppUpdate(s => s.appVersion)
  if (!settings) return null
  const track: UpdateTrack = settings.update_track === 'dev' ? 'dev' : 'stable'
  // One line, about what the other choice would do (or what this one is still waiting for).
  const description = track === 'dev' ? 'Stable takes over once it is newer than this version.'
    : isDevBuild(appVersion) ? `Kybern stays on ${appVersion} until Stable is newer.`
    : 'Dev gets new features first and may have rough edges.'
  const choose = (value: string) => {
    const next = value === 'dev' ? 'dev' : 'stable'
    if (next === track) return
    // Look again only once the daemon saved it; a failed save shows its error and leaves the track as it was.
    void updateSettings({ update_track: next }).then(() => { if (latestSettings()?.update_track === next) updateTrackChanged(next) })
  }
  return <Row title="Update track" description={description} shared="update_track">
    <Segmented testId="about-update-track" aria-label="Update track" options={TRACK_OPTIONS} value={track} onChange={choose} />
  </Row>
}

/** A detail nobody changes here: its name leads and its value trails, selectable. */
function Fact({ title, children }: { title: string; children: string }) {
  return <Row title={title}><RowValue truncate style={{ userSelect: 'text' }}>{children}</RowValue></Row>
}

export function About() {
  const info = useResource('daemon.info', {})
  const { settings } = useSettings()
  const remote = !activeEnvironment().local
  const appVersion = useAppUpdate(s => s.appVersion)
  // The daemon is worth a row only when it isn't this app's own: another version, or another machine's.
  const other = info.data && info.data.version !== appVersion ? info.data : null
  return <>
    <Section>
      <AppUpdateRow />
      <UpdateTrackRow />
      {info.error && <div style={{ padding: 16 }}><ProblemLine error={info.error} action="read this machine's details" retry={info.refresh} testId="about-problem" /></div>}
      {remote && <DaemonUpdateRow key="daemon-update" />}
      {remote && settings && <Row key="daemon-auto" title="Update the daemon automatically" shared="auto_update_daemon"><Switch aria-label="Update the daemon automatically" checked={settings.auto_update_daemon} onCheckedChange={(auto_update_daemon) => void updateSettings({ auto_update_daemon })} /></Row>}
      {!remote && other && <Fact key="daemon" title="Daemon">{`${other.version} · ${other.hostname}`}</Fact>}
      {info.data && <Fact key="data" title="Data folder">{info.data.data_dir}</Fact>}
      <CommandLineRow key="cli" />
    </Section>
    <PageBlock><Notice /></PageBlock>
  </>
}

/** A daemon on another machine: its version, and its own update. */
function DaemonUpdateRow() {
 const t = useTheme()
 const info = useResource('daemon.info', {})
 const update = useResource('daemon_update.status', {}, !activeEnvironment().local)
 const [busy, setBusy] = useState(false)
 const [error, setError] = useState('')
 const status = update.data
 const act = async () => {setBusy(true);setError('');try {await getClient()!.call(status?.status === 'available' ? 'daemon_update.run' : 'daemon_update.check', {});update.refresh()} catch(e) {setError(problemSentence(e, { action: 'update the daemon' }))} finally {setBusy(false)}}
 return <Row title="Daemon" description={info.data ? `${info.data.hostname} · ${info.data.os} ${info.data.arch}` : '…'}><div style={{display:'flex',flexDirection:'column',alignItems:'flex-end',gap:8}}><div style={{display:'flex',alignItems:'center',gap:12}}><RowValue>{info.data?.version??'…'}</RowValue><Button testId="settings-daemon-check" disabled={busy} onClick={()=>void act()}>{busy?'Checking…':status?.status==='available'&&status.latest_version?`Update to ${status.latest_version}`:'Check for updates'}</Button></div>{error&&<Label color={t.red} size={12}>{error}</Label>}</div></Row>
}

/** Under the last section: the brand marks Settings → Tools draws (`mcp/brands.ts`). */
function Notice() {
  return <div testId="about-trademarks" style={{ display: 'flex', paddingLeft: 16 }}><RowDetail style={{ maxWidth: 640 }}>Logos are trademarks of their owners, among them the Boat and instabox marks.</RowDetail></div>
}

/** The `kybern` command shipped inside the app: a link made here (macOS, a Linux AppImage), or the installer's or package's own (Windows, deb, rpm). */
function CommandLineRow() {
  const [status, setStatus] = useState<CliStatus | null>(null)
  const [busy, setBusy] = useState<'install' | 'uninstall' | 'remove' | null>(null)
  const [justInstalled, setJustInstalled] = useState(false)
  useEffect(() => {
    let canceled = false
    void cliStatus().then(next => { if (!canceled) setStatus(next) }).catch(() => {})
    return () => { canceled = true }
  }, [])
  const run = async (action: 'install' | 'uninstall' | 'remove') => {
    setBusy(action)
    try {
      const next = action === 'install' ? await installCli() : action === 'uninstall' ? await uninstallCli() : await removeOtherCli(status?.resolved ?? '')
      setStatus(next)
      setJustInstalled(action !== 'uninstall' && next.installed)
    } catch (error) {
      const text = errorMessage(error)
      const refused = cliRefusedCopy(action, text)
      if (text === 'canceled') return
      if (refused) toast.problem(refused.title, { tone: 'warning', icon: 'lock', description: refused.body, secondary: { label: 'Copy', onClick: () => { void writeClipboardText(text).catch(() => {}) } } })
      else toastProblem(error, { action: cliActionPhrase(action), retry: () => void run(action) })
    } finally { setBusy(null) }
  }
  if (!status) return <Row title="Terminal command" description="Checking…" />
  if (status.method === 'unavailable') return <Row title="Terminal command" description={status.problem ?? 'Not available in this build.'} />
  // Shorter, familiar paths in a terminal context: ~/.local/bin/kybern.
  const tidy = (file: string) => status.home && (file.startsWith(`${status.home}/`) || file.startsWith(`${status.home}\\`)) ? `~${file.slice(status.home.length)}` : file
  const where = tidy(status.target ?? '')
  // The Windows installer and Linux packages own the command: say whether it is on PATH, offer nothing to install or remove.
  if (status.method === 'path' || status.method === 'package') {
    const copy = managedCliCopy(status.method === 'path' ? 'installer' : 'package') ?? ''
    return <DetailRow title="Terminal command" testId="about-cli" lines={[{ text: status.installed ? `Installed at ${where}. It updates with the app.` : copy }, ...(status.problem ? [{ text: status.problem, tone: 'warning' as const }] : [])]} />
  }
  const description = status.installed ? `Installed at ${where}. It updates with the app.` : 'Adds kybern to your terminal. It updates with the app.'
  const other = status.resolved && (status.shadowed || !status.installed) ? status.resolved : null
  const otherVersion = status.resolved_version ? `kybern ${status.resolved_version}` : 'another kybern'
  const notes: Line[] = []
  if (status.problem) notes.push({ text: status.problem, tone: 'warning' })
  if (status.installed && status.shadowed && other) notes.push({ text: `Terminals still run ${otherVersion} at ${tidy(other)}, which comes first on your PATH.`, tone: 'warning' })
  else if (!status.installed && other) notes.push({ text: `Terminals currently run ${otherVersion} at ${tidy(other)}.` })
  if (status.installed && !status.target_on_path) notes.push({ text: `Add ${tidy(status.target ?? '').replace(/[\\/][^\\/]+$/, '')} to your PATH to use it.`, tone: 'warning' })
  else if (justInstalled && !status.shadowed) notes.push({ text: 'Open a new terminal window to use it.' })
  const canInstall = !status.installed && !status.problem
  return <DetailRow title="Terminal command" testId="about-cli" lines={[{ text: description }, ...notes]}>
      {status.installed && status.shadowed && other && <Button testId="cli-remove-other" disabled={busy !== null} onClick={() => void run('remove')}>{busy === 'remove' ? 'Removing…' : 'Remove older copy'}</Button>}
      {canInstall && <Button testId="cli-install" disabled={busy !== null} onClick={() => void run('install')}>{busy === 'install' ? 'Installing…' : status.needs_admin ? 'Install…' : 'Install'}</Button>}
      {status.installed && <Button testId="cli-uninstall" disabled={busy !== null} onClick={() => void run('uninstall')}>{busy === 'uninstall' ? 'Uninstalling…' : 'Uninstall'}</Button>}
  </DetailRow>
}
