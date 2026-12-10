// The tool settings' pickers: a name gathers this machine's server and other machines' of the same name, says which account and
// machine sessions use, and a change writes only the fields it names.
import { expect, test } from 'bun:test'
import type { McpPeerServerEntry, McpServerEntry, McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { choiceSummary, hasChoices, onlyElsewhere, peerLine, toolChoices, withSelection } from './choices.ts'

const local = (name: string, patch: Partial<McpServerEntry> = {}): McpServerEntry => ({ name, server: { transport: { type: 'http', url: 'https://x' } }, status: 'connected', ...patch })
const peer = (name: string, machine: string, patch: Partial<McpPeerServerEntry> = {}): McpPeerServerEntry => ({ machine_id: `id-${machine}`, machine_name: machine, online: true, server: { name, transport: 'http', status: 'connected' }, ...patch })
const list = (servers: McpServerEntry[], peers: McpPeerServerEntry[] = []): McpServersListResult => ({ enabled: true, servers, machine_name: 'fedora', peers })

test('a name gathers this machine’s server and other machines’; only names with something to pick get a picker', () => {
  const accounts = [{ id: 'a1', label: 'ana@example.test' }, { id: 'a2', label: 'Work' }]
  const choices = toolChoices(list(
    [local('linear', { server: { transport: { type: 'http', url: 'https://l' }, accounts, default_account: 'a2' }, scope: { enabled: true, inherited: true, account: 'a2' } }), local('memory')],
    [peer('github', 'Mac', { route: 'github' }), peer('memory', 'Mac')],
  ))
  expect(choices.map((choice) => choice.name)).toEqual(['linear', 'memory', 'github'])
  // github runs only on the Mac: nothing to pick, the row says where.
  expect(choices.map(hasChoices)).toEqual([true, true, false])
  expect(onlyElsewhere(choices[2]!)).toBe('Mac')
  expect(choiceSummary(choices[0]!, 'fedora')).toBe('Work')
  expect(choiceSummary(choices[1]!, 'fedora')).toBe('fedora')
  expect(hasChoices(toolChoices(list([local('solo')]))[0]!)).toBe(false)
})

test('the machine is the one whose server takes the plain name; Use both shows as Both', () => {
  const picked = toolChoices(list([local('github', { scope: { enabled: true, inherited: true, selection: { host: 'id-Mac' } } })], [peer('github', 'Mac', { route: 'github', also_local: true })]))[0]!
  expect(picked.host).toBe('id-Mac')
  expect(choiceSummary(picked)).toBe('Mac')
  const withAccounts = { ...picked, accounts: [{ id: 'a1', label: 'Ana' }, { id: 'a2', label: 'Bo' }], account: 'a2' }
  expect(choiceSummary(withAccounts)).toBe('Mac')
  expect(choiceSummary({ ...withAccounts, host: null })).toBe('Bo')
  const both = toolChoices(list([local('github', { scope: { enabled: true, inherited: true, selection: { use_both: true } } })], [peer('github', 'Mac', { route: 'github-mac', also_local: true })]))[0]!
  expect(both.host).toBeNull()
  expect(both.both).toBe(true)
  expect(choiceSummary(both)).toBe('Both')
  // Only another machine has it, and it is off here: still listed, off.
  const off = toolChoices(list([], [peer('notion', 'Mac')]))[0]!
  expect([off.enabled, off.host]).toEqual([false, 'id-Mac'])
})

test('a change writes the fields it names; null hands a field back to the level above, and empty choices go', () => {
  const picked = withSelection(undefined, 't1', 'linear', { account: 'a2' })
  expect(picked).toEqual({ t1: { linear: { account: 'a2' } } })
  const moved = withSelection(picked, 't1', 'linear', { host: 'id-Mac', use_both: null })
  expect(moved).toEqual({ t1: { linear: { account: 'a2', host: 'id-Mac' } } })
  expect(withSelection(moved, 't1', 'linear', { account: null, host: null })).toEqual({})
})

test('a shared server’s line names its machine and what to do', () => {
  const row = (status: McpPeerServerEntry['server']['status'], online = true) => peerLine({ machine_name: 'Mac', online, server: { status } })
  expect(row('connected')).toBe('Mac · Connected')
  expect(row('needs_sign_in')).toBe('Sign in required on Mac')
  expect(row('connected', false)).toBe('Mac · Offline')
  expect(row('unknown')).toBe('Mac')
})
