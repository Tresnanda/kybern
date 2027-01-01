// The run behind "Update all": agents before Kybern, this app last, and what happens to a machine that fails, goes away or is too old.
import { describe, expect, test } from 'bun:test'
import type { HarnessUpdate, ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import type { UpdatePhase } from '../../../../packages/kybern-client/src/updateRun.ts'
import { UPDATE_THERE, type PlannedMachine } from './plan.ts'
import { advance, appDownloaded, appFailed, appView, AWAY_MS, COUNTDOWN_MS, isOver, isSettled, KEEP_MS, machineView, postponeApp, requestRefused, requestTaken, restoreRun, RESTART_MS, retryRun, runLabel, runResult, saveRun, SILENT_MS, startRun, type Command, type Run, type Seen } from './run.ts'

const planned = (name: string, patch: Partial<PlannedMachine> = {}): PlannedMachine => ({ id: name, name, hosted: false, kybern: null, agents: [], threads: 0, terminals: 0, ...patch })
const codex = [{ kind: 'codex' as const, version: '0.170.0' }]
const record = (status: HarnessUpdate['status'], kind: ProviderKind = 'codex'): HarnessUpdate => ({ kind, status, message: '', version: '1.0.0', checked_at: null })

/** A fleet someone updates: what each machine says is set by hand, and every request that leaves is written down. */
function fleet(machines: PlannedMachine[]) {
  const seen: Record<string, Seen> = Object.fromEntries(machines.map((m) => [m.id, { online: true, version: '0.35.0', records: [record('current')] }]))
  const sent: string[] = []
  const world = { idle: true, now: 0 }
  let run: Run = startRun({ machines, skipped: [] }, 'everything', 0)
  const look = (ms = 0) => {
    world.now += ms
    const next = advance(run, { ...world, seen: (id) => seen[id]! })
    run = next.run
    for (const command of next.commands) sent.push(name(command))
    return next.commands
  }
  const name = (command: Command) => ('id' in command ? `${command.type} ${command.id}` : command.type)
  return {
    sent, world, look,
    get run() { return run }, set run(next: Run) { run = next },
    machine: (id: string) => run.machines.find((m) => m.id === id)!,
    says: (id: string, patch: Partial<Seen>) => { seen[id] = { ...seen[id]!, ...patch } },
    kybern: (id: string, phase: UpdatePhase, text = '') => { seen[id] = { ...seen[id]!, kybern: { machineId: id, name: id, phase, currentVersion: '0.35.0', startedAt: 0, text } } },
    took: (id: string) => { run = requestTaken(run, id, world.now) },
    view: (id: string) => machineView(run.machines.find((m) => m.id === id)!, seen[id]!),
  }
}

describe('the order', () => {
  test('every machine starts at once, and its agents finish before its Kybern', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0', agents: codex }), planned('Server', { kybern: '0.36.0' })])
    f.look()
    expect(f.sent).toEqual(['agents Studio', 'kybern Server'])
    // Not taken yet: what the machine says is still from before the request.
    f.look(1000)
    expect(f.machine('Studio').stage).toBe('agents')
    f.says('Studio', { records: [record('waiting')] }); f.took('Studio'); f.look(1000)
    expect(f.view('Studio')).toMatchObject({ text: 'Waiting for running work', busy: true })
    f.says('Studio', { records: [record('updating')] }); f.look(1000)
    expect(f.view('Studio').text).toBe('Updating Codex…')
    expect(f.sent).toHaveLength(2)
    f.says('Studio', { records: [record('updated')] }); f.look(1000)
    f.look(1000)
    expect(f.sent).toEqual(['agents Studio', 'kybern Server', 'kybern Studio'])
  })

  test('the app waits for every machine at work, then counts down and restarts', () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0', agents: codex }), planned('Studio', { kybern: '0.36.0' })])
    f.look(); f.run = appDownloaded(f.run)
    f.took('Studio'); f.kybern('Studio', 'downloading'); f.took('Laptop'); f.look(1000)
    expect(f.run.app?.phase).toBe('ready')
    expect(appView(f.run, true, null, f.world.now)?.text).toBe('Restarts last')
    f.kybern('Studio', 'restarting'); f.look(1000)
    expect(f.run.app?.phase).toBe('countdown')
    expect(runLabel(f.run, f.world.now)).toMatchObject({ text: 'Kybern restarts in 5s', seconds: 5 })
    f.look(COUNTDOWN_MS - 1)
    expect(f.sent).not.toContain('install')
    f.look(1)
    expect(f.sent.at(-1)).toBe('install')
    f.look(1000)
    expect(f.sent.filter((name) => name === 'install')).toHaveLength(1)
  })

  test('a machine that waits for its own threads does not hold the app back', () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0' }), planned('Busy', { kybern: '0.36.0' }), planned('Agents', { agents: codex })])
    f.look(); f.run = appDownloaded(f.run)
    f.took('Busy'); f.took('Agents'); f.kybern('Busy', 'waiting', 'Waiting for “Fix login”'); f.says('Agents', { records: [record('updating')] }); f.look(1000)
    expect(f.view('Busy').text).toBe('Waiting for “Fix login”')
    expect(f.run.app?.phase).toBe('ready')
    f.says('Agents', { records: [record('waiting')] }); f.look(1000)
    expect(f.run.app?.phase).toBe('countdown')
  })

  test('work on this computer stops the countdown, and Later ends the app’s part only', () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0' }), planned('Busy', { kybern: '0.36.0' })])
    f.look(); f.took('Busy'); f.kybern('Busy', 'waiting'); f.run = appDownloaded(f.run); f.look(1000)
    f.world.idle = false; f.look(1000)
    expect(f.run.app?.phase).toBe('ready')
    f.world.idle = true; f.look(1000)
    expect(f.run.app).toMatchObject({ phase: 'countdown', restartAt: f.world.now + COUNTDOWN_MS })
    f.run = postponeApp(f.run); f.look(COUNTDOWN_MS * 2)
    expect(f.sent).not.toContain('install')
    expect(f.view('Busy').busy).toBe(true)
  })

  test('a machine that kept its old Kybern for later is not counted as updated', () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0', agents: codex }), planned('Studio', { kybern: '0.36.0' })])
    f.look(); f.took('Laptop'); f.took('Studio'); f.says('Laptop', { records: [record('updated')] }); f.says('Studio', { version: '0.36.0' })
    f.run = appDownloaded(f.run); f.look(1000); f.look(1000)
    f.run = postponeApp(f.run); f.look(1000)
    expect(isOver(f.run)).toBe(true)
    expect(runResult(f.run)).toEqual({ title: 'Updated 1 machine', failed: false })
  })

  test('a machine that got the version another way is done without being asked', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0', agents: codex })])
    f.look(); f.took('Studio'); f.says('Studio', { records: [record('updated')], version: '0.36.1' }); f.look(1000); f.look(1000)
    expect(f.sent).toEqual(['agents Studio'])
    expect(isOver(f.run)).toBe(true)
    expect(runResult(f.run)).toEqual({ title: 'Updated 1 machine', failed: false })
  })

  test('nothing newer on a machine’s own track is done, not failed', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0' })])
    f.look(); f.took('Studio'); f.kybern('Studio', 'skipped', 'Already on 0.35.0'); f.look(1000)
    expect(f.machine('Studio').stage).toBe('done')
  })
})

