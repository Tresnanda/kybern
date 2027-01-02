import { describe, expect, mock, test } from 'bun:test'
import type { ProblemView } from '../../../../packages/kybern-client/src/problems.ts'
import { resolveAction } from './actions.ts'
import { problemProps } from './props.ts'

const action = (id: string, params?: Record<string, string>) => ({ id, label: `Label for ${id}`, ...(params ? { params } : {}) })

describe('problem actions', () => {
  test('an unknown action id renders no button', () => {
    expect(resolveAction(action('format_disk'), { retry: () => {} })).toBeNull()
    expect(resolveAction(action('constructor'), {})).toBeNull()
    expect(resolveAction(action('toString'), {})).toBeNull()
    expect(resolveAction(undefined, {})).toBeNull()
  })

  test('retry runs the surface’s own retry, and is absent without one', () => {
    let runs = 0
    expect(resolveAction(action('retry'), {})).toBeNull()
    const button = resolveAction(action('retry'), { retry: () => { runs++ } }, 'again')
    expect(button).toMatchObject({ label: 'Label for retry', testId: 'again' })
    button!.onClick()
    expect(runs).toBe(1)
  })

  test('install_tool is offered only for a tool Kybern can install', () => {
    expect(resolveAction(action('install_tool', { tool: 'gh' }), {})).not.toBeNull()
    expect(resolveAction(action('install_tool', { tool: 'claude' }), {})).not.toBeNull()
    expect(resolveAction(action('install_tool', { tool: 'ffmpeg' }), {})).toBeNull()
    expect(resolveAction(action('install_tool'), {})).toBeNull()
  })

  test('a failed turn never signs in Antigravity’s own login: it opens Accounts, or adds a new account', async () => {
    const dialogs = { ...(await import('../dialogs/store.ts')) }
    const settings = { ...(await import('../settings/SettingsScreen.tsx')) }
    const opened: unknown[] = []
    const tabs: string[] = []
    mock.module('../dialogs/store.ts', () => ({ ...dialogs, showDialog: (dialog: unknown) => { opened.push(dialog) } }))
    mock.module('../settings/SettingsScreen.tsx', () => ({ ...settings, openSettingsTab: (tab: string) => { tabs.push(tab) } }))
    try {
      const press = async (id: string, params: Record<string, string>) => {
        resolveAction(action(id, params), {})!.onClick()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await press('sign_in', { provider: 'antigravity', instance: 'default' })
      expect([tabs, opened]).toEqual([['accounts'], []])
      // A named account signs in again; "Use another account" names none, so the sheet adds one.
      await press('sign_in', { provider: 'antigravity', instance: 'a1' })
      await press('use_another_account', { provider: 'antigravity' })
      // Claude Code's terminal login is signed in only while signed out, which the daemon checks.
      await press('sign_in', { provider: 'claude', instance: 'default' })
      expect(opened).toEqual([{ kind: 'account', provider: 'antigravity', instance: 'a1' }, { kind: 'account', provider: 'antigravity' }, { kind: 'account', provider: 'claude-code', instance: 'default' }])
    } finally {
      mock.module('../dialogs/store.ts', () => dialogs)
      mock.module('../settings/SettingsScreen.tsx', () => settings)
    }
  })

  test('a failed turn offers another account and an agent update only for an agent Kybern knows', () => {
    for (const id of ['use_another_account', 'update_agent']) {
      for (const provider of ['claude', 'codex', 'cursor', 'antigravity', 'grok']) expect(resolveAction(action(id, { provider }), {}), `${id} ${provider}`).not.toBeNull()
      expect(resolveAction(action(id, { provider: 'unknown' }), {})).toBeNull()
      expect(resolveAction(action(id), {})).toBeNull()
    }
  })
})

test('"Try again" of a Kybern Connect problem is always there: the service is asked again, whatever the surface does then', () => {
  const offline = { kind: 'connect_offline' as const, title: 'x', body: 'y', retryable: true, action: action('retry') } as ProblemView
  expect(problemProps(offline).primary?.label).toBe('Label for retry')
  expect(problemProps({ ...offline, kind: 'offline' }).primary).toBeUndefined()
  for (const id of ['connect_sign_in', 'connect_settings']) expect(resolveAction(action(id), {})).not.toBeNull()
})
