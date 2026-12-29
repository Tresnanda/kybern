import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { SANDBOXES_FEATURE, type SandboxConnectFlow } from '../../../../packages/kybern-client/src/types.ts'

// A service that is being connected in the browser, as the open sheet follows it.
const flow = (patch: Partial<SandboxConnectFlow> = {}): SandboxConnectFlow => ({ id: 'one', service: 'instabox', phase: 'starting', expires_at: '2026-12-30T00:00:00Z', ...patch })
const waiting = flow({ phase: 'waiting', page: 'https://dashboard.instabox.sh/claim', code: 'KFXR-7Q2M' })
let calls: string[] = []
let answers: Record<string, () => Promise<unknown>> = {}
const heard = new Map<string, (params: unknown) => void>()
const client = {
  status: 'open', info: { features: [SANDBOXES_FEATURE] },
  call: (method: string, params: { id?: string }) => {
    if (method.startsWith('sandboxes.connect.')) calls.push(params.id ? `${method} ${params.id}` : method)
    return answers[method]?.() ?? new Promise(() => {})
  },
  onNotification: (name: string, handler: (params: unknown) => void) => { heard.set(name, handler); return () => {} },
}
const real = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({ ...real, getClient: () => client, requireClient: () => client }))
const { getSandboxes, leaveConnecting, startConnecting, startSandboxes } = await import('./store.ts')
const tell = (next: SandboxConnectFlow) => heard.get('sandboxes.connect.changed')!(next)
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
// The other test files share this process.
afterAll(() => { mock.module('../state.ts', () => real) })

startSandboxes()
beforeEach(() => {
  leaveConnecting()
  calls = []
  answers = { 'sandboxes.connect.start': async () => flow(), 'sandboxes.connect.cancel': async () => flow({ phase: 'canceled' }) }
})

test('a step told before the start is answered is not lost', async () => {
  const started = startConnecting('instabox')
  tell(waiting)
  await started
  expect(getSandboxes().connecting).toEqual(waiting)
})

test('a sheet closed before the start is answered still ends the request', async () => {
  const started = startConnecting('instabox')
  leaveConnecting()
  await started
  expect(calls).toEqual(['sandboxes.connect.start', 'sandboxes.connect.cancel one'])
  expect(getSandboxes().connecting).toBeNull()
})

test('one that ended is not cancelled when its sheet closes', async () => {
  await startConnecting('instabox')
  tell(flow({ phase: 'connected', connected: { id: 'instabox', name: 'instabox', connected: true } }))
  leaveConnecting()
  expect(calls).toEqual(['sandboxes.connect.start'])
  expect(getSandboxes().services.find((service) => service.id === 'instabox')?.connected).toBe(true)
})

test('after a lost connection the sheet catches up with what happened meanwhile', async () => {
  await startConnecting('instabox')
  tell(waiting)
  answers['sandboxes.connect.get'] = async () => flow({ phase: 'checking' })
  startSandboxes()
  await tick()
  expect(getSandboxes().connecting?.phase).toBe('checking')
  // The daemon started again and knows nothing of it.
  answers['sandboxes.connect.get'] = () => Promise.reject(new Error('gone'))
  startSandboxes()
  await tick()
  expect(getSandboxes().connecting).toMatchObject({ phase: 'canceled', page: undefined, code: undefined })
})
