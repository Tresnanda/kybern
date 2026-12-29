// The cards about sandboxes that are a plain choice, as numbered rows like every other approval: whether agents may use sandboxes
// for a project, whether a pull request may be opened, and whether a new sandbox may start at the monthly limit. A plain no needs
// no words, so the last row answers at once.
import { PULL_REQUEST_ANSWERS, pullRequestCardInput, pullRequestTitle, SANDBOX_AGENTS_ANSWERS, sandboxAgentsAllows, sandboxAgentsCardInput, sandboxAgentsTitle } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import { allowSandboxOnce, higherSandboxLimit, raiseSandboxLimit, sandboxLimitAnswers, sandboxLimitCardInput, sandboxLimitMeta, sandboxLimitTitle } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import type { ApprovalDecision, ApprovalRequest } from '../../../../packages/kybern-client/src/types.ts'
import type { CardModel, RowSpec } from './model.ts'

const row = (id: RowSpec['id'], label: string, decision: ApprovalDecision): RowSpec => ({ id, label: [{ text: label }], action: { kind: 'decide', decision } })
const deny = row('decline', SANDBOX_AGENTS_ANSWERS.deny, { decision: 'deny' })

export function sandboxAgentCard(approval: ApprovalRequest, agent: string): CardModel | null {
  const permission = sandboxAgentsCardInput(approval)
  if (permission) {
    return {
      kind: 'grant', glyph: 'shield', service: permission.service, agent, well: null,
      title: sandboxAgentsTitle(permission), meta: sandboxAgentsAllows(permission),
      // The narrow yes comes first, as on every other card: Return must not grant the lasting one.
      rows: [row('once', SANDBOX_AGENTS_ANSWERS.once, { decision: 'allow_once' }), row('always', SANDBOX_AGENTS_ANSWERS.project, { decision: 'allow_always' }), deny],
    }
  }
  const pull = pullRequestCardInput(approval)
  if (pull) return { kind: 'pull', glyph: 'pull', agent, title: pullRequestTitle(pull), well: { kind: 'pull', pull }, rows: [row('once', PULL_REQUEST_ANSWERS.open, { decision: 'allow_once' }), row('decline', PULL_REQUEST_ANSWERS.deny, { decision: 'deny' })] }
  const limit = sandboxLimitCardInput(approval)
  if (limit) {
    const answers = sandboxLimitAnswers(limit)
    return {
      kind: 'grant', glyph: 'shield', service: limit.service, agent, well: null, noTurn: true,
      title: sandboxLimitTitle(limit), meta: sandboxLimitMeta(limit),
      rows: [row('once', answers.once, allowSandboxOnce), row('always', answers.raise, raiseSandboxLimit(higherSandboxLimit(limit.status))), deny],
    }
  }
  return null
}
