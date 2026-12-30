// Open on a page row (`browser_open_requested`): the page opens in this computer's browser, and only then. On another machine's
// thread whose page comes back to a loopback port there, this computer's daemon first catches that return (`browser.handoff`),
// as the sign-in card does; where it can't, the row asks for the address the page ended on. A page of a sandbox is caught this way
// on its own machine too: the port is in the sandbox.
import { hostname } from 'node:os'
import { BROWSER_HANDOFF_FEATURE, type BrowserOpenRequest, type ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { openExternal } from '../settings/external.ts'

/** Why the page can't come back to the agent's machine by itself, or null when it can. */
export type PageFallback = 'unreachable' | 'busy' | null

export interface PageOpenDeps {
  /** This computer's daemon. */
  own: KybernClient | null
  /** The daemon of the machine that runs the thread. */
  theirs: KybernClient | null
  /** That machine, when it isn't this one. */
  machineId: string | undefined
  /** This computer's name, kept on the row as where it was opened. */
  here: string
  open?: (url: string) => Promise<unknown>
}

const knows = (client: KybernClient | null) => !!client?.info?.features?.includes(BROWSER_HANDOFF_FEATURE)

/** Open the page here and mark the row opened. Resolves to why the person must paste the address instead, if they must. */
export async function openPage(threadId: ThreadId, request: Pick<BrowserOpenRequest, 'id' | 'url' | 'callback' | 'in_sandbox'>, deps: PageOpenDeps): Promise<PageFallback> {
  const open = deps.open ?? openExternal
  if (!deps.theirs) throw new Error('The machine that runs this chat is offline')
  let fallback: PageFallback = null
  let url = request.url
  if ((deps.machineId || request.in_sandbox) && request.callback) {
    fallback = 'unreachable'
    if (knows(deps.own) && knows(deps.theirs)) {
      try {
        url = (await deps.own!.call('browser.handoff', { machine_id: deps.machineId ?? '', thread_id: threadId, request_id: request.id })).url
        fallback = null
      } catch (e) {
        if (/in use/i.test(errorMessage(e))) fallback = 'busy'
      }
    }
  }
  await open(url)
  await deps.theirs.call('threads.browser.resolve', { thread_id: threadId, request_id: request.id, outcome: 'opened', opened_on: deps.here })
  return fallback
}

/** Dismiss the row on the thread's machine. */
export async function dismissPage(threadId: ThreadId, requestId: string, deps: Pick<PageOpenDeps, 'own' | 'theirs'>): Promise<void> {
  if (!deps.theirs) throw new Error('The machine that runs this chat is offline')
  await deps.theirs.call('threads.browser.resolve', { thread_id: threadId, request_id: requestId, outcome: 'dismissed' })
}

/** The name a row records for this computer. */
export function thisComputerName(localName: string | undefined): string {
  return localName || hostname().replace(/\.local$/, '')
}
