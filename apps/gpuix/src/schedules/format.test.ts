// The schedule editor's sentence and the list's line: they name the machine, say what happens when it can't run, and keep the
// When choice that was picked.
import { describe, expect, test } from 'bun:test'
import type { Schedule, ScheduleDraft } from '../../../../packages/kybern-client/src/types.ts'
import { clockLabel, listLine, presetOf, summarySentence, timingPhrase } from './format.ts'

// The clock follows the locale the suite runs in ("9:00 AM" or "09:00"), so expected times come from the same formatter.
const nine = clockLabel('09:00')
const six = clockLabel('18:00')

const now = new Date(2026, 10, 29, 8, 0)
const tomorrowNine = new Date(2026, 10, 30, 9, 0).toISOString()
const weekdays: ScheduleDraft['timing'] = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }
const draft = (patch: Partial<ScheduleDraft> = {}) => ({ timing: weekdays, machine: { kind: 'home' }, missed: 'skip', enabled: true, ...patch }) as ScheduleDraft

describe('summarySentence', () => {
  test('names the machine, the next run, and what an offline machine means', () => {
    const fedora = draft({ machine: { kind: 'fixed', machine_id: 'm1', name: 'fedora' } })
    expect(summarySentence({ draft: fedora, machine: 'fedora', next: tomorrowNine, now })).toBe(`Runs every weekday at ${nine} on fedora. Next run: tomorrow at ${nine}. If fedora is offline then, that run is skipped.`)
  })
  test('this computer follows the missed-run rule', () => {
    expect(summarySentence({ draft: draft({ missed: 'run_once' }), machine: 'this computer', next: tomorrowNine, creating: true, now })).toContain('First run: tomorrow')
    expect(summarySentence({ draft: draft({ missed: 'run_once' }), machine: 'this computer', now })).toContain('it runs once when it’s back')
    expect(summarySentence({ draft: draft(), machine: 'this computer', now })).toContain('that run is skipped')
  })
  test('any computer says which goes first; paused says so first', () => {
    expect(summarySentence({ draft: draft({ machine: { kind: 'any' } }), machine: 'this computer', projectName: 'acme-web', now })).toContain('on any computer that’s online. This computer goes first, else another online computer that has acme-web.')
    expect(summarySentence({ draft: draft({ enabled: false }), machine: 'this computer', next: tomorrowNine, now })).toMatch(/^Paused\. Once resumed, it runs every weekday/)
  })
  test('a one-time schedule says its date once', () => {
    const once = draft({ timing: { kind: 'once', at: tomorrowNine } })
    const sentence = summarySentence({ draft: once, machine: 'this computer', next: tomorrowNine, now })
    expect(sentence).toContain(`at ${nine} on this computer.`)
    expect(sentence.match(new RegExp(nine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(1)
    expect(sentence).not.toContain('Next run')
  })
})

describe('timing words', () => {
  test('presets keep "certain days" apart from weekdays', () => {
    expect(presetOf(weekdays)).toBe('weekdays')
    expect(presetOf({ kind: 'weekly', days: [1, 3], time: '18:00' })).toBe('days')
    expect(timingPhrase({ kind: 'weekly', days: [5, 1], time: '18:00' })).toBe(`every Monday and Friday at ${six}`)
    expect(timingPhrase({ kind: 'every_hours', hours: 1, from: '' })).toBe('every hour')
  })
  test('the list line puts a failed last run and a pause before the timing', () => {
    const base = { ...draft(), name: 'x', prompt: 'x', project_id: 'p', provider: { kind: 'claude-code', instance: 'default' }, time_zone: '', thread_policy: 'new_each', id: 's', created_at: '', updated_at: '' } as unknown as Schedule
    expect(listLine({ ...base, machine: { kind: 'fixed', machine_id: 'm1', name: 'old name' } }, 'fedora').text).toBe(`Weekdays at ${nine} · fedora`)
    expect(listLine({ ...base, enabled: false }).text).toBe('Paused')
    expect(listLine({ ...base, last_run: { outcome: 'failed' } as Schedule['last_run'] })).toEqual({ text: 'Last run didn’t start', tone: 'danger' })
    // A run whose turn failed has a thread to open; one that never started has none.
    expect(listLine({ ...base, last_run: { outcome: 'failed', thread_id: 't' } as Schedule['last_run'] })).toEqual({ text: 'Last run failed', tone: 'danger' })
  })
})
