// The "Open" beside a fork notice in the source thread ("Forked to satyamas"): it opens the new thread on the machine that holds it.
import { openThread } from '../nav/history.ts'
import { RowAction } from './RowAction.tsx'

export function ForkOpen({ machineId, threadId, machineName }: { machineId: string; threadId: string; machineName: string }) {
  return <RowAction testId="fork-open" label="Open" aria={`Open the thread on ${machineName}`} onClick={() => openThread(threadId, machineId)} />
}
