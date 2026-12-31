import { describe, expect, test } from 'bun:test'
import { SANDBOX_GROUPS_FEATURE, SANDBOXES_FEATURE } from '../../../../packages/kybern-client/src/types.ts'
import { choiceFor, groupCreateParams } from '../groups/tray.ts'
import { fitsSandbox, sandboxRequest } from './choice.ts'

describe('which projects a sandbox can hold', () => {
  const single = { is_git: true, kind: 'single' as const }
  // The folder of a group is often no repository itself.
  const group = { is_git: false, kind: 'group' as const }

  test('one repository always, a group where the daemon can take one', () => {
    expect(fitsSandbox(single, [SANDBOXES_FEATURE])).toBe(true)
    expect(fitsSandbox(group, [SANDBOXES_FEATURE])).toBe(false)
    expect(fitsSandbox({ ...group, is_git: true }, undefined)).toBe(false)
    expect(fitsSandbox(group, [SANDBOXES_FEATURE, SANDBOX_GROUPS_FEATURE])).toBe(true)
    expect(fitsSandbox({ is_git: false, kind: 'single' }, [SANDBOX_GROUPS_FEATURE])).toBe(false)
    expect(fitsSandbox(undefined, [SANDBOX_GROUPS_FEATURE])).toBe(false)
  })

  test('a group goes with every repository, also those a worktree left out, and with the chosen branches', () => {
    const project = { members: ['api', 'web'].map((path) => ({ path, name: path, status: 'ok' as const })) }
    const choice = { ...choiceFor(null, 'acme'), members: ['web'], baseBranches: { api: 'next' } }
    expect(groupCreateParams(project, choice, false)).toEqual({ base_branches: { api: 'next' } })
  })
})

describe('what threads.create is asked for', () => {
  test('a new sandbox only when the person chose one, never together with one that is there', () => {
    expect(sandboxRequest({ service: 'boat', size: 'm' })).toEqual({ service: 'boat', size: 'm' })
    expect(sandboxRequest({ service: 'boat', size: 'm', fresh: true })).toEqual({ service: 'boat', size: 'm', new: true })
    expect(sandboxRequest({ service: 'boat', boxId: 'one', fresh: true })).toEqual({ service: 'boat', box_id: 'one' })
  })
  test('another system than the standard one, for a new sandbox only', () => {
    expect(sandboxRequest({ service: 'instabox', size: 'm', system: 'omarchy' })).toEqual({ service: 'instabox', size: 'm', system: 'omarchy' })
    expect(sandboxRequest({ service: 'instabox', system: 'standard' })).toEqual({ service: 'instabox' })
    expect(sandboxRequest({ service: 'instabox', boxId: 'one', system: 'omarchy' })).toEqual({ service: 'instabox', box_id: 'one' })
  })
})
