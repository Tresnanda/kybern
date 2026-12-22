// What the open conversation says about a block (`packages/kybern-client/src/ui/replies.ts`): its answers, from the
// transcript, a send on its way and the queue, so an answer shows the moment it is given and goes again when it could not
// be sent or was removed from the queue.
import type { Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { UserMessage } from '../../../../packages/kybern-client/src/types.ts'
import { createUiReplies, uiBlockKey, type UiBlockReplies } from '../../../../packages/kybern-client/src/ui/replies.ts'
import type { ReplySource } from '../../../../packages/kybern-client/src/userInput.ts'
import { usePendingSends } from '../composer/pending.ts'
import { useComposer } from '../composer/store.ts'
import { useApp } from '../state.ts'

const NO_BLOCKS: readonly Block[] = []
const KEPT = 24
type Waiting = readonly { message: UserMessage; state?: string }[]
type Reader = { read: ReturnType<typeof createUiReplies>; inputs: readonly unknown[]; last: ReadonlyMap<string, UiBlockReplies> }
const readers = new Map<string, Reader>()

/** Every block of a transcript shares one reading per change of the conversation. */
function repliesOf(threadId: string, blocks: readonly Block[], sending: Waiting, queued: Waiting) {
  let reader = readers.get(threadId)
  if (!reader) {
    if (readers.size >= KEPT) readers.delete(readers.keys().next().value!)
    readers.set(threadId, reader = { read: createUiReplies(), inputs: [], last: new Map() })
  }
  const inputs = [blocks, sending, queued]
  if (inputs.some((input, i) => input !== reader.inputs[i])) {
    reader.inputs = inputs
    // A send that failed shows as "Not sent" with Retry: the block is not answered yet.
    reader.last = reader.read(blocks, [...sending.filter(send => send.state !== 'failed'), ...queued].map(send => send.message))
  }
  return reader.last
}

const NONE: Waiting = []

export function useBlockReplies(threadId: string | null, source: ReplySource): UiBlockReplies | null {
  const sending = usePendingSends(threadId)
  const queued = useComposer(s => (threadId ? s.queued[threadId] : undefined)) ?? NONE
  return useApp(s => {
    if (!threadId) return null
    const blocks = s.open.thread?.id === threadId ? s.open.blocks : NO_BLOCKS
    return repliesOf(threadId, blocks, sending, queued).get(uiBlockKey(source.message_id, source.fence)) ?? null
  })
}
