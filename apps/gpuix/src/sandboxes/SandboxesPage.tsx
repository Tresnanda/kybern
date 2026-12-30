// The Sandboxes page: the two setup steps until a sandbox can be made, then what the sandboxes cost this month and the sandboxes
// themselves, whichever machine keeps them. Threads are in the sidebar; here a sandbox only says who uses it. Services, sign-ins
// and the monthly limit are kept in Settings → Sandboxes.
import { useWindowSize } from '@gpuix/react'
import { useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { N } from '../nav/glyphs.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { Label, useTheme } from '../ui.tsx'
import { useSandboxList } from './list.ts'
import { SandboxMonth } from './SandboxMonth.tsx'
import { SandboxRow } from './SandboxRow.tsx'
import { SetupSteps, useSetupState } from './Setup.tsx'
import { showSandboxSheet, useSandboxes, useSandboxesOn } from './store.ts'

const COLUMN = 720
const newSandbox = () => showSandboxSheet({ kind: 'new' })

export function SandboxesPage() {
  const list = useSandboxList()
  const loaded = useSandboxes((s) => s.loaded)
  const failed = useSandboxes((s) => !!s.error)
  const setup = useSetupState()
  // The steps stay, checked, until the person leaves or makes a sandbox: finishing one doesn't make the page jump.
  const [settingUp, setSettingUp] = useState(false)
  const { sandboxes, cost, problem, costProblem } = list
  if (list.ready && (sandboxes.length || problem)) return <InUse {...list} />
  if (!list.loaded || (!loaded && !failed)) return <div testId="sandboxes-loading" style={{ flexGrow: 1 }} />
  if (!setup.ready && !settingUp) setSettingUp(true)
  if (settingUp || !setup.ready) return <NotSetUp ready={setup.ready} />
  // All of them are deleted, and the month still has what they cost.
  if (cost?.total.running_seconds || costProblem) return <InUse {...list} />
  return <Empty testId="sandboxes-empty">
    <EmptyHeader play={false}>
      <EmptyMedia variant="icon" icon={N.sandboxes} />
      <EmptyTitle>No sandboxes</EmptyTitle>
    </EmptyHeader>
    <EmptyContent><Button size="lg" variant="primary" testId="sandboxes-new" onClick={newSandbox}>New sandbox</Button></EmptyContent>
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
      <div style={{ display: 'flex', height: 32, marginTop: 24 }}>{ready && <Button size="lg" variant="primary" testId="sandboxes-start" onClick={newSandbox}>New sandbox</Button>}</div>
    </div>
  </virtual-list>
}

function InUse({ sandboxes, cost, problem, costProblem, again }: ReturnType<typeof useSandboxList>) {
  const t = useTheme()
  // Only another machine's threads are in a sandbox: this computer can't start one.
  const here = useSandboxesOn()
  const width = useWindowSize({ intervalMs: 300 }).width - 60
  const gutter = Math.max(width < 640 ? 12 : 32, (width - COLUMN) / 2)
  const inset = { display: 'flex', flexDirection: 'column', paddingLeft: gutter + 12, paddingRight: gutter + 12 } as const
  return <virtual-list testId="sandboxes-page" style={{ flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    <div key="title" style={{ ...inset, flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 40, paddingBottom: 20 }}>
      <Label color={t.text} size={24} lineHeight={30} weight={600} style={{ flexGrow: 1, minWidth: 0 }}>Sandboxes</Label>
      {here && <Button testId="sandboxes-new" onClick={newSandbox}>New sandbox</Button>}
    </div>
    {cost && cost.total.running_seconds > 0
      ? <div key="month" style={{ ...inset, paddingTop: 16, paddingBottom: 40 }}><SandboxMonth cost={cost} /></div>
      : costProblem && !problem && <div key="month" style={{ ...inset, paddingBottom: 24 }}><ProblemLine error={costProblem} action="read what sandboxes cost" retry={again} testId="sandboxes-cost-problem" /></div>}
    {problem && <div key="problem" style={{ ...inset, paddingBottom: 12 }}><ProblemLine error={problem} action="load the sandboxes" retry={again} testId="sandboxes-problem" /></div>}
    {sandboxes.map((item, i) => <SandboxRow key={`${item.machineId ?? ''}:${item.box_id}`} item={item} gutter={gutter} first={i === 0} />)}
    <div key="end" style={{ height: 64 }} />
  </virtual-list>
}
