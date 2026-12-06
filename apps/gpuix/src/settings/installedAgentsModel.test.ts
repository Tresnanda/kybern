// Installed agents: each line says only what Kybern has read, and the update button appears only where an updater can run.
import { describe, expect, test } from 'bun:test'
import type { HarnessUpdate, ProviderStatus } from '../../../../packages/kybern-client/src/types.ts'
import { canCheckForUpdates, canUpdateNow, discoveryNote, failureDetail, updateLine } from './installedAgentsModel.ts'

const now = Date.parse('2026-11-02T12:00:00Z')
const record = (status: HarnessUpdate['status'], message = '', checked_at: string | null = '2026-11-02T09:00:00Z'): HarnessUpdate =>
  ({ kind: 'antigravity', status, message, version: '1.4.12', checked_at })
const provider = (patch: Partial<ProviderStatus> = {}) => ({ kind: 'antigravity', available: true, ...patch }) as ProviderStatus

describe('update line', () => {
  test('progress and reasons pass through; a failure is a warning', () => {
    expect(updateLine(record('waiting', 'Waiting for active turns and background work to finish'), now)?.text).toBe('Waiting for active turns and background work to finish')
    // The headline says what to do; the updater's own text is behind Show details.
    expect(updateLine(record('failed', 'agy update exited with 1'), now)).toEqual({ text: 'The last update didn’t finish. Try again, or run the updater in your terminal.', tone: 'warning' })
    expect(failureDetail(record('failed', 'agy update exited with 1'))).toBe('agy update exited with 1')
    expect(failureDetail(record('current'))).toBeNull()
    expect(updateLine(record('updated'), now)?.text).toBe('Updated · checked 3h ago. New turns use this version.')
  })
})

describe('a newer version', () => {
  const newer = (patch: Partial<HarnessUpdate> = {}): HarnessUpdate => ({ ...record('current'), update_available: true, latest_version: '1.5.0', ...patch })
  test('says it is out and offers Update now', () => {
    expect(updateLine(newer(), now)).toEqual({ text: '1.5.0 is out', tone: 'normal' })
    expect(canUpdateNow(provider(), newer(), false)).toBe(true)
    expect(canUpdateNow(provider({ kind: 'cursor' }), newer({ kind: 'cursor' }), false), 'the Cursor CLI updates too').toBe(true)
  })
  test('not for a custom binary, a missing agent, or nothing newer', () => {
    expect(canUpdateNow(provider(), newer(), true)).toBe(false)
    expect(canUpdateNow(provider({ available: false }), newer(), false)).toBe(false)
    expect(canUpdateNow(provider(), record('current'), false)).toBe(false)
  })
})

describe('check for updates', () => {
  test('only for an installed agent Kybern can update', () => {
    expect(canCheckForUpdates(provider(), record('current'), false)).toBe(true)
    expect(canCheckForUpdates(provider({ available: false }), record('current'), false)).toBe(false)
    expect(canCheckForUpdates(provider(), record('current'), true)).toBe(false)
    expect(canCheckForUpdates(provider(), record('unsupported', 'Managed or pinned installation.'), false)).toBe(false)
    expect(canCheckForUpdates(provider({ kind: 'cursor' }), undefined, false)).toBe(false)
  })
})

describe('discovery note', () => {
  const left = 'Models from this project were left out: Pi asked "Approve project server?" while starting, and only a thread can answer. Start a thread to approve and use them.'
  test('nothing to say, nothing shown; technical text never is', () => {
    expect(discoveryNote(provider())).toBeNull()
    expect(discoveryNote(provider({ unavailable_reason: 'Model discovery failed: spawn /home/me/bin/pi ENOENT' }))).toBeNull()
  })
})
