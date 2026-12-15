import assert from 'node:assert/strict'
import { KybernClient, type ConnectionStatus } from '../../../../packages/kybern-client/src/client.ts'
import type { ThreadsGetResult, ThreadsListResult, ProjectsListResult } from '../../../../packages/kybern-client/src/types.ts'
const calls: string[] = []
const scenario = process.argv[2] ?? 'empty'
const cursors: (number | undefined)[] = []
const params: unknown[] = []
let notifyPage!: () => void
const pageRequested = new Promise<void>(resolve => { notifyPage = resolve })
let status!: (status: ConnectionStatus) => void
let resolveList!: (value: ThreadsListResult) => void
let resolveThread!: (value: ThreadsGetResult) => void
let resolveProjects!: (value: ProjectsListResult) => void
KybernClient.prototype.connect = () => {}
KybernClient.prototype.onStatus = callback => { status = callback; return () => {} }
KybernClient.prototype.call = ((method: string, input: unknown) => {
  if (method === 'threads.get') notifyPage()
  calls.push(method)
  params.push(input)
  return new Promise(resolve => { if (method === 'threads.get') resolveThread = resolve; if (method === 'threads.list') resolveList = resolve; if(method === 'projects.list')resolveProjects=resolve })
}) as typeof KybernClient.prototype.call
// Like the real client: a subscription is acknowledged with its head right after it is sent.
KybernClient.prototype.subscribeEvents = ((request: { after_seq?: number }, _handler: unknown, onSubscribed?: (head: number, replay: { resumed: boolean; supported: boolean }) => void) => {
  cursors.push(request.after_seq)
  queueMicrotask(() => onSubscribed?.(20, { resumed: request.after_seq !== undefined, supported: false }))
  return { unsubscribe() {}, lastSeq: 20 }
}) as typeof KybernClient.prototype.subscribeEvents
const { connect, getState, onThreadActivity, resetClient, setPane } = await import('../state.ts')
if (scenario !== 'empty') {
  const { transcriptCache } = await import('../transcript/diskCache.ts')
  const { emptyThreadState } = await import('../../../../packages/kybern-client/src/transcript.ts')
  const cache = transcriptCache(() => process.env.KYBERN_CLIENT_CONFIG_DIR!)
  const thread = { id: 'last-open-thread', status: 'idle', last_seq: 18, updated_at: '2026-11-01T00:00:00Z' } as const
  const data = { ...emptyThreadState(), loaded: true, lastSeq: 18, thread: thread as unknown as ThreadsGetResult['thread'] }
  cache.schedule('env:' + process.env.KYBERN_URL, thread.id, () => ({ lastSeq: 18, data }))
  await cache.flush()
  const { activeEnvironment } = await import('./environment.ts')
  activeEnvironment().coldStart = scenario !== 'warm'
  await connect()
  setPane('main', { selectedId: thread.id })
  status('open')
  await Bun.sleep(0)
  assert.equal(getState().open.lastSeq, 18, 'show the cache before the index answers')
  assert.equal(calls.includes('threads.get'), scenario === 'warm')
  if (scenario === 'cancel') resetClient()
  if (scenario === 'delayed') {
    await pageRequested
  } else resolveList({
    threads: scenario === 'omitted' ? [] : [{
      ...thread, last_seq: scenario === 'changed' ? 19 : 18,
      updated_at: scenario === 'renamed' ? '2026-11-02T00:00:00Z' : thread.updated_at,
    }],
    ...(scenario === 'legacy' ? {} : { head_seq: 20 }),
  } as unknown as ThreadsListResult)
  await Bun.sleep(0)
  assert.equal(calls.filter(m => m === 'threads.list').length, 1)
  const needsPage = scenario !== 'resume' && scenario !== 'cancel'
  assert.equal(calls.includes('threads.get'), needsPage)
  if (scenario === 'resume') assert.deepEqual(cursors, [18])
  else assert.deepEqual(cursors, needsPage && scenario !== 'legacy' ? [undefined] : [])
  resetClient()
  process.exit(0)
}
await connect()
setPane('main', { selectedId: 'last-open-thread' })
status('open')
// The open looks in the transcript cache first (microtasks only), then reads the page with the lists still pending.
await Bun.sleep(0)
assert.ok(calls.includes('threads.get'), 'the restored thread must hydrate before project/thread lists return')
assert.ok(calls.includes('projects.list'))
assert.ok(calls.includes('threads.list'))
assert.ok(calls.indexOf('projects.list') < calls.indexOf('threads.get'), 'queue the project index before transcript reconstruction')
assert.deepEqual(params[calls.indexOf('projects.list')], {refresh_git:false}, 'first sidebar index does not wait for Git subprocesses')
resolveThread({ thread: { id: 'last-open-thread', last_seq: 20 }, transcript: [], pending_approvals: [], notes: { text: '', revision: 0 }, as_of_seq: 20 } as unknown as ThreadsGetResult)
await Bun.sleep(0)
assert.equal(getState().open.loaded, true)
assert.equal(getState().listsLoaded, false, 'thread content is independent of a slow project Git refresh')
const received: unknown[] = []
const stop = onThreadActivity(value => received.push(value))
const activity = [{ thread_id: 'last-open-thread', tasks: [] }]
resolveList({ threads: [], activity } as unknown as ThreadsListResult)
await Bun.sleep(0)
assert.deepEqual(received, [activity], 'activity is published before the slow project list returns')
const late: unknown[] = []
const stopLate = onThreadActivity(value => late.push(value))
assert.deepEqual(late, [activity], 'late navigation setup reuses the already fetched activity')
resolveProjects({projects:[]})
await Bun.sleep(0)
assert.equal(getState().listsLoaded,true)
assert.equal(calls.filter(method=>method==='projects.list').length,2,'Git status refresh still follows the first index')
assert.deepEqual(params.at(-1),{},'the follow-up preserves normal Git discovery')
const index = getState().projects
resolveProjects({projects:[]})
await Bun.sleep(0)
assert.equal(getState().projects,index,'unchanged Git probes preserve the already mounted sidebar index')
stop(); stopLate(); resetClient()
let leaked = false
const stopReset = onThreadActivity(() => { leaked = true })
assert.equal(leaked, false, 'another connection must not inherit old activity')
stopReset()
