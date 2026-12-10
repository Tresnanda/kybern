// Which page a gateway sign-in opens: the server's own on this computer, the one this computer's daemon hands back for another
// machine's server, and the server's own (with the address pasted afterwards) when nothing here can catch the redirect.
import { expect, test } from 'bun:test'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { beginSignIn } from './signInFlow.ts'
import { MCP_GATEWAY_FEATURE } from './model.ts'

const client = (answers: Record<string, (params: unknown) => unknown>, features = [MCP_GATEWAY_FEATURE]) => {
  const calls: [string, unknown][] = []
  const fake = { info: { features }, call: async (method: string, params: unknown) => { calls.push([method, params]); const answer = answers[method]; if (!answer) throw new Error(`no ${method}`); return answer(params) } }
  return { client: fake as unknown as KybernClient, calls }
}
const started = { authorization_url: 'https://auth.test/authorize', login_id: 'l1', listening: true, signed_in: false }

test('this computer’s server: its page opens, and its own port catches the redirect', async () => {
  const theirs = client({ 'mcp.signin': () => started })
  const opened: string[] = []
  expect(await beginSignIn('github', { theirs: theirs.client, own: null, here: true, open: async (url) => { opened.push(url) } })).toEqual({ signedIn: false, url: started.authorization_url, caught: true })
  expect(opened).toEqual([started.authorization_url])
})

test('another machine’s server: this computer’s daemon catches the redirect and its address opens', async () => {
  const theirs = client({ 'mcp.signin': () => started })
  const own = client({ 'mcp.signin.handoff': () => ({ url: 'https://auth.test/authorize?redirect=here', expires_at: '' }) })
  const opened: string[] = []
  const result = await beginSignIn('github', { theirs: theirs.client, own: own.client, machineId: 'm2', here: false, open: async (url) => { opened.push(url) } })
  expect(result).toEqual({ signedIn: false, url: 'https://auth.test/authorize?redirect=here', caught: true })
  expect(own.calls).toEqual([['mcp.signin.handoff', { machine_id: 'm2', login_id: 'l1' }]])
})

test('no handoff (busy port, no daemon here): the server’s page opens and the address is pasted', async () => {
  const theirs = client({ 'mcp.signin': () => started })
  const busy = client({})
  expect(await beginSignIn('github', { theirs: theirs.client, own: busy.client, machineId: 'm2', here: false, open: async () => {} })).toEqual({ signedIn: false, url: started.authorization_url, caught: false })
  expect(await beginSignIn('github', { theirs: theirs.client, own: null, here: false, open: async () => {} })).toMatchObject({ caught: false })
})

test('already signed in: nothing opens', async () => {
  const theirs = client({ 'mcp.signin': () => ({ listening: false, signed_in: true }) })
  let opened = false
  expect(await beginSignIn('github', { theirs: theirs.client, own: null, here: true, open: async () => { opened = true } })).toEqual({ signedIn: true })
  expect(opened).toBe(false)
})
