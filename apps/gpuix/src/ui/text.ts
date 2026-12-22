// A reply as text to take out of the app (copy, Save to note): prose as written, each ```ui block as what it shows.
import type { UiBlockState, UiHost } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { hasUiFence, splitUiFences } from '../../../../packages/kybern-client/src/ui/fence.ts'
import { uiBlockKey } from '../../../../packages/kybern-client/src/ui/replies.ts'
import { readableReply, uiPlainText } from '../../../../packages/kybern-client/src/ui/text.ts'
import { createUiSession, warmUiSession } from './session.ts'

/** A block that has not run (its row never mounted) gets this long before its static text stands in. */
const RUN_MS = 1000
const HOST: UiHost = { environment: () => ({ dark: false, reducedMotion: true, width: 640 }), act() {} }

const textOf = (state: UiBlockState) => (state.status === 'ready' ? uiPlainText(state.nodes) : null)

function runOnce(source: string): Promise<string | null> {
  const session = createUiSession(HOST)
  return new Promise<string | null>(resolve => {
    const timer = setTimeout(() => resolve(null), RUN_MS)
    session.subscribe(state => { if (state.status !== 'streaming') { clearTimeout(timer); resolve(textOf(state)) } })
    session.update(source, true)
  }).finally(() => session.dispose())
}

/** `messageKey` (`uiMessageKey`) finds the blocks on screen, so a slider the reader moved copies as they left it. */
export async function readableAnswer(markdown: string, messageKey: string): Promise<string> {
  if (!hasUiFence(markdown)) return markdown
  const texts = new Map<number, string | null>()
  await Promise.all(splitUiFences(markdown).map(async part => {
    if (part.kind !== 'ui') return
    const warm = warmUiSession(uiBlockKey(messageKey, part.index))?.state()
    texts.set(part.index, (warm && textOf(warm)) ?? await runOnce(part.source).catch(() => null))
  }))
  return readableReply(markdown, (_source, index) => texts.get(index))
}
