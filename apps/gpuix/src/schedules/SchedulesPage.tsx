// The Schedules page (#297): the open schedule's editor and runs, a new schedule, or an empty state. The list is in the
// thread panel's place (`SchedulesSidebar.tsx`) and the actions are in the title bar (`SchedulesBar`).
import { useWindowSize } from '@gpuix/react'
import { useState } from 'react'
import { useSidebarWidth } from '../shell/layout.ts'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Menu, MenuItem, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { LoadFailure } from '../tasks/LoadFailure.tsx'
import { ICONS } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { ScheduleEditor } from './ScheduleEditor.tsx'
import {
  deleteSchedule,
  duplicateSchedule,
  newSchedule,
  openSchedule,
  refreshSchedules,
  runScheduleNow,
  setScheduleEnabled,
  setSchedules,
  useSchedules,
  useSchedulesFeed,
} from './store.ts'

export function SchedulesPage({ width }: { width?: number }) {
  useSchedulesFeed()
  const openId = useSchedules((s) => s.openId)
  const creating = useSchedules((s) => s.creating)
  const schedule = useSchedules((s) => (s.openId ? s.schedules[s.openId] ?? null : null))
  const loaded = useSchedules((s) => s.loaded)
  const error = useSchedules((s) => s.error)
  const hasAny = useSchedules((s) => Object.keys(s.schedules).length > 0)
  const size = useWindowSize({ intervalMs: 300 })
  const sidebar = useSidebarWidth()
  const available = width ?? size.width - 52 - sidebar - 8
  const gutter = Math.max(24, (available - 620) / 2)
  if (error && !loaded) return <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}><LoadFailure error={error.error} retry={refreshSchedules} /></div>
  if (!creating && !schedule) {
    return (
      <Empty testId="schedules-empty" style={{ flexGrow: 1 }}>
        <EmptyHeader play={false}>
          <EmptyMedia variant="icon" icon={N.schedules} />
          <EmptyTitle>{openId ? 'This schedule was deleted' : hasAny ? 'Choose a schedule' : 'No schedules yet'}</EmptyTitle>
          <EmptyDescription>A schedule runs an agent with your prompt at the times you pick, like every weekday at 9:00.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button testId="schedules-create" variant="primary" icon="plus" onClick={() => newSchedule()}>New schedule</Button>
        </EmptyContent>
      </Empty>
    )
  }
  return (
    <>
      <virtual-list testId="schedule-page" style={{ flexGrow: 1, minWidth: 0, minHeight: 0 }}>
        <div key={schedule ? schedule.id : `new-${creating?.nonce}`} style={{ paddingLeft: gutter, paddingRight: gutter, paddingTop: 48, paddingBottom: 96 }}>
          <ScheduleEditor key={schedule ? schedule.id : `new-${creating?.nonce}`} schedule={schedule} />
        </div>
      </virtual-list>
      <DeleteSchedule />
    </>
  )
}

/** The title-bar row: the open schedule's name and what can be done with it. */
export function SchedulesBar() {
  const t = useTheme()
  const schedule = useSchedules((s) => (s.openId && !s.creating ? s.schedules[s.openId] ?? null : null))
  const creating = useSchedules((s) => s.creating)
  const [running, setRunning] = useState(false)
  return (
    <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', gap: 8, paddingRight: 8 }}>
      <Label color={t.text} size={13} lineHeight={19.5} weight={500} truncate>{creating ? 'New schedule' : schedule?.name ?? 'Schedules'}</Label>
      <div style={{ flexGrow: 1 }} />
      {creating && <Button testId="schedule-cancel" variant="ghost" onClick={() => setSchedules({ creating: null })}>Cancel</Button>}
      {schedule && (
        <>
          <Button testId="schedule-toggle" variant="ghost" onClick={() => void setScheduleEnabled(schedule, !schedule.enabled)}>{schedule.enabled ? 'Pause' : 'Resume'}</Button>
          <Button testId="schedule-run-now" busy={running} onClick={() => { setRunning(true); void runScheduleNow(schedule).finally(() => setRunning(false)) }}>Run now</Button>
          <Menu
            testId="schedule-more"
            align="end"
            trigger={() => (
              <Tip label="More" side="bottom"><div style={{ display: 'flex' }}><IconButton testId="schedule-more-button" icon={ICONS.ellipsis} label="More" glyph={16} onClick={() => {}} /></div></Tip>
            )}
          >
            <MenuItem id="duplicate" testId="schedule-duplicate" icon={ICONS.copy} label="Duplicate" onSelect={() => void duplicateSchedule(schedule)} />
            <MenuSeparator />
            <MenuItem id="delete" testId="schedule-delete" icon={N.trash} label="Delete…" destructive onSelect={() => setSchedules({ deleting: schedule.id })} />
          </Menu>
        </>
      )}
    </div>
  )
}

function DeleteSchedule() {
  const id = useSchedules((s) => s.deleting)
  const schedules = useSchedules((s) => s.schedules)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<string | null>(null)
  if (id && id !== shown) setShown(id)
  const schedule = schedules[id ?? shown ?? '']
  if (!schedule) return null
  return (
    <AlertDialog open={!!id} onOpenChange={(open) => { if (!open) setSchedules({ deleting: null }) }} width={448} testId="delete-schedule">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Delete “${schedule.name}”?`}</AlertDialogTitle>
        <AlertDialogDescription>It stops running and its run history is removed. The threads it started stay.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="delete-schedule-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="delete-schedule-confirm" onClick={() => { void deleteSchedule(schedule.id); openSchedule(null) }}>Delete schedule</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  )
}
