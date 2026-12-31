// The Run on picker of a new chat's composer: where the thread runs. A list of the person's computers, and once a sandbox service
// is connected the model picker's panel (`PickerPanel.tsx`): the places in the rail, and what each offers in the pane (the
// computers, a new sandbox by size, the ones the project already has). Checkout or a new worktree is the tray's own chip.
//
// A click on a row picks it and closes. The panel is as tall as what it shows. What the rows are and do is `runOn.ts`.
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { shortSandboxName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { Project, ProjectId } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { MenuIcon, MenuLead } from '../kit/menuRow.tsx'
import { digitsWidth, Tabular } from '../kit/Tabular.tsx'
import { useControls } from '../kit/controls.ts'
import { glyphOfMachine, machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { observeElementBounds } from '../native/layout.ts'
import { listScrollTop } from '../native/listScroll.ts'
import { DISCLOSURE, EASE } from '../motion/kit.tsx'
import { Tip } from '../nav/overlay.tsx'
import { isEmacsCtrl } from '../platform/keys.ts'
import { problemLine } from '../problems/describe.ts'
import { MachineSetupSheet } from '../provision/MachineSetupSheet.tsx'
import { chooseSandbox, NO_SANDBOX, startInSandbox, type SandboxChoice } from '../sandboxes/choice.ts'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { SystemChoice } from '../sandboxes/SystemChoice.tsx'
import { stepSystem, type SandboxSystem } from '../sandboxes/systems.ts'
import { loadMissingSizes, openSandboxSetup } from '../sandboxes/store.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { usePaneCompact, usePaneId } from '../state.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { revealItem } from './listReveal.ts'
import { finishMachineSetup } from './machineSetup.ts'
import { chooseMachine, loadGroupPaths, type MachineTarget } from './machineTarget.ts'
import { muted, PickerSeparator, usePickerEscape } from './Menu.tsx'
import { listRowStyle, PickerPanel, RailRowContent, railStyle, SectionHeader, useRailRow } from './PickerPanel.tsx'
import { LIST_PAD, PANE_WIDTH, PANEL_WIDTH, RAIL_GAP, RAIL_ROW_HEIGHT, ROW_HEIGHT } from './pickerSizes.ts'
import {
  chosenPlace, digits, itemHeight, onlyRow, paneItems, panelHeight, paneTop, RAIL_INSET, railGroups, rowsOf, runOnLabel, runOnPlaces, stepRow,
  type PlaceGlyph, type RunOnAction, type RunOnInput, type RunOnPlace, type RunOnRow, type SizeCells,
} from './runOn.ts'
import { getData, loadMachineLists } from './store.ts'

/** How much of the next row shows under the one the keys moved to. */
const PEEK = 16
const FRAME_MS = 16
const REVEAL_TRIES = 20

export interface RunOnPickerProps {
  target: MachineTarget
  /** Where else the chat can run: a sandbox (`sandboxes/choice.ts`). */
  sandbox?: SandboxChoice
  projectId?: ProjectId | null
  /** The project as the computer the person is at lists it. */
  project?: Project | undefined
}

export function RunOnPicker({ target, sandbox = NO_SANDBOX, projectId, project }: RunOnPickerProps) {
  const t = useTheme()
  const paneId = usePaneId()
  const [open, setOpen] = useState(false)
  const [setup, setSetup] = useState<string | null>(null)
  const [error, setError] = useState('')
  const loadingPaths = useRef(false)
  usePickerEscape(open)
  // Every machine that can be picked has its agents read once the chip shows, so choosing one paints its chips at once.
  const online = target.choices.filter((choice) => choice.selectable && choice.state === 'online' && !choice.isLocal).map((choice) => choice.machineId).join(',')
  useEffect(() => { for (const id of online ? online.split(',') : []) void loadMachineLists(id) }, [online])
  const { choices, chosen } = target
  const input = useMemo<RunOnInput>(() => ({ choices, chosen, project, sandbox }), [choices, chosen, project, sandbox])
  const label = runOnLabel(input)
  const fit = useFooterFit()
  const compact = usePaneCompact()
  if (!target.show && !sandbox.offered) return null

  const moveTo = (machineId: string) => {
    const remembered = getData(paneId).draft.machines?.[target.key]
    if (machineId !== chosen?.machineId || (remembered && remembered !== machineId)) chooseMachine(target.key, machineId, paneId, chosen?.machineId)
  }
  const retryPaths = (machineId: string) => {
    if (target.groupPathsReady !== false || machineId !== chosen?.machineId || !target.projectId || loadingPaths.current) return
    loadingPaths.current = true
    void loadGroupPaths(target.projectId, machineId, paneId)
      .catch((e: unknown) => setError(problemLine(e, { action: 'reach the project on that machine' })))
      .finally(() => { loadingPaths.current = false })
  }
  const act = (action: RunOnAction) => {
    setError('')
    switch (action.do) {
      case 'machine':
        if (sandbox.wanted && projectId) chooseSandbox(projectId, null, paneId)
        if (!action.machineId) return
        moveTo(action.machineId)
        return retryPaths(action.machineId)
      case 'add': return setSetup(action.machineId)
      case 'setup': return openSandboxSetup(startInSandbox)
      case 'new':
      case 'join': {
        // It starts from the computer the person is at when that has the project (`useDraftTarget`).
        const local = choices.find((choice) => choice.isLocal)
        if (local?.selectable && !chosen?.isLocal) chooseMachine(target.key, local.machineId, paneId, chosen?.machineId)
        if (projectId) chooseSandbox(projectId, { service: action.service, ...(action.do === 'join' ? { boxId: action.boxId } : { fresh: true, ...(action.size ? { size: action.size } : {}), ...(action.system && action.system !== 'standard' ? { system: action.system } : {}) }) }, paneId)
      }
    }
  }

  const words = fit.labels && !compact
  const detail = words && fit.effort ? label.detail : undefined
  const problem = error || target.groupPathsError
  return (
    <>
      <PickerPanel
        open={open}
        onOpenChange={(next) => { if (next) loadMissingSizes(sandbox.home); setOpen(next) }}
        testId="machine-picker"
        panelTestId="machine-picker-menu"
        width={open && runOnPlaces(input).length > 1 ? PANEL_WIDTH : PANE_WIDTH + 2}
        openKeys
        trigger={(
          <PickerChip bare truncate maxWidth={280} open={open} chevron={words} label={`Run on ${label.name}${label.detail ? `, ${label.detail}` : ''}`} lead={<PlaceIcon glyph={label.glyph} size={14} />}>
            {words ? <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{detail ? `${label.name} · ${detail}` : label.glyph.kind === 'service' ? shortSandboxName(label.name, 30) : label.name}</Label> : null}
          </PickerChip>
        )}
      >
        {(close) => <RunOnPanel input={input} act={act} close={close} />}
      </PickerPanel>
      {problem && <Label color={t.red} size={12} truncate>{problem}</Label>}
      {setup && target.projectId && <MachineSetupSheet projectId={target.projectId} targetId={setup} close={() => setSetup(null)} onReady={(plan) => {
        const hub = machineHub()
        return finishMachineSetup({ projectId: target.projectId!, targetId: setup, paneId, plan }, {
          refresh: (id) => hub.refreshMachineLists(id), projects: () => hub.view().projects, localMachineId: hub.localMachineId,
          paths: loadGroupPaths, providers: loadMachineLists,
          select: (key, machineId, pane) => { if (projectId) chooseSandbox(projectId, null, pane); chooseMachine(key, machineId, pane) },
        })
      }} />}
    </>
  )
}

type Column = 'rail' | 'pane'
/** The place that shows (the current choice's until one is named), its highlighted row, and which column has the keys. */
interface At { place?: string | undefined; row?: string | undefined; column: Column; /** A click changed the place: the panel glides to its height. Keys change it at once. */ glides?: boolean }

function RunOnPanel({ input, act, close }: { input: RunOnInput; act: (action: RunOnAction) => void; close: () => void }) {
  const { renderer } = useGpuix()
  // Where the keys are. The ref is ahead of the render, so no press is lost while keys repeat faster than frames.
  const [at, setAt] = useState<At>({ column: 'pane' })
  const now = useRef(at)
  const go = (next: At) => { now.current = next; setAt(next) }
  const places = useMemo(() => runOnPlaces(input), [input])
  const railed = places.length > 1
  const resolve = ({ place: wanted, row, column }: At) => {
    const place = places.find((item) => item.id === wanted) ?? chosenPlace(places)
    const rows = place ? rowsOf(place) : []
    return { place, rows, active: rows.find((item) => item.id === row)?.id ?? place?.preferred ?? '', inRail: railed && column === 'rail' }
  }
  const { place, rows, active, inRail } = resolve(at)

  const box = useRef<PublicInstance | null>(null)
  const list = useRef<PublicInstance | null>(null)
  const railRows = useRef(new Map<string, number>())
  const visible = useRef({ first: 0, last: 0 })
  /** True when the list has to move for the row. */
  const reveal = (place: RunOnPlace | undefined, id: string): boolean => {
    if (!place || !list.current) return false
    const items = paneItems(place)
    const at = items.findIndex((item) => item.id === id) + 1
    if (!at) return false
    const to = revealItem({
      item: at, below: at === items.length ? LIST_PAD : PEEK, visible: visible.current, listHeight: panelHeight(place, places),
      isHeader: (item) => items[item - 1]?.kind === 'header',
      height: (item) => (item === 0 ? paneTop(place, railed) : items[item - 1] ? itemHeight(items[item - 1]!) : 0),
    })
    if (to) renderer?.scrollToItem?.(list.current.id, to.index, to.offset)
    return !!to && (to.index > 0 || !!to.offset)
  }
  const shown = place?.id
  // A place shows from its highlighted row, however far down that is. A list that has no layout yet can't scroll, so the
  // first bounds are the moment to do it: its box's, since the native list reports none of its own. The box can be ahead of
  // the list, which then drops the request, so it is asked again until the list has moved (as `dock/Explorer.tsx` does).
  useEffect(() => {
    visible.current = { first: 0, last: 0 }
    const id = box.current?.id
    if (id === undefined || !renderer) return
    let tries = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    const ask = () => {
      const top = tries++ > 0 && list.current ? listScrollTop(renderer, list.current.id) : null
      if (top && (top[0]! > 0 || top[1]! > 0)) return
      const { place, active } = resolve(now.current)
      if (reveal(place, active) && tries < REVEAL_TRIES) retry = setTimeout(ask, FRAME_MS)
    }
    const stop = observeElementBounds(renderer, { id }, (event) => { if (!tries && event.rect?.height) ask() })
    return () => { stop(); clearTimeout(retry) }
  }, [renderer, shown])

  const show = (id: string, column: Column, glides = false) => go({ place: id, column, glides })
  // The system a click on a size takes with it, for each place it was changed in.
  const [systems, setSystems] = useState<Record<string, SandboxSystem>>({})
  const systemOf = (place: RunOnPlace | undefined) => place?.systems && (systems[place.id] ?? place.systems.value)
  const withSystem = (action: RunOnAction, system: SandboxSystem | undefined): RunOnAction => (action.do === 'new' && system ? { ...action, system } : action)
  const pick = (row: RunOnRow | undefined) => {
    if (!row) return
    close()
    act(withSystem(row.action, systemOf(resolve(now.current).place)))
  }
  /** The panel stays: a size may follow. Where a new sandbox is the choice already, it changes at once. */
  const chooseSystem = (system: SandboxSystem) => {
    const { place, rows } = resolve(now.current)
    if (!place) return
    setSystems((was) => ({ ...was, [place.id]: system }))
    const current = rows.find((row) => row.checked && row.action.do === 'new')
    if (current) act(withSystem(current.action, system))
  }
  const enter = (target: RunOnPlace, clicked = false) => {
    const only = onlyRow(target)
    if (only) pick(only)
    else show(target.id, 'pane', clicked)
  }
  const move = (by: 1 | -1) => {
    const { place, rows, active, inRail } = resolve(now.current)
    if (inRail) {
      const next = places[(places.findIndex((item) => item.id === place?.id) + by + places.length) % places.length]!
      show(next.id, 'rail')
      const element = railRows.current.get(next.id)
      if (element !== undefined) renderer?.scrollIntoView?.(element)
      return
    }
    const next = stepRow(rows, active, by)
    go({ place: place?.id, row: next, column: 'pane' })
    reveal(place, next)
  }
  const onKeyDown = (e: { key?: string; modifiers?: Parameters<typeof isEmacsCtrl>[0]; preventDefault: () => void }) => {
    const { place, rows, active, inRail } = resolve(now.current)
    const column = (to: Column) => { if (railed) go({ place: place?.id, row: active, column: to }) }
    // Esc closes the picker only: a dock or dialog around the chip must not take the same press.
    if (e.key === 'escape') { e.preventDefault(); close() }
    else if (e.key === 'down' || (e.key === 'n' && isEmacsCtrl(e.modifiers))) move(1)
    else if (e.key === 'up' || (e.key === 'p' && isEmacsCtrl(e.modifiers))) move(-1)
    else if (e.key === 'tab') { e.preventDefault(); column(inRail ? 'pane' : 'rail') }
    else if (e.key === 'left' || e.key === 'right') {
      // In the pane the systems lie between the rail and the edge.
      const system = inRail ? undefined : systemOf(place)
      const next = system && stepSystem(place!.systems!.options, system, e.key === 'left' ? -1 : 1)
      if (next) chooseSystem(next)
      else column(e.key === 'left' ? 'rail' : 'pane')
    }
    else if (e.key === 'enter' || e.key === 'space') { if (inRail && place) enter(place); else pick(rows.find((row) => row.id === active)) }
  }

  // Rows keep their React output while their inputs hold: the handlers are stable and call the latest closures.
  const latest = useRef({ pick, go, shown })
  latest.current = { pick, go, shown }
  const onHover = useCallback((id: string) => latest.current.go({ ...now.current, place: latest.current.shown, row: id, column: 'pane' }), [])
  const onPick = useCallback((row: RunOnRow) => latest.current.pick(row), [])
  if (!place) return null
  const sizes = rows.flatMap((row) => row.size ?? [])
  const height = panelHeight(place, places)
  const columns = { cpus: digits(sizes.map((size) => size.cpus)), memory: digits(sizes.map((size) => size.memoryGb)) }
  return (
    <motion.div
      initial={false}
      animate={{ height }}
      transition={{ duration: at.glides && !REDUCED_MOTION ? DISCLOSURE : 0, ease: [...EASE.out] }}
      style={{ display: 'flex', flexDirection: 'column', height, overflow: 'hidden' }}
    >
      <div tabIndex={0} autoFocus onKeyDown={onKeyDown} style={{ display: 'flex', flexDirection: 'row', height, flexShrink: 0 }}>
      {railed && <Rail places={places} shown={place.id} focused={inRail} onEnter={(target) => enter(target, true)} rowRef={(id, element) => { if (element === undefined) railRows.current.delete(id); else railRows.current.set(id, element) }} />}
      <div key={place.id} testId="run-on-pane" ref={(el: PublicInstance | null) => { box.current = el }} style={{ display: 'flex', flexDirection: 'column', width: PANE_WIDTH, minWidth: 0, height }}>
        <virtual-list
          ref={(el: PublicInstance | null) => { list.current = el }}
          testId="run-on-list"
          estimatedItemHeight={ROW_HEIGHT}
          onVisibleRange={(event: { startIndex?: number; endIndex?: number }) => { visible.current = { first: event.startIndex ?? 0, last: event.endIndex ?? 0 } }}
          style={{ width: '100%', height, flexShrink: 0 }}
        >
          <div key="pad:top" style={{ height: paneTop(place, railed), flexShrink: 0 }} />
          {paneItems(place).map((item) => (
            <div key={item.id} style={{ display: 'flex', flexDirection: 'column', width: '100%', paddingLeft: LIST_PAD, paddingRight: LIST_PAD }}>
              {item.kind === 'header' ? item.id === 'header-new' && place.systems ? <SystemsHeader label={item.label}><SystemChoice systems={place.systems.options} value={systemOf(place)!} onChange={chooseSystem} /></SystemsHeader> : <SectionHeader label={item.label} /> : item.kind === 'line' ? <PickerSeparator /> : <PlaceRow row={item.row} active={item.id === active} cpuDigits={columns.cpus} memoryDigits={columns.memory} onHover={onHover} onPick={onPick} />}
            </div>
          ))}
          <div key="pad:bottom" style={{ height: LIST_PAD, flexShrink: 0 }} />
        </virtual-list>
      </div>
      </div>
    </motion.div>
  )
}

/** A section's label with the choice of a system at its end, on the line it has anyway. */
function SystemsHeader({ label, children }: { label: string; children: ReactNode }) {
  return <div style={{ display: 'flex', alignItems: 'center' }}>
    <div style={{ display: 'flex', flexGrow: 1, minWidth: 0 }}><SectionHeader label={label} /></div>
    <div style={{ display: 'flex', paddingTop: 6, marginRight: 2 }}>{children}</div>
  </div>
}

function Rail({ places, shown, focused, onEnter, rowRef }: {
  places: readonly RunOnPlace[]
  shown: string
  /** The arrow keys move in the rail. */
  focused: boolean
  onEnter: (place: RunOnPlace) => void
  rowRef: (id: string, element: number | undefined) => void
}) {
  const controls = useControls()
  const groups = railGroups(places)
  return (
    <div role="tablist" aria-orientation="vertical" testId="run-on-places" style={{ ...railStyle(controls.ink, true), height: '100%', overflowY: 'scroll' }}>
      {groups.map((group, i) => (
        <div key={group.id} style={{ display: 'flex', flexDirection: 'column', gap: RAIL_GAP, flexShrink: 0, ...(i === 0 ? { marginTop: RAIL_INSET } : {}) }}>
          {i > 0 && <div style={{ height: 1, marginTop: 4, marginBottom: 4, marginLeft: 6, marginRight: 6, flexShrink: 0, backgroundColor: controls.ink(0.07) }} />}
          {group.places.map((place) => <RailRow key={place.id} place={place} selected={place.id === shown} focused={focused && place.id === shown} onEnter={onEnter} rowRef={rowRef} />)}
        </div>
      ))}
    </div>
  )
}

function RailRow({ place, selected, focused, onEnter, rowRef }: { place: RunOnPlace; selected: boolean; focused: boolean; onEnter: (place: RunOnPlace) => void; rowRef: (id: string, element: number | undefined) => void }) {
  const controls = useControls()
  const { color, style } = useRailRow(selected)
  // A name the rail cuts off is in full beside it.
  const long = place.label.length > 15
  const row = (
    <div
      ref={(el: PublicInstance | null) => rowRef(place.id, el?.id)}
      testId={place.id}
      role="tab"
      aria-selected={selected}
      aria-label={place.label}
      onClick={() => onEnter(place)}
      style={{ ...style, ...(long ? { flexGrow: 1 } : {}), ...(focused ? { outlineWidth: 2, outlineColor: controls.focus, outlineOffset: 0 } : {}) }}
    >
      <RailRowContent color={color} lead={<PlaceIcon glyph={place.glyph} size={14} color={color} />}>{place.label}</RailRowContent>
    </div>
  )
  return long ? <Tip label={place.label} side="left" size={RAIL_ROW_HEIGHT}>{row}</Tip> : row
}

const PlaceRow = memo(function PlaceRow({ row, active, cpuDigits, memoryDigits, onHover, onPick }: { row: RunOnRow; active: boolean; cpuDigits: number; memoryDigits: number; onHover: (id: string) => void; onPick: (row: RunOnRow) => void }) {
  const t = useTheme()
  // On the title's line, so that what is under it has the whole width.
  const hint = row.hint ? <Label color={muted(t, 0.7)} size={13} lineHeight={18} style={{ flexShrink: 0 }}>{row.hint}</Label> : null
  return (
    <div
      testId={row.id}
      role="option"
      aria-selected={row.checked}
      aria-label={[row.title, row.detail, row.size?.price, row.hint].filter(Boolean).join(', ')}
      onMouseMove={() => { if (!active) onHover(row.id) }}
      onClick={() => onPick(row)}
      style={{ ...listRowStyle(t, { selected: row.checked, active }), ...(row.detail ? { minHeight: 38, paddingTop: 4, paddingBottom: 4 } : { height: ROW_HEIGHT }) }}
    >
      {row.glyph && (row.glyph.kind === 'machine' || row.glyph.kind === 'service' ? <MenuLead><PlaceIcon glyph={row.glyph} size={16} /></MenuLead> : <MenuIcon source={row.glyph.kind === 'sandboxes' ? N.sandboxes : N.laptop} />)}
      {row.size ? (
        <SizeLine size={row.size} cpuDigits={cpuDigits} memoryDigits={memoryDigits} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Label color={t.text} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{row.action.do === 'join' ? shortSandboxName(row.title, row.hint ? 20 : 32) : row.title}</Label>
            {hint}
          </div>
          {row.detail && <Label color={t.textTertiary} size={12} lineHeight={17} truncate>{row.detail}</Label>}
        </div>
      )}
    </div>
  )
})

/** A size in the columns of its list, and its price at the end. */
export function SizeLine({ size, cpuDigits, memoryDigits }: { size: SizeCells; cpuDigits: number; memoryDigits: number }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0 }}>
    <Amount value={size.cpus} digits={cpuDigits} unit={size.cpus === 1 ? 'CPU' : 'CPUs'} unitWidth={46} color={t.text} />
    <Amount value={size.memoryGb} digits={memoryDigits} unit="GB" unitWidth={24} color={t.text} />
    <div style={{ flexGrow: 1 }} />
    {size.price && <Tabular color={t.textSecondary} size={13} lineHeight={18}>{size.price}</Tabular>}
  </div>
}

/** A number on its column's right edge, then its unit. */
function Amount({ value, digits: count, unit, unitWidth, color }: { value: number; digits: number; unit: string; unitWidth: number; color: string }) {
  return <>
    <div style={{ display: 'flex', justifyContent: 'flex-end', width: digitsWidth(count, 14), flexShrink: 0, marginRight: 4 }}><Tabular color={color} lineHeight={18}>{String(value)}</Tabular></div>
    <div style={{ display: 'flex', width: unitWidth, flexShrink: 0 }}><Label color={color} lineHeight={18}>{unit}</Label></div>
  </>
}

function PlaceIcon({ glyph, size, color }: { glyph: PlaceGlyph; size: number; color?: string }) {
  const t = useTheme()
  if (glyph.kind === 'service') return <ServiceTile service={glyph.service} size={size} />
  if (glyph.kind === 'machine') return <MachineBadge glyph={glyphOfMachine(glyph.machineId)} size={size} />
  const source = glyph.kind === 'sandboxes' ? N.sandboxes : N.laptop
  return <Icon source={source} size={size} color={color ?? t.iconSecondary} style={{ flexShrink: 0, pointerEvents: 'none' }} />
}
