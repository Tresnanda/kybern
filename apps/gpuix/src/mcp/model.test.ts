// The gateway's list groups and reads like T3's, a found server's button says why it can't be added, a switch back to the level
// above removes the choice, and the form keeps saved secrets unless a new value is typed.
import { describe, expect, test } from 'bun:test'
import type { McpServer, McpServerEntry, McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { draftErrors, draftFromFound, draftFromServer, firstToEnter, foundAction, groupServers, hasErrors, keepStatuses, serverFromDraft, withScopeChoice } from './model.ts'

const http = (url = 'https://mcp.example.com/mcp'): McpServer => ({ transport: { type: 'http', url } })
const entry = (name: string, patch: Partial<McpServerEntry> = {}): McpServerEntry => ({ name, server: http(), status: 'connected', ...patch })

test('groups: signed in first, then needs sign-in, then the rest; empty groups are left out', () => {
  const groups = groupServers([entry('a'), entry('b', { status: 'needs_sign_in' }), entry('c', { signed_in: true }), entry('d', { status: 'failed' })])
  expect(groups.map((group) => [group.label, group.entries.map((e) => e.name)])).toEqual([['Signed in', ['c']], ['Needs sign-in', ['b']], ['Other', ['a', 'd']]])
  expect(groupServers([entry('a')]).map((group) => group.group)).toEqual(['other'])
})

test('found: Added and Unsupported are disabled; Add is disabled only when the list is full', () => {
  const transport = http().transport
  expect(foundAction({ added: true, transport }, false)).toEqual({ label: 'Added', disabled: true })
  expect(foundAction({ added: false, unsupported: 'sse', transport }, false)).toEqual({ label: 'Unsupported', disabled: true })
  expect(foundAction({ added: false, transport: null }, false)).toEqual({ label: 'Unsupported', disabled: true })
  expect(foundAction({ added: false, transport }, false)).toEqual({ label: 'Add', disabled: false })
  expect(foundAction({ added: false, transport }, true)).toEqual({ label: 'Add', disabled: true })
})

describe('withScopeChoice', () => {
  test('a choice that differs from the level above is saved; turning it back removes it and empty maps', () => {
    const off = withScopeChoice(undefined, 'p1', 'github', false, true)
    expect(off).toEqual({ p1: { github: { enabled: false } } })
    expect(withScopeChoice(off, 'p1', 'github', true, true)).toEqual({})
  })
  test('the selection’s other fields and other servers stay', () => {
    const map = { p1: { github: { enabled: false, account: 'work' }, linear: { enabled: true } } }
    expect(withScopeChoice(map, 'p1', 'github', true, true)).toEqual({ p1: { github: { account: 'work' }, linear: { enabled: true } } })
    expect(map.p1.github.enabled).toBe(false)
  })
})

describe('the form', () => {
  test('a saved secret goes back redacted unless a new value is typed', () => {
    const server: McpServer = { transport: { type: 'http', url: 'https://x.test/mcp', headers: [{ name: 'Authorization', value: '', secret: true, value_redacted: true }] }, share_with_machines: false }
    const draft = draftFromServer('x', server)
    expect(draft.headers[0]).toMatchObject({ value: '', secret: true, saved: true })
    expect(serverFromDraft(draft)).toEqual({ share_with_machines: false, transport: { type: 'http', url: 'https://x.test/mcp', headers: [{ name: 'Authorization', value: '', secret: true, value_redacted: true }] } })
    const typed = { ...draft, headers: [{ ...draft.headers[0]!, value: 'Bearer new' }] }
    expect((serverFromDraft(typed).transport as { headers: unknown[] }).headers).toEqual([{ name: 'Authorization', value: 'Bearer new', secret: true }])
  })

  test('a manual OAuth client keeps its saved secret; closing it drops the client', () => {
    const server: McpServer = { ...http(), oauth: { mode: 'manual', client_id: 'id', client_secret: { value: '', value_redacted: true } } }
    const draft = draftFromServer('gmail', server)
    expect(serverFromDraft(draft).oauth).toEqual({ mode: 'manual', client_id: 'id', client_secret: { value: '', value_redacted: true } })
    expect(serverFromDraft({ ...draft, oauth: false }).oauth).toBeUndefined()
  })

  test('a command server: arguments one per line, process mode kept, empty rows dropped', () => {
    const server: McpServer = { transport: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp'] }, process: 'per_session', enabled: false }
    const draft = draftFromServer('pw', server)
    expect(serverFromDraft({ ...draft, env: [...draft.env, { id: 'x', name: '', value: '', secret: false, saved: false, required: false }] }))
      .toEqual({ enabled: false, process: 'per_session', transport: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp'], env: [] } })
  })

  test('a found server asks again for the values its agent had written in, and focuses the first', () => {
    const draft = draftFromFound({ name: 'linear', added: false, sources: [], values_to_enter: ['LINEAR_KEY'], transport: { type: 'stdio', command: 'linear-mcp', env: [{ name: 'HOME_DIR', value: '/x' }, { name: 'LINEAR_KEY', value: '', secret: true }] } })
    const row = draft.env[1]!
    expect(firstToEnter(draft)).toBe(row.id)
    expect(draftErrors(draft, []).rows[row.id]).toBe('Enter LINEAR_KEY')
    expect(hasErrors(draftErrors({ ...draft, env: [draft.env[0]!, { ...row, value: 'k' }] }, []))).toBe(false)
  })

  test('names follow the server rule, keep kybern reserved and can’t take another server’s', () => {
    const named = (name: string, previousName?: string) => draftErrors({ ...draftFromFound({ name, added: false, sources: [], transport: { type: 'stdio', command: 'x' } }), ...(previousName ? { previousName } : {}) }, ['github']).name
    expect(named('linear')).toBeUndefined()
    expect(named('')).toBe('Enter a name')
    expect(named('kybern-x')).toContain('kybern')
    expect(named('Linear')).toContain('lowercase')
    expect(named('github')).toBe('Choose a name no other server has')
    expect(named('github', 'github')).toBeUndefined()
  })
})

test('a list from a save keeps the statuses on screen for servers it didn’t check', () => {
  const shown: McpServersListResult = { enabled: true, machine_name: 'm', servers: [entry('a', { status: 'failed' }), entry('b', { status: 'connected' })] }
  const next: McpServersListResult = { enabled: true, machine_name: 'm', servers: [entry('a', { status: 'unknown' }), entry('b', { status: 'unknown', server: { ...http(), enabled: false } }), entry('c', { status: 'unknown' })] }
  expect(keepStatuses(shown, next).servers.map((e) => e.status)).toEqual(['failed', 'unknown', 'unknown'])
})