describe('what goes wrong', () => {
  test('a machine that drops offline while it updates agents fails after a minute, and goes on when it is back', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0', agents: codex })])
    f.look(); f.says('Studio', { records: [record('updating')] }); f.took('Studio'); f.look(1000)
    f.says('Studio', { online: false }); f.look(1000)
    expect(f.view('Studio')).toMatchObject({ text: 'Offline', busy: true })
    f.look(AWAY_MS)
    expect(f.view('Studio')).toEqual({ text: 'It went offline. It goes on when it’s back.', busy: false, failed: true })
    expect(isSettled(f.run)).toBe(true)
    f.says('Studio', { online: true, records: [record('updated')] }); f.look(1000); f.look(1000); f.look(1000)
    expect(f.sent).toEqual(['agents Studio', 'kybern Studio'])
  })

  test('going away is what a restart looks like, for ten minutes', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0' })])
    f.look(); f.took('Studio'); f.says('Studio', { online: false }); f.look(1000); f.look(AWAY_MS * 2)
    expect(f.view('Studio')).toMatchObject({ text: 'Restarting…', busy: true })
    f.look(RESTART_MS)
    expect(f.machine('Studio').stage).toBe('failed')
    f.says('Studio', { online: true, version: '0.36.0' }); f.look(1000); f.look(1000)
    expect(f.machine('Studio').stage).toBe('done')
  })

  test('an agent that failed does not stop Kybern; the machine ends as failed and a retry does only that agent', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0', agents: [...codex, { kind: 'claude-code', version: '2.1.400' }] })])
    f.look(); f.says('Studio', { records: [record('failed'), record('updated', 'claude-code')] }); f.took('Studio'); f.look(1000); f.look(1000)
    f.took('Studio'); f.says('Studio', { version: '0.36.0' }); f.look(1000)
    expect(f.view('Studio')).toEqual({ text: 'Codex didn’t install.', busy: false, failed: true })
    expect(runLabel(f.run, 0)).toMatchObject({ text: 'Studio didn’t update', failed: true, done: 0, total: 1 })
    expect(runResult(f.run)).toMatchObject({ title: 'Studio didn’t update', description: 'Codex didn’t install.', failed: true })
    f.run = retryRun(f.run, f.world.now, 'Studio')
    expect(f.look(1000)).toEqual([{ type: 'agents', id: 'Studio', kinds: ['codex'] }])
    f.says('Studio', { records: [record('updated'), record('updated', 'claude-code')] }); f.took('Studio'); f.look(1000)
    expect(isOver(f.run)).toBe(true)
  })

  test('a Kybern that failed is retried alone, and the machines that are done stay done', () => {
    const f = fleet([planned('Studio', { kybern: '0.36.0' }), planned('Server', { kybern: '0.36.0' })])
    f.look(); f.took('Studio'); f.took('Server'); f.kybern('Studio', 'failed'); f.says('Studio', { failure: 'checksum mismatch' }); f.says('Server', { version: '0.36.0' }); f.look(1000)
    expect(isSettled(f.run)).toBe(true)
    expect(isOver(f.run)).toBe(false)
    expect(runResult(f.run)).toEqual({ title: 'Studio didn’t update', description: 'Kybern didn’t install.', detail: 'Studio: checksum mismatch', failed: true })
    f.run = retryRun(f.run, f.world.now)
    expect(f.look(1000)).toEqual([{ type: 'kybern', id: 'Studio' }])
  })

  test('a machine too old for agent updates gets its Kybern; with nothing else to do it is skipped', () => {
    const f = fleet([planned('Old', { kybern: '0.36.0', agents: codex }), planned('Older', { agents: codex })])
    f.look()
    for (const id of ['Old', 'Older']) f.run = requestRefused(f.run, id, { kind: 'too_old', note: 'Its Kybern is too old.' })
    f.look(1000)
    expect(f.sent.at(-1)).toBe('kybern Old')
    expect(f.machine('Older')).toMatchObject({ stage: 'skipped', note: 'Its Kybern is too old.' })
  })

  test('a Kybern that never says anything about its update is skipped instead of spinning', () => {
    const f = fleet([planned('Old', { kybern: '0.36.0' })])
    f.look(); f.took('Old'); f.kybern('Old', 'checking'); f.look(SILENT_MS)
    expect(f.view('Old').busy).toBe(true)
    f.look(1)
    expect(f.machine('Old')).toMatchObject({ stage: 'skipped', note: UPDATE_THERE })
    expect(runResult(f.run)).toEqual({ title: 'Nothing was updated', description: `Old: ${UPDATE_THERE}`, failed: false })
  })

  test('a request that met an offline machine is sent again when it is back', () => {
    const f = fleet([planned('Studio', { agents: codex })])
    f.look(); f.run = requestRefused(f.run, 'Studio', { kind: 'offline', note: '' }); f.says('Studio', { online: false }); f.look(1000)
    expect(f.sent).toHaveLength(1)
    f.says('Studio', { online: true }); f.look(1000); f.look(1000)
    expect(f.sent).toHaveLength(2)
  })

  test('an app that did not install can be retried from the card', () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0' })])
    f.look(); f.run = appFailed(f.run, 'The download stopped.')
    expect(runLabel(f.run, 0)).toMatchObject({ text: 'Kybern didn’t update', failed: true })
    expect(retryRun(f.run, 0).app?.phase).toBe('download')
  })
})

