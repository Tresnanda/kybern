// What the daemon says in a thread about its sandbox: work that couldn't be saved, a sandbox that vanished or was found again.
// It is about the thread and not about a turn's work, so it stands below the turn. While the card at the end of the thread says
// the same and offers the way on (`sandboxes/Failed.tsx`), only the card shows.
import { onSandboxComputer, sandboxCardSays } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import type { Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { sandboxComputer } from '../sandboxes/recover.ts'
import { useApp } from '../state.ts'
import { useTreeSlot } from '../tree/Tree.tsx'
import { useTheme } from '../ui.tsx'
import { muted, Para, ROW_LINE, RowIcon } from './kit.tsx'
import { T } from './glyphs.ts'

export function SandboxNoticeRow({ threadId, block }: { threadId: ThreadId; block: Extract<Block, { kind: 'notice' }> }) {
  const t = useTheme()
  const tree = useTreeSlot()
  const thread = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread : s.threads.find((item) => item.id === threadId)))
  if (sandboxCardSays(block, thread?.sandbox)) return null
  return (
    <div testId="sandbox-notice" paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', alignItems: 'flex-start', gap: 8, paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      <RowIcon box={20} size={16} source={T.alert} color={muted(t)} />
      <Para color={muted(t)} lineHeight={ROW_LINE} selectable style={{ flexGrow: 1 }}>{thread ? onSandboxComputer(block.text, sandboxComputer(thread)) : block.text}</Para>
      {tree.lines}
    </div>
  )
}
