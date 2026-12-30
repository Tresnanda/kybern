import { describe, expect, test } from 'bun:test'
import type { Thread, ThreadEvent } from '../../../../packages/kybern-client/src/types.ts'
import { createAgentNotices, type Notice } from './agentNotices.ts'

const START = Date.parse('2026-12-30T10:00:00Z')
const thread = (id: string, title: string, machineId?: string) => ({ id, title, provider: { kind: 'claude-code' }, ...(machineId ? { machineId } : {}) }) as unknown as Thread & { machineId?: string }
let seq = 0
const event = (thread_id: string, body: object, at = START + 1000) => ({ thread_id, seq: ++seq, at: new Date(at).toISOString(), ...body }) as unknown as ThreadEvent
const asks = (thread_id: string, id: string) => event(thread_id, { kind: 'user_input_requested', approval: { id, thread_id, tool_name: 'AskUserQuestion', summary: 'Which wallets first?', input: {}, created_at: '' } })
const answers = (thread_id: string, approval_id: string) => event(thread_id, { kind: 'approval_resolved', approval_id })

/** The app around the rules: what is on screen, what was posted. `home` is this window's daemon; `pc` another machine. */
function app({ focused = true, viewing = '' } = {}) {
  const threads = [thread('main', 'Fix login'), thread('far', 'Rebuild the checkout', 'pc')]
  const agent = thread('agent', 'Parser audit', 'pc')
  const toasts = new Map<string, Notice>()
  const posts = new Map<string, Notice>()
  let release: (() => void) | null = null
  const state = { focused, viewing, waits: new Map<string, boolean>(), slow: false }
  const notices = createAgentNotices({
    startedAt: START,
    enabled: () => true,
    thread: (id, machineId) => threads.find((t) => t.id === id && t.machineId === machineId),
    mainThread: (id) => id === 'agent' ? { root: threads[1]!, agent } : id === 'deep' ? Promise.resolve({ root: threads[0]!, agent: thread('deep', 'Lint pass') }) : null,
    onScreen: (id) => state.viewing === id,
    selected: (id) => state.viewing === id && state.focused,
    windowVisible: () => true,
    windowFocused: () => state.focused,
    toast: (notice) => { toasts.set(notice.id, notice) },
    dismissToast: (id) => { toasts.delete(id) },
    async post(notice, group, still) {
      if (state.slow) await new Promise<void>((resolve) => { release = resolve })
      if (!still()) return false
      posts.set(group, notice)
      return true
    },
    dismissPost: (group) => { posts.delete(group) },
    requestWaits: (id) => state.waits.get(id),
  })
  return { notices, toasts, posts, state, finishPost: () => release!() }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))
const shown = (map: Map<string, Notice>) => [...map.values()].map(({ title, body, target }) => ({ title, body, target }))

describe('notices about threads', () => {
  test('a thread on another machine that waits says so, and opens there', () => {
    const { notices, toasts } = app()
    notices.event(asks('far', 'q1'), 'pc')
    expect(shown(toasts)).toEqual([{ title: 'Rebuild the checkout', body: 'Claude is waiting for your answer: Which wallets first?', target: { threadId: 'far', machineId: 'pc' } }])
    notices.event(answers('far', 'q1'), 'pc')
    expect(toasts.size).toBe(0)
  })

  test('an agent’s request opens the thread it works for, with that agent’s card, in the notification too', async () => {
    const { notices, toasts, posts } = app({ focused: false })
    notices.event(asks('agent', 'q2'), 'pc')
    await settle()
    const expected = { title: 'Rebuild the checkout', body: 'Parser audit is waiting for your answer: Which wallets first?', target: { threadId: 'far', machineId: 'pc', agentId: 'agent' } }
    expect(shown(toasts)).toEqual([expected])
    expect(shown(posts)).toEqual([expected])
    notices.event(answers('agent', 'q2'), 'pc')
    expect(posts.size).toBe(0)
  })

  test('an agent of an agent is looked up first', async () => {
    const { notices, toasts } = app()
    notices.event(asks('deep', 'q3'))
    expect(toasts.size).toBe(0)
    await settle()
    expect(shown(toasts)[0]!.target).toEqual({ threadId: 'main', agentId: 'deep' })
  })

  test('nothing for the thread in front, a finished agent, or what happened before the window opened', () => {
    const { notices, toasts, state } = app({ viewing: 'far' })
    notices.event(asks('agent', 'q4'), 'pc')
    state.viewing = ''
    notices.event(event('agent', { kind: 'turn_completed', stop_reason: 'completed', turn_id: 't' }), 'pc')
    notices.event(event('far', { kind: 'turn_completed', stop_reason: 'completed', turn_id: 't' }, START - 1), 'pc')
    expect(toasts.size).toBe(0)
  })

  test('opening the main thread clears its agent’s toast', () => {
    const { notices, toasts, state } = app()
    notices.event(asks('agent', 'q5'), 'pc')
    state.viewing = 'far'
    notices.clearViewed()
    expect(toasts.size).toBe(0)
  })

  test('a request answered while its notification was on the way, or its machine out of reach, leaves nothing behind', async () => {
    const { notices, toasts, posts, state, finishPost } = app({ focused: false })
    state.slow = true
    notices.event(asks('far', 'q6'), 'pc')
    notices.event(answers('far', 'q6'), 'pc')
    finishPost()
    await settle()
    expect(posts.size).toBe(0)
    state.slow = false
    notices.event(asks('far', 'q7'), 'pc')
    await settle()
    notices.clearAnswered()
    expect(toasts.size).toBe(1)
    state.waits.set('q7', false)
    notices.clearAnswered()
    expect([toasts.size, posts.size]).toEqual([0, 0])
  })
})
