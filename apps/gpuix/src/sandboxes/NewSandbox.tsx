// "New sandbox" of the Sandboxes page: for which project, at which service and how large. The services and sizes look as in the Run
// on picker. Env files nobody decided about are asked for in the same sheet, before the sandbox is made.
import { menuFill } from '../kit/menuRow.tsx'
import { useEffect, useMemo, useState } from 'react'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { defaultEnvFiles } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { sizesFor } from '../../../../packages/kybern-client/src/sandboxSystems.ts'
import { SANDBOX_SUBJECTS, type SandboxProjectInfo, type SandboxSizeInfo, type SandboxSystem } from '../../../../packages/kybern-client/src/types.ts'
import { listRowStyle, RailRowContent, railStyle, useRailRow } from '../composer/PickerPanel.tsx'
import { LIST_PAD, RAIL_GAP, RAIL_PAD, RAIL_ROW_HEIGHT, ROW_HEIGHT } from '../composer/pickerSizes.ts'
import { SizeLine } from '../composer/RunOnPicker.tsx'
import { digits, sizeCells, stepRow, stepSystem } from '../composer/runOn.ts'
import { getData, patchDraft } from '../composer/store.ts'
import { RADIUS, useControls } from '../kit/controls.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { Select } from '../kit/Select.tsx'
import { useLiveMachines } from '../machines/away.ts'
import { N } from '../nav/glyphs.ts'
import { describe } from '../problems/describe.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { EnvFileList } from '../provision/parts.tsx'
import { getFocusedPaneId, requireThreadClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { preferredSize, sandboxOffers, systemInfo, type SandboxOffer } from './model.ts'
import { likelyProject, sandboxProjects } from './projects.ts'
import { ServiceTile } from './ServiceTile.tsx'
import { SystemChoice } from './SystemChoice.tsx'
import { close, SheetStep } from './sheetParts.tsx'
import { loadMissingSizes, useSandboxSource } from './store.ts'
import { ProjectIcon } from '../projects/ProjectIcon.tsx'

const lastUsed = () => { const { sandboxLast, sandboxSizes, sandboxSystems } = getData(getFocusedPaneId()).draft; return { service: sandboxLast?.service, sizes: sandboxSizes ?? {}, systems: sandboxSystems ?? {} } }

export function NewSandbox({ system: asked }: { system?: SandboxSystem }) {
  const listed = useApp((s) => s.projects)
  const live = useLiveMachines()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const projects = useMemo(sandboxProjects, [listed, live])
  const [projectId, setProjectId] = useState(() => likelyProject(projects)?.id)
  const project = projects.find((item) => item.id === projectId) ?? projects[0]
  const home = project?.home
  const { services, sizes } = useSandboxSource(home)
  useEffect(() => loadMissingSizes(home), [home])
  const offers = useMemo(() => sandboxOffers(services, sizes), [services, sizes])
  const [picked, setPicked] = useState<{ service?: string | undefined; sizes: Record<string, string>; system?: SandboxSystem | undefined }>(() => ({ sizes: lastUsed().sizes, system: asked }))
  // Asked for a system, the sheet opens at a service that has it.
  const offer = offers.find((item) => item.service === picked.service) ?? (asked && offers.find((item) => item.systems?.some((info) => info.system === asked))) ?? offers.find((item) => item.service === lastUsed().service) ?? offers[0]
  const systems = offer?.systems?.map((info) => info.system) ?? []
  // The project's last one, as in a new chat.
  const wanted = picked.system ?? (project ? lastUsed().systems[project.id] : undefined)
  const system = wanted && systems.includes(wanted) ? wanted : 'standard'
  const info = systemInfo(offer, system)
  const sizesNow = offer ? sizesFor(info, offer.sizes) : []
  const size = offer && preferredSize({ ...offer, sizes: sizesNow }, picked.sizes[offer.service])

  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const [question, setQuestion] = useState<SandboxProjectInfo | null>(null)
  const [files, setFiles] = useState<string[]>([])

  const create = async (envFiles?: string[]) => {
    if (busy || !project || !offer) return
    setBusy(true); setProblem(null)
    const about = { project_id: project.ownId, service: offer.service }
    try {
      const client = requireThreadClient(null, home)
      if (envFiles) await client.call('sandboxes.project.update', { ...about, env_files: envFiles })
      try { await client.call('sandboxes.create', { ...about, ...(size ? { size } : {}), ...(system === 'standard' ? {} : { system }) }) } catch (error) {
        if (envFiles || problemOf(error)?.subject !== SANDBOX_SUBJECTS.envFiles) throw error
        const info = await client.call('sandboxes.project.get', about)
        setFiles(defaultEnvFiles(info)); setQuestion(info); setBusy(false)
        return
      }
      // The next chat starts from the same choice, unless a chat can't have it.
      if (!info || info.in_chats) patchDraft({
        sandboxLast: { service: offer.service }, ...(size ? { sandboxSizes: { ...lastUsed().sizes, [offer.service]: size } } : {}),
        ...(info ? { sandboxSystems: { ...lastUsed().systems, [project.id]: system } } : {}),
      })
      close()
    } catch (error) { setProblem(failure('make the sandbox', error)); setBusy(false) }
  }
  // A fix opens somewhere else, such as the limit in Settings, so the sheet makes way for it.
  const shown = problem && problemProps(describe(problem.error, { action: problem.action }), {}, 'sandbox-new-problem')
  const trouble = shown && <ProblemRow {...shown} primary={shown.primary && { ...shown.primary, onClick: () => { close(); shown.primary!.onClick() } }} secondary={undefined} />

  if (question) {
    const none = !files.length
    return <SheetStep
      testId="sandbox-new-env" title={`Copy env files to ${offer?.name ?? 'the sandbox'}?`} description="Agents in the sandbox can read them."
      other={none ? undefined : { label: 'Don’t copy', testId: 'sandbox-new-env-none', onClick: () => void create([]) }}
      primary={{ label: none ? 'Don’t copy' : 'Copy', testId: 'sandbox-new-env-go', busy, focus: true, onClick: () => void create(files) }}
    >
      <EnvFileList testId="sandbox-new-env" plan={question} selected={files} onChange={setFiles} disabled={busy} hint={null} />
      {trouble}
    </SheetStep>
  }
  return <SheetStep testId="sandbox-new" title="New sandbox" primary={{ label: 'Create', testId: 'sandbox-new-create', busy, disabled: !project || !offer, onClick: () => void create() }}>
    <Select
      testId="sandbox-new-project" label="Project" placeholder="Add a project first" size="lg" surface="composer" align="start" value={project?.id ?? null} onValueChange={(id) => { setProjectId(id); setProblem(null) }} disabled={busy}
      options={projects.map((item) => ({ value: item.id, label: item.name, lead: (at) => <ProjectIcon projectId={item.id} group={item.group} {...at} /> }))}
    />
    <Sizes
      offers={offers} service={offer?.service} sizes={sizesNow} size={size} systems={systems} system={system} onSystem={(next) => { setPicked((now) => ({ ...now, system: next })); setProblem(null) }} disabled={busy} onEnter={() => void create()}
      onService={(service) => { setPicked((now) => ({ ...now, service })); setProblem(null) }}
      onSize={(id) => { if (offer) setPicked((now) => ({ ...now, service: offer.service, sizes: { ...now.sizes, [offer.service]: id } })); setProblem(null) }}
    />
    {trouble}
  </SheetStep>
}

/** The line of systems over the sizes, for a service that has several: on the line of the first service. */
const SYSTEMS_HEIGHT = 2 * RAIL_PAD + RAIL_ROW_HEIGHT
/** Rows that show before a list scrolls; the edge cuts through the next one. */
const MOST_ROWS = 6.6

/** The Run on picker's two columns, standing in the sheet. Its height is that of the longest list, so choosing moves nothing. */
export function Sizes({ offers, service, sizes, size, systems, system, onSystem, disabled, onService, onSize, onEnter }: {
  offers: readonly SandboxOffer[]
  service: string | undefined
  sizes: readonly SandboxSizeInfo[]
  size: string | undefined
  systems: readonly SandboxSystem[]
  system: SandboxSystem
  onSystem: (system: SandboxSystem) => void
  disabled: boolean
  onService: (service: string) => void
  onSize: (size: string) => void
  onEnter: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const railed = offers.length > 1
  const most = Math.max(1, ...offers.map((offer) => offer.sizes.length))
  const height = Math.max(most > MOST_ROWS ? Math.round(MOST_ROWS * ROW_HEIGHT) + LIST_PAD : most * ROW_HEIGHT + 2 * LIST_PAD, railed ? offers.length * RAIL_ROW_HEIGHT + (offers.length - 1) * RAIL_GAP + 2 * RAIL_PAD : 0) + 2 + (offers.some((offer) => offer.systems) ? SYSTEMS_HEIGHT : 0)
  const cells = sizes.map((item) => ({ id: item.id, size: sizeCells(item, sizes) }))
  const cpus = digits(cells.map((item) => item.size.cpus)), memory = digits(cells.map((item) => item.size.memoryGb))
  const focus = { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } }
  // Each column is one stop for Tab, and the arrows choose in it.
  const keys = (ids: readonly string[], chosen: string | undefined, choose: (id: string) => void) => (e: { key?: string; preventDefault?: () => void }) => {
    if (disabled) return
    if (e.key === 'enter') return onEnter()
    if (e.key !== 'up' && e.key !== 'down') return
    e.preventDefault?.()
    choose(stepRow(ids.map((id) => ({ id })), chosen ?? '', e.key === 'down' ? 1 : -1))
  }
  const systemKeys = (e: { key?: string; preventDefault?: () => void }) => {
    if (disabled) return
    if (e.key === 'enter') return onEnter()
    if (e.key !== 'left' && e.key !== 'right') return
    e.preventDefault?.()
    const next = stepSystem(systems, system, e.key === 'left' ? -1 : 1)
    if (next) onSystem(next)
  }
  return <div testId="sandbox-new-sizes" style={{ display: 'flex', height, borderWidth: 1, borderColor: c.ink(0.08), borderRadius: RADIUS.lg, overflow: 'hidden' }}>
    {railed && <div role="tablist" aria-orientation="vertical" aria-label="Service" tabIndex={0} onKeyDown={keys(offers.map((offer) => offer.service), service, onService)} style={{ ...railStyle(c.ink, true), borderTopLeftRadius: RADIUS.lg, borderBottomLeftRadius: RADIUS.lg, ...focus }}>
      {offers.map((offer) => <ServiceRow key={offer.service} offer={offer} selected={offer.service === service} onClick={() => { if (!disabled) onService(offer.service) }} />)}
    </div>}
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, height: '100%' }}>
    {systems.length > 0 && <div style={{ display: 'flex', alignItems: 'center', height: SYSTEMS_HEIGHT, flexShrink: 0, paddingLeft: 6 }}><SystemChoice systems={systems} value={system} onChange={onSystem} disabled={disabled} onKeyDown={systemKeys} /></div>}
    <div role="radiogroup" aria-label="Size" tabIndex={0} autoFocus onKeyDown={keys(sizes.map((item) => item.id), size, onSize)} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0, padding: LIST_PAD, ...(systems.length ? { paddingTop: 0 } : {}), borderRadius: RADIUS.lg, overflowY: 'scroll', ...focus }}>
      {cells.map((item) => {
        const on = item.id === size
        return <div
          key={item.id} testId={`sandbox-new-size-${item.id}`} role="radio" aria-checked={on} aria-label={[`${item.size.cpus} CPUs, ${item.size.memoryGb} GB`, item.size.price].filter(Boolean).join(', ')}
          onClick={() => { if (!disabled) onSize(item.id) }}
          style={{ ...listRowStyle(t, { selected: on, active: false }), height: ROW_HEIGHT, flexShrink: 0, ...(on ? {} : { hover: menuFill(t, { active: true }) }) }}
        >
          <SizeLine size={item.size} cpuDigits={cpus} memoryDigits={memory} />
        </div>
      })}
      {/* The service hasn't said what it has: it gives the size it usually does. */}
      {!cells.length && !!service && <div style={{ ...listRowStyle(t, { selected: true, active: false }), height: ROW_HEIGHT }}><Label color={t.text} lineHeight={18} style={{ flexGrow: 1 }}>Usual size</Label></div>}
    </div>
    </div>
  </div>
}

function ServiceRow({ offer, selected, onClick }: { offer: SandboxOffer; selected: boolean; onClick: () => void }) {
  const { color, style } = useRailRow(selected)
  return <div testId={`sandbox-new-service-${offer.service}`} role="tab" aria-selected={selected} aria-label={offer.name} onClick={onClick} style={style}>
    <RailRowContent color={color} lead={<ServiceTile service={offer.service} size={14} />}>{offer.name}</RailRowContent>
  </div>
}
