// What "Update all" includes, what it leaves out and why, and what it says before it starts.
import { describe, expect, test } from 'bun:test'
import type { DaemonUpdate, HarnessUpdate, ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { AGENTS_TOO_OLD, agentLines, APP_ROW, behindOn, checkResult, consequences, contents, planUpdates, UPDATE_THERE, type FleetMachine, type PlanInput } from './plan.ts'

const newer = (kind: ProviderKind, latest: string, patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
  ({ kind, status: 'current', message: '', version: '1.0.0', checked_at: null, latest_version: latest, update_available: true, ...patch })
const machine = (id: string, patch: Partial<FleetMachine> = {}): FleetMachine =>
  ({ id, name: id, hosted: false, online: true, paused: false, version: '0.36.0', track: 'stable', records: [], autoAgents: false, ...patch })
const here = (patch: Partial<FleetMachine> = {}) => machine('Laptop', { hosted: true, ...patch })
const input = (machines: FleetMachine[], patch: Partial<PlanInput> = {}): PlanInput =>
  ({ machines, releases: { stable: null, dev: null }, app: null, dismissed: {}, scope: 'everything', ...patch })
const said = (status: DaemonUpdate['status'], message: string): DaemonUpdate => ({ status, message, current_version: '0.35.0', latest_version: null, checked_at: null })

describe('what is behind', () => {
  test('a machine behind another one, and one behind the feed', () => {
    const fleet = [here(), machine('Studio', { version: '0.35.0' }), machine('Server')]
    expect(planUpdates(input(fleet)).machines.map((m) => [m.name, m.kybern])).toEqual([['Studio', '0.36.0']])
    expect(planUpdates(input(fleet, { releases: { stable: '0.37.0', dev: null } })).machines.map((m) => [m.name, m.kybern])).toEqual([['Studio', '0.37.0'], ['Server', '0.37.0']])
  })

  test('each machine keeps to its own track', () => {
    const fleet = [here({ version: '0.37.0-dev.2', track: 'dev' }), machine('Stable'), machine('Dev', { version: '0.37.0-dev.1', track: 'dev' }), machine('Old', { version: '0.37.0-dev.1', track: null })]
    // A Dev build elsewhere does not make a Stable machine behind, or it would be offered an update it never takes.
    expect(planUpdates(input(fleet)).machines.map((m) => [m.name, m.kybern])).toEqual([['Dev', '0.37.0-dev.2'], ['Old', '0.37.0-dev.2']])
    expect(behindOn(fleet[1]!, { machines: fleet, releases: { stable: '0.36.1', dev: '0.37.0-dev.2' }, app: null })).toBe('0.36.1')
  })

  test('versions compare by number, and an odd one is never behind', () => {
    const behind = (version: string | null, newest: string) => behindOn(machine('Studio', { version, track: 'dev' }), { machines: [], releases: { stable: newest, dev: null }, app: null }) !== null
    for (const [version, newest] of [['0.18.2', '0.19.0'], ['0.9.0', '0.19.0'], ['0.19.0-rc1', '0.19.0'], ['0.36.0-dev.7', '0.36.0-dev.8']] as const) expect(behind(version, newest)).toBe(true)
    for (const [version, newest] of [['0.19.0', '0.19.0'], ['0.20.0', '0.19.0'], ['0.36.0-dev.8', '0.36.0-dev.8'], [null, '0.19.0'], ['dev', '0.19.0']] as const) expect(behind(version, newest)).toBe(false)
  })

  test('this computer follows its app, first in the list, and never another machine', () => {
    const fleet = [machine('Studio', { version: '0.35.0' }), here({ version: '0.35.0' })]
    expect(planUpdates(input(fleet, { releases: { stable: '0.36.0', dev: null } })).machines.map((m) => m.name)).toEqual(['Studio'])
    expect(planUpdates(input(fleet, { app: { version: '0.36.0', manual: false } })).machines.map((m) => [m.name, m.kybern])).toEqual([['Laptop', '0.36.0'], ['Studio', '0.36.0']])
  })

  test('the app has a row of its own when the window is at another machine', () => {
    const plan = planUpdates(input([machine('Server')], { app: { version: '0.36.0', manual: false } }))
    expect(plan.machines.map((m) => [m.id, m.hosted])).toEqual([[APP_ROW, true]])
  })

  test('agents that update on their own or whose version was skipped are not offered, except where all agents are asked for', () => {
    const fleet = [here({ records: [newer('codex', '0.170.0'), newer('claude-code', '2.1.400')] }), machine('Auto', { records: [newer('codex', '0.170.0')], autoAgents: true })]
    const plan = planUpdates(input(fleet, { dismissed: { codex: '0.170.0' } }))
    expect(plan.machines.map((m) => [m.name, contents(m)])).toEqual([['Laptop', 'Claude Code']])
    const agents = planUpdates(input(fleet, { dismissed: { codex: '0.170.0' }, scope: 'agents' }))
    expect(agentLines(agents)).toEqual(['Laptop: Codex, Claude Code', 'Auto: Codex'])
  })

  test('an agent whose updater cannot run there is not offered again and again', () => {
    expect(planUpdates(input([here({ records: [newer('codex', '0.170.0', { status: 'unsupported' })] })])).machines).toEqual([])
  })

  test('each scope updates only its own', () => {
    const fleet = [here(), machine('Studio', { version: '0.35.0', records: [newer('codex', '0.170.0')] })]
    expect(contents(planUpdates(input(fleet)).machines[0]!)).toBe('Kybern and Codex')
    expect(contents(planUpdates(input(fleet, { scope: 'kybern' })).machines[0]!)).toBe('Kybern')
    expect(contents({ ...planUpdates(input(fleet)).machines[0]!, agents: [{ kind: 'codex', version: '1' }, { kind: 'claude-code', version: '1' }] })).toBe('Kybern and 2 agents')
    expect(contents(planUpdates(input(fleet, { scope: 'agents' })).machines[0]!)).toBe('Codex')
  })
})

describe('what is skipped', () => {
  const reasons = (input: PlanInput) => planUpdates(input).skipped.map((m) => [m.name, m.reason])

  test('offline and paused machines are named, whatever they last ran', () => {
    expect(reasons(input([here(), machine('Away', { online: false }), machine('Paused', { paused: true, online: false })]))).toEqual([['Away', 'Offline'], ['Paused', 'Paused']])
  })

  test('a machine that said it cannot replace itself gives its reason in plain words, and still updates its agents', () => {
    const fleet = [here(),
      machine('Deb', { version: '0.35.0', update: said('unsupported', 'Needs an update — download kybern_0.36.0.deb from the release page, then run sudo apt install ./kybern_0.36.0.deb'), records: [newer('codex', '0.170.0')] }),
      machine('Before', { version: '0.18.0', update: said('unsupported', 'Updates with the app') }),
      machine('Dev box', { version: '0.35.0', update: said('unsupported', 'Development build; rebuild it instead.') }),
      // Said about a check; asked to update, the app there does it.
      machine('App', { version: '0.35.0', update: said('unsupported', 'Managed by the Kybern desktop app on this machine; updating the app updates it.') })]
    expect(reasons(input(fleet))).toEqual([['Deb', 'Install the new package on that machine'], ['Before', UPDATE_THERE], ['Dev box', 'Development build; rebuild it instead.']])
    expect(planUpdates(input(fleet)).machines.map((m) => [m.name, contents(m)])).toEqual([['Deb', 'Codex'], ['App', 'Kybern']])
  })

  test('this computer’s own package is downloaded by hand', () => {
    const plan = planUpdates(input([here()], { app: { version: '0.37.0', manual: true } }))
    expect(plan).toEqual({ machines: [], skipped: [{ id: 'Laptop', name: 'Laptop', reason: 'Download the new package for this computer' }] })
  })

  test('a Kybern too old for agent updates says so, unless this run updates it', () => {
    const fleet = [here(), machine('Old', { agentsUnknown: true, records: null })]
    expect(reasons(input(fleet))).toEqual([['Old', AGENTS_TOO_OLD]])
    expect(reasons(input(fleet, { scope: 'kybern' }))).toEqual([])
    expect(reasons(input([here(), machine('Old', { version: '0.30.0', agentsUnknown: true, records: null })]))).toEqual([])
  })
})

describe('what it says', () => {
  test('threads finish first; terminals close only where Kybern restarts', () => {
    const plan = (studio: Partial<FleetMachine>) => planUpdates(input([here(), machine('Studio', { records: [newer('codex', '0.170.0')], ...studio })]))
    expect(consequences(plan({}))).toBeNull()
    expect(consequences(plan({ activity: { threads: 2, terminals: 3 } }))).toBe('Running threads finish first.')
    expect(consequences(plan({ version: '0.35.0', activity: { threads: 2, terminals: 3 } }))).toBe('Running threads finish first. 3 open terminals will close.')
    expect(consequences(plan({ version: '0.35.0', activity: { threads: 0, terminals: 1 } }))).toBe('1 open terminal will close.')
  })

  test('a check says what it found and whom it could not ask', () => {
    const at = (version: string, online = true) => planUpdates(input([here(), machine('Studio', { version, online })], { scope: 'kybern' }))
    expect(checkResult(at('0.36.0'), 'kybern')).toEqual({ title: 'Every machine has the newest Kybern', found: false })
    expect(checkResult(at('0.35.0'), 'kybern')).toEqual({ title: 'Kybern can update on 1 machine', found: true })
    expect(checkResult(at('0.36.0', false), 'kybern')).toEqual({ title: 'No updates on the machines that answered', description: 'Studio: offline', found: false })
    expect(checkResult(planUpdates(input([here()], { scope: 'agents' })), 'agents', [{ id: 'x', name: 'Old', reason: 'Looks once a day' }])).toEqual({ title: 'No updates on the machines that answered', description: 'Old: looks once a day', found: false })
  })
})