describe('across the app’s own restart', () => {
  const midway = () => {
    const f = fleet([planned('Laptop', { hosted: true, kybern: '0.36.0' }), planned('Busy', { kybern: '0.36.0' })])
    f.look(); f.took('Busy'); f.kybern('Busy', 'waiting'); f.run = appDownloaded(f.run); f.look(1000); f.look(COUNTDOWN_MS)
    return f
  }

  test('the new app goes on with the machines that were not done, and counts itself', () => {
    const f = midway()
    const back = restoreRun(saveRun(f.run), '0.36.0', f.world.now)!
    expect(back.app).toBeNull()
    expect(back.machines).toMatchObject([{ id: 'Busy', stage: 'kybern', asked: 'yes' }])
    f.run = back; f.says('Busy', { version: '0.36.0' }); f.look(1000)
    expect(runResult(f.run)).toEqual({ title: 'Updated 2 machines', failed: false })
  })

  test('the old app coming back says so', () => {
    expect(restoreRun(saveRun(midway().run), '0.35.0', 10_000)?.app).toMatchObject({ phase: 'failed', note: 'The new version didn’t start.' })
  })

  test('an old or unreadable file is no run', () => {
    expect(restoreRun(saveRun(midway().run), '0.36.0', KEEP_MS + 10_000)).toBeNull()
    for (const saved of [null, '', '{}', '{"version":1,"run":null}', '{"version":1,"run":{"machines":4}}']) expect(restoreRun(saved, '0.36.0', 0)).toBeNull()
  })
})
