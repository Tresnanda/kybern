import { describe, expect, test } from 'bun:test'
import type { ApprovalRequest } from '../../../../packages/kybern-client/src/types.ts'
import { approvalCard, commandOf, diffLines, editDiff, forwardsDeclineReason, grantLines, listParts, rowForDigit, sessionLabel, shellQuote, type CardModel, type Part } from './model.ts'

const base = { id: 'a1', thread_id: 't', turn_id: 'u', tool_call_id: 'c', created_at: '2026-10-23T00:00:00Z', summary: '' }
const request = (tool_name: string, input: unknown, suggestions: unknown[] = [], summary = ''): ApprovalRequest => ({ ...base, tool_name, input: input as never, suggestions: suggestions as never, summary })
const rule = (destination: string, ...rules: string[]) => ({ type: 'addRules', behavior: 'allow', destination, rules: rules.map((ruleContent) => ({ toolName: 'Bash', ruleContent })) })
const plain = (parts: Part[] | null) => parts?.map((p) => (p.code ? `\`${p.text}\`` : p.text)).join('') ?? null
const rowLabels = (card: CardModel | null) => card?.rows.map((r) => plain(r.label))

describe('commandOf', () => {
  test('is the real command, not the summary', () => {
    expect(commandOf({ command: 'a && b' })).toBe('a && b')
    expect(commandOf({ metadata: { command: 'ls | wc' } })).toBe('ls | wc')
    expect(commandOf({ command: ['git', 'status'] })).toBe('git status')
    expect(commandOf({ rawInput: { command: 'x' } })).toBe('x')
    expect(commandOf({ title: 'Run', raw: { command: 'a && b' } })).toBe('a && b')
    expect(commandOf({})).toBe('')
  })
  test('an argv array is quoted word by word, so a script argument never reads as a chain', () => {
    expect(commandOf({ command: ['bash', '-lc', 'rm -rf x && echo ok'] })).toBe(`bash -lc 'rm -rf x && echo ok'`)
    expect(commandOf({ command: ['echo', "it's", ''] })).toBe(`echo 'it'\\''s' ''`)
    expect(shellQuote('src/a.ts')).toBe('src/a.ts')
  })
})

