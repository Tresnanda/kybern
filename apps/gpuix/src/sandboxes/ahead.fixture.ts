// Sandboxes made before a thread needs them, on the made-up daemon. `SANDBOX_AHEAD=making|ready|failed` starts with one for
// acme-web at instabox; `SANDBOX_CREATE=limit` refuses a new one, `system` one more with Android, and one that is made is ready after `SANDBOX_MAKES` ms (1500).
import { writeFileSync } from 'node:fs'
import { addedIphone } from '../remote/remote.iphone.fixture.ts'
import type { Problem, SandboxAhead, SandboxListItem } from '../../../../packages/kybern-client/src/types.ts'

const START = process.env.SANDBOX_AHEAD as SandboxAhead['stage'] | undefined
const FAILED: Problem = { kind: 'internal', subject: 'sandbox_setup_failed', title: 'The setup step “Install” failed', hint: 'Change the project\'s setup steps, or try again.', detail: 'npm ERR! code E401\nnpm ERR! Unable to authenticate' }
const NAMES: Record<string, string> = { web: 'acme-web', api: 'acme-api', repos: 'acme-repos' }
const made = (box_id: string, stage: SandboxAhead['stage'], more: Partial<SandboxAhead> = {}): SandboxAhead => ({
  box_id, project_id: 'web', service: 'instabox', name: 'acme-web-3', size: '4x8', state: stage === 'making' ? 'starting' : 'asleep', stage, since: new Date().toISOString(), threads: 0, ...(stage === 'failed' ? { problem: FAILED } : {}), ...more,
})
let boxes = START ? [made('ahead', START)] : []

/** As `sandboxes.list` has them. */
export const listAhead = (sized: (service: string, size: string | undefined) => object): SandboxListItem[] => boxes.map((box) => ({
  box_id: box.box_id, name: box.name, service: box.service, project_id: box.project_id, project_name: NAMES[box.project_id] ?? box.project_id, ahead: true, ...(box.problem ? { problem: box.problem } : {}), ...(box.system ? { system: box.system } : {}),
  state: box.stage === 'making' ? 'starting' : box.stage === 'failed' ? 'failed' : 'asleep', ...sized(box.service, box.size), used_by: [], cost: { running_seconds: 0, amounts: [], at_least: false }, created_at: box.since,
}))

export function aheadHandlers(p: Record<string, any>, notify: (method: string, params: unknown) => void, refuse: (code: number, message: string, data: Record<string, unknown>) => Error, env: { asks: () => boolean }): Record<string, () => unknown> {
  const change = (box: SandboxAhead) => { boxes = boxes.map((one) => (one.box_id === box.box_id ? box : one)); notify('sandboxes.ahead.changed', box); notify('sandboxes.changed', {}); return box }
  const make = (box: SandboxAhead) => {
    setTimeout(() => { const now = boxes.find((one) => one.box_id === box.box_id); if (now) change(made(now.box_id, 'ready', { ...now, stage: 'ready', state: 'asleep' })) }, Number(process.env.SANDBOX_MAKES ?? 1500))
    return box
  }
  return {
    'sandboxes.ahead': () => ({ sandboxes: boxes }),
    'sandboxes.create': () => {
      if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, JSON.stringify(p))
      if (process.env.SANDBOX_CREATE === 'limit') throw refuse(-32010, 'at the limit', { kind: 'permission', subject: 'sandbox_monthly_limit', title: 'Sandboxes reached your monthly limit', hint: 'Raise the limit of $5 in Settings → Sandboxes, then try again.', action: { id: 'sandbox_settings', label: 'Open Settings' } })
      if (process.env.SANDBOX_CREATE === 'system') throw refuse(-32010, 'template_limit', { kind: 'permission', subject: 'sandbox_plan_limit', title: 'instabox allows no more Android sandboxes', hint: 'Delete one you don\'t need, or choose another system.', detail: '403 template_limit' })
      if (env.asks()) throw refuse(-32010, 'nobody decided', { kind: 'permission', subject: 'sandbox_env_files', title: 'Choose which env files may go to instabox' })
      const box = made(`made-${boxes.length + 1}`, 'making', { project_id: p.project_id, service: p.service, size: p.size, ...(p.system ? { system: p.system } : {}), name: `${NAMES[p.project_id]}-8` })
      boxes = [box, ...boxes]
      if (p.system === 'iphone') addedIphone(box.box_id)
      return make(change(box))
    },
    'sandboxes.retry': () => { const { problem: _was, ...box } = boxes.find((one) => one.box_id === p.box_id)!; return make(change({ ...box, stage: 'making', state: 'starting' })) },
    'sandboxes.delete': () => { const box = boxes.find((one) => one.box_id === p.box_id)!; boxes = boxes.filter((one) => one !== box); notify('sandboxes.ahead.changed', { ...box, stage: 'deleted' }); notify('sandboxes.changed', {}); return {} },
  }
}
/** `sandboxes.rename` of one of these; false when it is another sandbox. */
export function renameAhead(box_id: string, name: string): boolean {
  if (!boxes.some((one) => one.box_id === box_id)) return false
  boxes = boxes.map((one) => (one.box_id === box_id ? { ...one, name } : one))
  return true
}
