// The strip that takes the composer's place on an inbound thread: the record this machine keeps of the Kybern tool
// calls an agent on another machine made here (`orchestrator/inbound.rs`). It has no agent to message, so the bar
// offers the thread that made the calls instead.
import { friendlyMachineName } from '../../../../packages/kybern-client/src/forkMachine.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { openThread } from '../nav/history.ts'
import { N } from '../nav/glyphs.ts'
import { machineNameOf } from '../problems/describe.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'

export function InboundBar({ thread }: { thread: Thread }) {
  const t = useTheme()
  const info = thread.inbound!
  const machine = machineNameOf(info.machine_id) ?? (friendlyMachineName(thread.origin?.machine_name) || 'another machine')
  return (
    <div testId="inbound-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <Icon source={N.laptop} size={14} color={muted(t)} />
      <Label color={t.text} size={13} truncate>{`This thread records tool calls from ${machine}`}</Label>
      <div style={{ flexGrow: 1 }} />
      <Button size="sm" testId="inbound-open-caller" onClick={() => openThread(info.thread_id, info.machine_id)}>Open the calling thread</Button>
    </div>
  )
}
