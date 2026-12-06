import { expect, test } from 'bun:test'
import type { ProvisionPlan, ProvisionStatus } from '../../../../packages/kybern-client/src/types.ts'
import { SetupAttempts, type SetupAttempt } from './setupAttempts.ts'

test('a finished setup is forgotten so a machine whose copy was removed can be set up again; unfinished ones are kept', () => {
  const attempts = new SetupAttempts()
  const attempt = (phase: string): SetupAttempt => ({ request: { project_id: 'p', machine: 'pc', operation_id: phase }, plan: {} as ProvisionPlan, status: { operation_id: phase, phase } as ProvisionStatus, error: '' })
  attempts.remember('done', attempt('done'))
  attempts.remember('queued', attempt('queued'))
  attempts.remember('failed', attempt('failed'))
  for (const key of ['done', 'queued', 'failed', 'unknown']) attempts.forgetFinished(key)
  expect(attempts.get('done')).toBeUndefined()
  expect(attempts.get('queued')?.status?.phase).toBe('queued')
  expect(attempts.get('failed')?.status?.phase).toBe('failed')
})