describe('session option', () => {
  test('Claude names the rules its suggestions add, and says so when they outlive the session', () => {
    const r = request('Bash', { command: 'pnpm run typecheck && bun test src' }, [rule('session', 'pnpm run typecheck:*', 'bun test:*')])
    expect(plain(sessionLabel(r, 'claude-code', 'command'))).toBe('Allow `pnpm run typecheck` and `bun test` commands for this session')
    const saved = request('Bash', { command: 'bun test' }, [rule('localSettings', 'bun test:*')])
    expect(plain(sessionLabel(saved, 'claude-code', 'command'))).toBe('Always allow `bun test` commands')
  })
  test('an exact Claude rule is not called a prefix, and a rule with no command allows every command', () => {
    expect(plain(sessionLabel(request('Bash', { command: 'ls -la' }, [rule('session', 'ls -la')]), 'claude-code', 'command'))).toBe('Allow `ls -la` for this session')
    expect(plain(sessionLabel(request('Bash', { command: 'ls' }, [rule('session', '')]), 'claude-code', 'command'))).toBe('Allow every command for this session')
  })
  test('a Claude suggestion the card cannot name is still sent, so the label says so', () => {
    const r = request('Bash', { command: 'x' }, [rule('session', 'x'), { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }])
    expect(plain(sessionLabel(r, 'claude-code', 'command'))).toBe('Allow `x` and other permission changes for this session')
    expect(plain(sessionLabel(request('Bash', {}, [{ type: 'removeRules', destination: 'session' }]), 'claude-code', 'command'))).toBe('Allow the permission changes Claude suggests for this session')
  })
  test('long lists read "a, b and N more"', () => {
    expect(plain(listParts(['a', 'b', 'c', 'd', 'e', 'f']))).toBe('`a`, `b` and 4 more')
    expect(plain(listParts(['a', 'a', 'b']))).toBe('`a` and `b`')
  })
  test('Claude with no suggestion has nothing to allow beyond once, so no session row', () => {
    expect(sessionLabel(request('Bash', { command: 'x' }), 'claude-code', 'command')).toBeNull()
  })
  test('Claude acceptEdits suggests allowing edits', () => {
    const r = request('Edit', { file_path: '/a' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    expect(plain(sessionLabel(r, 'claude-code', 'edit'))).toBe('Allow edits for this session')
  })
  test('Codex allows later commands and edits on the thread', () => {
    expect(plain(sessionLabel(request('shell', { command: 'x' }), 'codex', 'command'))).toBe('Allow commands for this session')
    expect(plain(sessionLabel(request('apply_patch', { changes: [{ path: '/a' }] }), 'codex', 'edit'))).toBe('Allow edits for this session')
    expect(plain(sessionLabel(request('apply_patch', { changes: [{ path: '/a' }, { path: '/b' }] }), 'codex', 'edit'))).toBe('Allow edits for this session')
  })
  test('Pi remembers the exact call through Kybern\'s extension; its other prompts only approve once', () => {
    expect(plain(sessionLabel(request('bash', { command: 'x' }), 'pi', 'command'))).toBe('Allow this exact command for this session')
    expect(sessionLabel({ ...request('bash', { command: 'x' }), tool_call_id: null }, 'omp', 'command')).toBeNull()
  })
  test('Grok Build offers its own always option, or nothing when it has none', () => {
    const options = (kinds: string[]) => ({ title: 'Run ls', options: kinds.map((kind, i) => ({ id: String(i), name: kind === 'AllowAlways' ? 'allow always' : kind, kind })) })
    expect(plain(sessionLabel(request('execute', options(['AllowOnce', 'AllowAlways', 'RejectOnce'])), 'cursor', 'command'))).toBe('Allow always')
    expect(sessionLabel(request('execute', options(['AllowOnce', 'RejectOnce'])), 'cursor', 'command')).toBeNull()
  })
  test('OpenCode names its always patterns', () => {
    expect(plain(sessionLabel(request('bash', {}, ['pnpm run *']), 'opencode', 'command'))).toBe('Allow `pnpm run` commands for this session')
    expect(plain(sessionLabel(request('bash', {}, ['*']), 'opencode', 'command'))).toBe('Allow every `bash` request for this session')
    expect(plain(sessionLabel(request('edit', {}, ['src/*']), 'opencode', 'edit'))).toBe('Allow `src/*` for this session')
  })
})

describe('the rows of each card, in key order', () => {
  const session = [rule('session', 'pnpm run typecheck:*', 'bun test:*')]
  test('a command: once, session, decline', () => {
    const card = approvalCard(request('Bash', { command: 'pnpm run typecheck && bun test src' }, session), 'claude-code', 'ade/apps/gpuix')
    expect(card?.kind).toBe('command')
    expect(card?.well).toEqual({ kind: 'command', command: 'pnpm run typecheck && bun test src' })
    expect(rowLabels(card)).toEqual(['Run once', 'Allow `pnpm run typecheck` and `bun test` commands for this session', 'Decline and tell Claude what to do instead'])
    expect(card?.rows.map((r) => r.action)).toEqual([
      { kind: 'decide', decision: { decision: 'allow_once' } },
      { kind: 'decide', decision: { decision: 'allow_always' } },
      { kind: 'decline' },
    ])
  })
  test('without a session option Decline moves up to 2 and stays last', () => {
    const card = approvalCard(request('Bash', { command: 'ls' }), 'claude-code')
    expect(rowLabels(card)).toEqual(['Run once', 'Decline and tell Claude what to do instead'])
    expect(rowForDigit(card!.rows, 2)?.id).toBe('decline')
    expect(rowForDigit(card!.rows, 3)).toBeNull()
  })
  test('a Codex network request with no command is a grant, not "Run this command?", and always asks again', () => {
    const card = approvalCard(request('shell', { command: '', network: { host: 'registry.npmjs.org' } }, [], 'network access to registry.npmjs.org'), 'codex')
    expect(card?.kind).toBe('grant')
    expect(rowLabels(card)).toEqual(['Grant once', 'Decline and tell Codex what to do instead'])
  })
  test('a Codex permission request is granted for the turn, with no session option', () => {
    const card = approvalCard(request('request_permissions', { permissions: { network: { enabled: true } } }, [], 'Allow network access'), 'codex')
    expect(card?.kind).toBe('grant')
    expect(rowLabels(card)).toEqual(['Grant once', 'Decline and tell Codex what to do instead'])
  })
  test('a Codex edit that asks for a write root still offers edits for the session, like any Codex edit', () => {
    const card = approvalCard(request('apply_patch', { changes: [{ path: '/w/a.ts', diff: '+x' }], grant_root: '/w/out' }), 'codex')
    expect(card?.kind).toBe('edit')
    expect(card?.meta).toBe('Codex also asks to write in /w/out for the rest of the session.')
    expect(rowLabels(card)).toEqual(['Apply edit', 'Allow edits for this session', 'Decline and tell Codex what to do instead'])
  })
  test('Codex session rows say they last until the permission mode changes; other harnesses add nothing', () => {
    const note = (card: ReturnType<typeof approvalCard>) => card?.rows.find((row) => row.id === 'session')?.description
    expect(note(approvalCard(request('shell', { command: 'cargo test', reason: 'Needs the network' }), 'codex'))).toBe('Until the permission mode changes')
    expect(note(approvalCard(request('apply_patch', { changes: [{ path: '/w/a.ts', diff: '+x' }] }), 'codex'))).toBe('Until the permission mode changes')
    expect(note(approvalCard(request('Edit', { file_path: '/a' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]), 'claude-code'))).toBeUndefined()
  })
  test('an edit shows its diff', () => {
    const card = approvalCard(request('Edit', { file_path: '/p/src/date.ts', old_string: 'a\nb', new_string: 'a\nc\nd' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]), 'claude-code')
    expect(card?.title).toBe('Apply this edit?')
    expect(card?.well).toMatchObject({ kind: 'diff', diff: { added: 2, removed: 1 } })
    expect(rowLabels(card)![0]).toBe('Apply edit')
  })
  test('a plan: start implementing, or keep planning with a note', () => {
    const card = approvalCard(request('ExitPlanMode', { plan: '1. a' }), 'claude-code')
    expect(rowLabels(card)).toEqual(['Start implementing', 'Keep planning and tell Claude what to change'])
    expect(card?.rows[1]!.action).toEqual({ kind: 'decline' })
  })
  test('a connector: once, session only when allowed, decline; 1 is once now', () => {
    const input = (persist: string[]) => ({ serverName: 'Linear', message: 'Allow Linear to create an issue?', _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Linear', persist } })
    const both = approvalCard(request('mcp_elicitation', input(['session', 'always'])), 'codex')
    expect(rowLabels(both)).toEqual(['Allow once', 'Allow `Linear` for this session', 'Decline and tell Codex what to do instead'])
    expect(both?.rows[0]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { action: 'accept', content: {} } } })
    expect(both?.rows[1]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { action: 'accept', content: {}, _meta: { persist: 'session' } } } })
    expect(rowLabels(approvalCard(request('mcp_elicitation', input([])), 'codex'))).toEqual(['Allow once', 'Decline and tell Codex what to do instead'])
  })
  test('computer use: background offers Always allow as row 3 and decline is 4; foreground has no Always', () => {
    const background = approvalCard(request('kybern_computer_use', { app: 'Safari', mode: 'background' }), 'claude-code')
    expect(rowLabels(background)).toEqual(['Allow for this turn', 'Allow for this session', 'Always allow Safari in the background', 'Decline and tell Claude what to do instead'])
    expect(background?.rows[2]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { scope: 'always' } } })
    expect(rowLabels(approvalCard(request('kybern_computer_use', { app: 'Safari', mode: 'foreground' }), 'claude-code'))).toHaveLength(3)
  })
  test('a note or task change: once, this thread, decline', () => {
    const card = approvalCard(request('kybern_notes_tasks', { action: 'create_task', title: 'T', criteria: 2 }, [], 'Create the task “T”'), 'claude-code')
    expect(card?.title).toBe('Create the task “T”?')
    expect(rowLabels(card)).toEqual(['Allow once', 'Allow for this thread', 'Decline and tell Claude what to do instead'])
  })
  test('permissions list one line each', () => {
    const card = approvalCard(request('external_directory', { permission: 'external_directory', patterns: ['~/.cache/*', '/tmp/x'] }), 'opencode')
    expect(card?.kind).toBe('grant')
    expect(card?.well).toEqual({ kind: 'grants', lines: [{ name: 'Access outside the workspace', target: '~/.cache/*', glyph: 'folder' }, { name: 'Access outside the workspace', target: '/tmp/x', glyph: 'folder' }] })
    expect(rowLabels(card)![0]).toBe('Grant once')
  })
})

