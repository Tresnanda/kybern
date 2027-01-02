import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { COORDINATOR_SETTINGS_COPY } from '../../../../packages/kybern-client/src/coordinatorSettings.ts'
import { ROTATION_COPY } from '../../../../packages/kybern-client/src/rotation.ts'
import { findSettings, SETTINGS_INDEX } from './searchIndex.ts'

test('every setting search lists is the title of a row or section, or a button', () => {
  const pages = readdirSync(import.meta.dir).filter((file) => file.endsWith('.tsx') && !file.includes('fixture')).map((file) => readFileSync(path.join(import.meta.dir, file), 'utf8')).join('\n')
  const shared: string[] = [...Object.values(COORDINATOR_SETTINGS_COPY), ...Object.values(ROTATION_COPY)].filter((value) => typeof value === 'string')
  const missing = SETTINGS_INDEX.map((entry) => entry.title).filter((title) => !pages.includes(`title="${title}"`) && !pages.includes(`title: '${title}'`) && !pages.includes(`>${title}</Button>`) && !shared.includes(title))
  expect(missing).toEqual([])
})

test('a word finds the setting itself, the closest title first', () => {
  const worktree = findSettings('worktree')
  expect(worktree.found.map((entry) => entry.title)).toContain('Use a worktree for new threads')
  expect(findSettings('deleg').best?.title).toBe('Delegation depth')
  // Other names, in any order.
  expect(findSettings('disk target').best?.title).toBe('Clean build output when archiving')
  expect(findSettings('w').found).toEqual([])
  expect(findSettings('zzz')).toEqual({ found: [], best: null })
})
