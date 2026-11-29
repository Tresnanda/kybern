// The Schedules list in the thread panel's place (as `tasks/TasksSidebar.tsx`): each schedule with how often it runs, its
// project (and where, when that isn't this computer), that it is paused, or that its last run didn't start.
import { useMemo } from 'react'
import { useApp } from '../state.ts'
import { N } from '../nav/glyphs.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Tip } from '../nav/overlay.tsx'
import { ProjectDot } from '../notes/kit.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { listLine } from './format.ts'
import { useSidebarWidth } from '../shell/layout.ts'
import { useMachines } from '../machines/index.ts'
import { newSchedule, openSchedule, sortedSchedules, useSchedules } from './store.ts'

/** The scratch project chats without one belong to: a schedule there names no project. */
const NO_PROJECT = '00000000-0000-0000-0000-000000000000'

export function SchedulesSidebar() {
  const t = useTheme()
  const map = useSchedules((s) => s.schedules)
  const openId = useSchedules((s) => s.openId)
  const creating = useSchedules((s) => s.creating)
  const projects = useApp((s) => s.projects)
  const schedules = useMemo(() => sortedSchedules(map), [map])
  const machines = useMachines()
  // The second line is cut at a word: the row's text column (panel less 16 + 16 padding, the dot and its gap) over the width
  // of an average 12 px character. The label's own ellipsis stays as the fallback.
  const lineChars = Math.floor((useSidebarWidth() - 57) / 6.4)
  return (
    <div testId="schedules-sidebar" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 48, paddingLeft: 16, paddingRight: 10, gap: 8 }}>
        <Label color={t.text} size={15} weight={600} style={{ flexGrow: 1 }}>
          Schedules
        </Label>
        <Tip label="New schedule" side="bottom">
          <div style={{ display: 'flex', flexShrink: 0 }}><IconButton testId="schedule-new" icon={N.newThread} label="New schedule" glyph={16} onClick={() => newSchedule()} /></div>
        </Tip>
      </div>
      <virtual-list style={{ flexGrow: 1, minHeight: 0, width: '100%' }}>
        {creating && (
          <div key="new" style={{ paddingLeft: 8, paddingRight: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9, height: 44, paddingLeft: 8, paddingRight: 8, borderRadius: 7, backgroundColor: ink(t, 0.075) }}>
              <div style={{ width: 16 }} />
              <Label color={t.textSecondary} size={13} truncate>New schedule</Label>
            </div>
          </div>
        )}
        {schedules.map((schedule) => {
          const project = schedule.project_id === NO_PROJECT ? undefined : projects.find((p) => p.id === schedule.project_id)
          const selected = schedule.id === openId && !creating
          return (
            <div key={schedule.id} style={{ paddingLeft: 8, paddingRight: 8 }}>
              <div
                testId={`schedule-row-${schedule.id}`}
                onClick={() => openSchedule(schedule.id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  height: 44,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 7,
                  cursor: 'pointer',
                  backgroundColor: selected ? ink(t, 0.075) : 'transparent',
                  hover: { backgroundColor: ink(t, selected ? 0.075 : 0.04) },
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'center', width: 16, pointerEvents: 'none' }}><ProjectDot projectId={project?.id ?? null} /></div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0, pointerEvents: 'none' }}>
                  <Label color={schedule.enabled ? t.text : t.textSecondary} size={13} lineHeight={18} truncate>{schedule.name}</Label>
                  {(() => {
                    const machine = schedule.machine.kind === 'fixed' ? machines.find((row) => row.machineId === (schedule.machine as { machine_id: string }).machine_id)?.name : undefined
                    const line = listLine(schedule, { machine, project: project?.name }, lineChars)
                    return <Label color={line.tone === 'danger' ? t.red : t.textTertiary} size={12} lineHeight={16} truncate>{line.text}</Label>
                  })()}
                </div>
              </div>
            </div>
          )
        })}
      </virtual-list>
    </div>
  )
}