describe('key mapping', () => {
  test('digits are one-based positions; out of range is nothing', () => {
    const card = approvalCard(request('kybern_computer_use', { app: 'Safari', mode: 'background' }), 'claude-code')!
    expect([1, 2, 3, 4, 5].map((n) => rowForDigit(card.rows, n)?.id ?? null)).toEqual(['once', 'session', 'always', 'decline', null])
  })
})

describe('decline reason', () => {
  test('Claude and the daemon cards carry it; other drivers drop it', () => {
    expect(forwardsDeclineReason(request('Bash', {}), 'claude-code')).toBe(true)
    expect(forwardsDeclineReason(request('shell', {}), 'codex')).toBe(false)
    expect(forwardsDeclineReason(request('kybern_computer_use', { app: 'x' }), 'codex')).toBe(true)
    expect(forwardsDeclineReason(request('kybern_notes_tasks', { action: 'create_note' }), 'codex')).toBe(true)
  })
})

describe('diffs', () => {
  test('keeps shared lines as context, in order', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc')).toEqual([{ kind: 'ctx', text: 'a' }, { kind: 'del', text: 'b' }, { kind: 'add', text: 'x' }, { kind: 'ctx', text: 'c' }])
    expect(diffLines('', 'a')).toEqual([{ kind: 'add', text: 'a' }])
  })
  test('unified patches and Codex changes', () => {
    expect(editDiff({ path: 'p', patch: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n ctx' })).toMatchObject({ added: 1, removed: 1 })
    expect(editDiff({ changes: [{ path: '/a/b.ts', diff: '+x\n+y' }, { path: '/c.ts' }] })).toMatchObject({ path: 'b.ts and 1 more', added: 2 })
  })
  test('grant lines read Codex network and write roots', () => {
    expect(grantLines({ network: { host: 'registry.npmjs.org' }, grant_root: '~/.cache/bun' })).toEqual([{ name: 'Network access', target: 'registry.npmjs.org', glyph: 'network' }, { name: 'Write outside the workspace', target: '~/.cache/bun', glyph: 'folder' }])
  })
})


describe('agents in sandboxes', () => {
  const decisions = (card: CardModel | null) => card?.rows.map((r) => r.action.kind === 'decide' ? r.action.decision.decision : r.action.kind)
  test('the first answer, which Return gives, is never the lasting one', () => {
    const card = approvalCard(request('kybern_sandbox_agents', { project_id: 'p', project_name: 'acme-web', service: 'boat', service_name: 'Boat', max_sandboxes: 5, max_cpus: 16 }), 'claude-code')
    expect(card).toMatchObject({ title: 'Let agents use sandboxes for acme-web?', meta: 'Up to 5 sandboxes, up to 16 CPUs each, billed by Boat.', service: 'boat' })
    expect(decisions(card)).toEqual(['allow_once', 'allow_always', 'deny'])
  })
  test('a pull request can be allowed or not, and never for good', () => {
    const card = approvalCard(request('kybern_pull_request_create', { title: 'Fix totals', body: 'Rounds once.', branch: 'kybern/1', base: 'main', draft: false }), 'claude-code')
    expect(card).toMatchObject({ kind: 'pull', title: 'Open this pull request?' })
    expect(decisions(card)).toEqual(['allow_once', 'deny'])
  })
  test('at the monthly limit Return allows one sandbox, and raising it names the amount', () => {
    const status = { limit: { micros: 20_000_000, currency: 'USD' }, spent_micros: 20_310_000, held_micros: 0, left_micros: 0, at_least: false, reached: true }
    const card = approvalCard(request('kybern_sandbox_limit', { project_id: 'p', box_id: 'b', service: 'boat', service_name: 'Boat', status }), 'claude-code')
    expect(card?.rows.map((r) => [r.label[0]!.text, r.action.kind === 'decide' && 'response' in r.action.decision ? r.action.decision.response : 'deny'])).toEqual([
      ['Allow this one', { allow_once: true }], ['Raise limit to $25', { limit_micros: 25_000_000 }], ['Don’t allow', 'deny'],
    ])
  })
})

describe('phones', () => {
  const rows = (card: CardModel | null) => card?.rows.map((r) => [r.label[0]!.text, r.action.kind === 'decide' ? r.action.decision.decision : r.action.kind])
  test('whether agents may use phones is the panel’s question, with its answers', () => {
    const card = approvalCard(request('kybern_phones_agents', {}), 'claude-code')
    expect(card).toMatchObject({ title: 'Let agents use phones?', glyph: 'phone' })
    expect(card?.meta).toBeUndefined()
    expect(rows(card)).toEqual([['Allow', 'allow_always'], ['Don’t allow', 'deny']])
  })
  test('a sandbox for a phone wears its service and names the price', () => {
    const card = approvalCard(request('kybern_phone_sandbox', { phone: 'android', service: 'instabox', service_name: 'instabox', price_micros_per_hour: 34_000, currency: 'USD' }), 'claude-code')
    expect(card).toMatchObject({ title: 'Start an Android phone in a sandbox?', meta: 'instabox bills about $0.034 an hour while it’s awake.', service: 'instabox' })
    expect(rows(card)).toEqual([['Start sandbox', 'allow_once'], ['Don’t start', 'deny']])
  })
  test('the phone of a sandbox that exists says that waking it costs money', () => {
    const card = approvalCard(request('kybern_phone_sandbox', { phone: 'android', service: 'instabox', service_name: 'instabox', existing: true, price_micros_per_hour: 34_000, currency: 'USD' }), 'claude-code')
    expect(card).toMatchObject({ title: 'Let this chat use phones in sandboxes?', meta: 'Waking one costs about $0.034 an hour at instabox.' })
    expect(rows(card)).toEqual([['Allow', 'allow_once'], ['Don’t allow', 'deny']])
  })
})
