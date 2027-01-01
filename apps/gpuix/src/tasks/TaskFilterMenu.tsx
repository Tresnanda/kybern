// The Tasks view's name in the title bar, and the menu of the others: by status, tasks without a project, then the projects.
import { useMemo, useState } from 'react'
import { countTasks, filterLabel, type TaskFilter } from '@/state/tasksModel'
import { FREE_CHAT_PROJECT_ID } from '../../../../packages/kybern-client/src/types.ts'
import { inSpace } from '../../../../packages/kybern-client/src/spaces.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { useNav } from '../nav/store.ts'
import { ProjectDot } from '../notes/kit.tsx'
import { useCurrentSpaceId, useSpaceProjects } from '../spaces/current.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { StatusGlyph } from './Glyphs.tsx'
import { chooseFilter, useTasks } from './store.ts'

const slot = (node: React.ReactNode) => <div style={{ display: 'flex', width: 16, justifyContent: 'center' }}>{node}</div>

export function TaskFilterMenu() {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const tasks = useTasks((s) => s.tasks)
  const filter = useTasks((s) => s.prefs.filter)
  const query = useTasks((s) => s.query)
  const projects = useSpaceProjects()
  const everyProject = useApp((s) => s.projects)
  const spaceId = useCurrentSpaceId()
  const order = useNav((s) => s.projectOrder)
  const counts = useMemo(() => countTasks(Object.values(tasks).filter((task) => inSpace(task.project_id, everyProject, spaceId)), Date.now()), [tasks, everyProject, spaceId])
  const sorted = useMemo(() => {
    const at = (id: string) => { const i = order.indexOf(id); return i < 0 ? Infinity : i }
    return projects.filter((p) => p.id !== FREE_CHAT_PROJECT_ID).sort((a, b) => at(a.id) - at(b.id) || a.name.localeCompare(b.name))
  }, [projects, order])
  const name = (value: TaskFilter) => filterLabel(value, (id) => everyProject.find((p) => p.id === id)?.name)
  const item = (value: TaskFilter, count: number, glyph: React.ReactNode) => (
    <MenuItem key={value} id={value} testId={`task-filter-${value}`} iconNode={slot(glyph)} label={name(value)} detail={count ? String(count) : undefined} checked={filter === value} onSelect={() => chooseFilter(value)} />
  )
  return (
    <Menu open={open} onOpenChange={setOpen} minWidth={232} testId="task-filter-menu" rootStyle={{ marginLeft: -10 }} trigger={() => (
      <Button variant="ghost" chevron label="Choose which tasks to show">
        <Label color={t.text} size={14} lineHeight={20} weight={600} truncate style={{ pointerEvents: 'none' }}>{query.trim() ? 'Search' : name(filter)}</Label>
      </Button>
    )}>
      {item('all', counts.all, <Icon source={N.tasks} size={16} color={t.textSecondary} />)}
      {(['inbox', 'running', 'needs_review', 'done'] as const).map((status) => item(status, counts[status], <StatusGlyph status={status} mono />))}
      <MenuSeparator />
      {item('global', counts.global, <ProjectDot projectId={null} />)}
      {sorted.map((project) => item(`project:${project.id}`, counts.projects[project.id] ?? 0, <ProjectDot projectId={project.id} />))}
    </Menu>
  )
}
