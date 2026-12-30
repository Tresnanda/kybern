// The Sandboxes page: the two setup steps until a thread can run, then the threads that have a sandbox, those that need
// the person first. Services and sign-ins are kept in Settings → Sandboxes; nothing here repeats them.
import { useWindowSize } from '@gpuix/react'
import { useEffect, useMemo, useState } from 'react'
import { relativeTime } from '@/lib/format'
import { isFreeChatProject } from '../../../../packages/kybern-client/src/types.ts'
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { newThread, openThread } from '../nav/history.ts'
import { loadSandboxAgents } from '../nav/live.ts'
import { useLiveMachines } from '../machines/away.ts'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { useNav } from '../nav/store.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { getState, useApp, type StateThread } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { startInSandbox } from './choice.ts'
import { placeLabel, sandboxGroups, type SandboxRow } from './model.ts'
import { ServiceTile } from './ServiceTile.tsx'
import { SetupSteps, useSetupState } from './Setup.tsx'
import { useSandboxes, useSandboxesOn } from './store.ts'
import { SandboxMenuItems } from './ThreadItems.tsx'

const COLUMN = 720
/** The row menu's button. */
const MENU = 28
/** A new chat in the project of the last sandbox thread, else the most recent one that can run in a sandbox. */
function newSandboxThread() {
  const { projects, threads } = getState()
  const can = new Set(projects.filter((project) => project.is_git && !isGroupProject(project) && !isFreeChatProject(project.id)).map((project) => project.id))
  const recent = threads.filter((thread) => can.has(thread.project_id))
  newThread((recent.find((thread) => thread.sandbox) ?? recent[0])?.project_id ?? [...can][0])
  startInSandbox()
}

export function SandboxesPage() {
  const listed = useApp((s) => s.threads)
  const children = useNav((s) => s.children)
  const threads = useMemo(() => [...listed, ...Object.values(children as Record<string, StateThread>).filter((thread) => thread.sandbox)], [listed, children])
  // Again when a machine comes in reach: the page may open before the one that keeps the threads has connected.
  const reachable = useLiveMachines()
  useEffect(() => { void loadSandboxAgents() }, [reachable])
  const loaded = useSandboxes((s) => s.loaded)
  const failed = useSandboxes((s) => !!s.error)
  const setup = useSetupState()
  // The steps stay, checked, until the person leaves or starts a thread: finishing one doesn't make the page jump.
  const [settingUp, setSettingUp] = useState(false)
  const groups = sandboxGroups(threads)
  if (groups.length) return <InUse groups={groups} />
  if (!loaded && !failed) return <div testId="sandboxes-loading" style={{ flexGrow: 1 }} />
  if (!setup.ready && !settingUp) setSettingUp(true)
  if (settingUp || !setup.ready) return <NotSetUp ready={setup.ready} />
  return <Empty testId="sandboxes-empty">
    <EmptyHeader play={false}>
      <EmptyMedia variant="icon" icon={N.sandboxes} />
      <EmptyTitle>No threads in a sandbox</EmptyTitle>
    </EmptyHeader>
    <EmptyContent><Button size="lg" variant="primary" testId="sandboxes-new" onClick={newSandboxThread}>New thread</Button></EmptyContent>
  </Empty>
}

function NotSetUp({ ready }: { ready: boolean }) {
  const t = useTheme()
  const g = useGlass()
  return <virtual-list testId="sandboxes-setup" style={{ flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    <div key="setup" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingLeft: 24, paddingRight: 24, paddingTop: 88, paddingBottom: 64 }}>
      <Label color={t.text} size={24} lineHeight={30} weight={600} style={{ textAlign: 'center' }}>Run threads in the cloud</Label>
      <div style={{ ...settingsCardStyle(t, g), display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 480, marginTop: 32, padding: 20, borderRadius: 16 }}><SetupSteps /></div>
      {/* Its place is kept, so finishing the second step moves nothing. */}
      <div style={{ display: 'flex', height: 32, marginTop: 24 }}>{ready && <Button size="lg" variant="primary" testId="sandboxes-start" onClick={newSandboxThread}>New thread</Button>}</div>
    </div>
  </virtual-list>
}

function InUse({ groups }: { groups: ReturnType<typeof sandboxGroups> }) {
  const t = useTheme()
  // Only another machine's threads are in a sandbox: this computer can't start one.
  const here = useSandboxesOn()
  const width = useWindowSize({ intervalMs: 300 }).width - 60
  const gutter = Math.max(width < 640 ? 12 : 32, (width - COLUMN) / 2)
  return <virtual-list testId="sandboxes-page" style={{ flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    <div key="title" style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: gutter + 12, paddingRight: gutter + 12, paddingTop: 40, paddingBottom: 12 }}>
      <Label color={t.text} size={24} lineHeight={30} weight={600} style={{ flexGrow: 1, minWidth: 0 }}>Sandboxes</Label>
      {here && <Button variant="primary" testId="sandboxes-new" onClick={newSandboxThread}>New thread</Button>}
    </div>
    {groups.flatMap((group) => [
      <div key={`group:${group.id}`} testId={`sandboxes-group-${group.id}`} style={{ display: 'flex', paddingLeft: gutter + 12, paddingRight: gutter + 12, paddingTop: 20, paddingBottom: 6 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500}>{group.title}</Label>
      </div>,
      ...group.rows.map((row) => <Row key={row.thread.id} row={row as SandboxRow<StateThread>} gutter={gutter} />),
    ])}
    <div key="end" style={{ height: 64 }} />
  </virtual-list>
}

function Row({ row, gutter }: { row: SandboxRow<StateThread>; gutter: number }) {
  const t = useTheme()
  const { thread, state } = row
  const project = useApp((s) => s.projects.find((item) => item.id === thread.project_id)?.name)
  const open = () => openThread(thread.id, thread.machineId)
  const place = placeLabel(row, project)
  // The menu lies beside the row's own button, not in it: a press on it must not open the thread.
  return <div style={{ position: 'relative', paddingLeft: gutter, paddingRight: gutter }}>
    <div
      testId={`sandbox-row-${thread.id}`} role="button" tabIndex={0} aria-label={`${thread.title || 'Untitled'}, ${state.word ? `${state.word}, ` : ''}${place}`}
      onClick={open} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') open() }}
      style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 56, paddingLeft: 12, paddingRight: 12 + MENU + 8, borderRadius: 12, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.05) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } }}
    >
      <ServiceTile service={thread.sandbox!.service} size={32} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
        <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{thread.title || 'Untitled'}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={18} truncate>{place}</Label>
      </div>
      {state.word && <Label color={state.urgent ? t.text : t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{state.word}</Label>}
      <Label color={t.textSecondary} size={13} lineHeight={18} style={{ width: 32, flexShrink: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } as never}>{relativeTime(thread.sandbox!.since)}</Label>
    </div>
    <div style={{ position: 'absolute', right: gutter + 12, top: 14, display: 'flex' }}>
      <Menu align="end" minWidth={190} testId={`sandbox-row-menu-${thread.id}`} trigger={(shown) => <IconButton icon={N.ellipsis} label={`Actions for ${thread.title || 'Untitled'}`} active={shown} />}>
        <MenuItem id="open" icon={N.arrowRight} label="Open" onSelect={open} />
        <SandboxMenuItems thread={thread} />
      </Menu>
    </div>
  </div>
}
