// The body of a project picker (the new chat's headline, the tray's Project chip): a search field over the projects, the one used
// last first, and what isn't a project fixed under them. One row is always filled, and Enter picks it. The current project is left
// out until something is typed: the trigger names it already, so the first row is the project before it.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import { isFreeChatProject, type Project } from '../../../../packages/kybern-client/src/types.ts'
import { G } from '../composer/glyphs.ts'
import { useClosePicker } from '../composer/Menu.tsx'
import { MENU, MenuIcon, MenuLead, MenuLine, menuRow } from '../kit/menuRow.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { usesOf } from '../nav/recentProjects.ts'
import { isEmacsCtrl } from '../platform/keys.ts'
import { ProjectIcon } from '../projects/ProjectIcon.tsx'
import { getState, machinesOfProject } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { matchRank, meansFreeChat, orderByUse, projectHints, searchProjects } from './projectSearch.ts'

const FIELD = 36
/** Half a row shows at the end of a list that scrolls. */
const PEEK = MENU.row / 2
const MOST_ROWS = 10
const FREE = '__free'
const ADD = '__add'

const machineName = (projectId: string) => {
  const hub = machineHub()
  if (hub.machineCount <= 1) return undefined
  const machine = machinesOfProject(projectId)[0] ?? hub.localMachineId
  return machine ? hub.set.displayName(machine) : undefined
}

export function ProjectList({ projects, current, onPick, onFree, onAdd, room, testId }: {
  projects: readonly Project[]
  current: string | null
  onPick: (id: string) => void
  onFree?: () => void
  onAdd?: () => void
  /** The height there is for the whole menu. */
  room?: number
  /** Rows are `<testId>-<project id>`, `-free` and `-add`; the field is `-search`. */
  testId: string
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const close = useClosePicker()
  // The order holds while the list is open, whatever happens in the threads behind it.
  const [order] = useState(() => new Map(orderByUse(projects, usesOf(projects), getState().threads).map((project, index) => [project.id, index])))
  const listed = useMemo(() => projects
    .filter((project) => !isFreeChatProject(project.id))
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.name.localeCompare(b.name)), [projects, order])
  const hints = useMemo(() => projectHints(listed, machineName), [listed])
  const [query, setQuery] = useState('')
  const [moved, setMoved] = useState<string | null>(null)
  // Keys can arrive faster than renders: Enter and the arrows read the latest of both.
  const latest = useRef({ query, moved })
  const rowRefs = useRef(new Map<string, PublicInstance>())

  const view = (typed: string, chosen: string | null) => {
    const search = typed.trim()
    const shown = search ? searchProjects(listed, search) : listed.filter((project) => project.id !== current)
    const free = !!onFree && !!search && meansFreeChat(search)
    const keys = [...shown.map((project) => project.id), ...(onFree ? [FREE] : []), ...(onAdd ? [ADD] : [])]
    // With no match nothing is filled, so Enter doesn't start something else.
    const named = shown[0] && (!free || matchRank(shown[0], search) !== 3)
    const first = named ? shown[0]!.id : free ? FREE : search ? null : keys[0] ?? null
    return { shown, keys, empty: !!search && !shown.length && !free, active: chosen && keys.includes(chosen) ? chosen : first }
  }
  const { shown, empty, active } = view(query, moved)

  const setActive = (key: string | null) => { latest.current.moved = key; setMoved(key) }
  const move = (step: 1 | -1) => {
    const now = view(latest.current.query, latest.current.moved)
    if (!now.keys.length) return
    const at = now.active ? now.keys.indexOf(now.active) : -1
    const next = now.keys[at < 0 ? (step > 0 ? 0 : now.keys.length - 1) : (at + step + now.keys.length) % now.keys.length]!
    setActive(next)
    const row = rowRefs.current.get(next)
    if (row) renderer?.scrollIntoView?.(row.id)
  }
  const run = (key: string | null) => {
    if (!key) return
    close()
    if (key === FREE) onFree?.()
    else if (key === ADD) onAdd?.()
    else onPick(key)
  }

  const row = (key: string, id: string, icon: ReactNode, name: string, hint?: string) => (
    <div
      key={key}
      ref={(el) => { if (el) rowRefs.current.set(key, el); else rowRefs.current.delete(key) }}
      testId={`${testId}-${id}`}
      role="option"
      aria-selected={key === active}
      onMouseMove={() => { if (active !== key) setActive(key) }}
      onClick={() => run(key)}
      style={menuRow(t, { active: key === active })}
    >
      {icon}
      <Label color={t.text} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{name}</Label>
      {hint && <Label color={t.textTertiary} size={12} truncate style={{ flexShrink: 0, maxWidth: 130 }}>{hint}</Label>}
    </div>
  )

  const footer = (onFree ? 1 : 0) + (onAdd ? 1 : 0)
  const rest = FIELD + footer * MENU.row + (footer ? 9 : 0) + 2 * MENU.pad + 2
  const rows = Math.max(3, Math.min(MOST_ROWS, Math.floor(((room ?? Infinity) - rest - PEEK) / MENU.row)))
  return (
    <>
      <SearchField
        bare
        autoFocus
        testId={`${testId}-search`}
        label="Search projects"
        placeholder="Search projects"
        value={query}
        // The glyph and the text stand on the rows' own edges.
        shell={{ height: FIELD, flexShrink: 0, paddingLeft: MENU.px + 1, paddingRight: MENU.px, gap: MENU.gap + 1 }}
        style={{ fontSize: 14 }}
        onChange={(value) => { latest.current = { query: value, moved: null }; setQuery(value); setMoved(null) }}
        onSubmit={() => run(view(latest.current.query, latest.current.moved).active)}
        onKeyDown={(e) => {
          if (e.key === 'down' || (e.key === 'n' && isEmacsCtrl(e.modifiers))) move(1)
          else if (e.key === 'up' || (e.key === 'p' && isEmacsCtrl(e.modifiers))) move(-1)
        }}
      />
      {empty ? (
        <div testId={`${testId}-empty`} style={menuRow(t)}><MenuLead>{null}</MenuLead><Label color={t.textSecondary} truncate>No matching projects</Label></div>
      ) : shown.length > 0 && (
        <div testId={`${testId}-list`} style={{ display: 'flex', flexDirection: 'column', maxHeight: rows * MENU.row + PEEK, overflowY: 'scroll' }}>
          {shown.map((project) => row(project.id, project.id, <ProjectIcon menu projectId={project.id} group={isGroupProject(project)} />, project.name, hints.get(project.id)))}
        </div>
      )}
      {footer > 0 && (shown.length > 0 || empty) && <MenuLine />}
      {onFree && row(FREE, 'free', <MenuIcon source={G.message} />, 'Free chat')}
      {onAdd && row(ADD, 'add', <MenuIcon source={N.plus} />, 'Add project')}
    </>
  )
}
