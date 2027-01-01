// The cards about phones that an agent brings up: one yes or no each. The daemon keeps the answer to the first for every machine.
import { isPhonesQuestion, phoneSandboxAnswers, phoneSandboxCardInput, phoneSandboxMeta, phoneSandboxTitle, PHONES_ANSWERS, PHONES_QUESTION } from '../../../../packages/kybern-client/src/phoneCards.ts'
import type { ApprovalDecision, ApprovalRequest } from '../../../../packages/kybern-client/src/types.ts'
import type { CardModel, RowSpec } from './model.ts'

const row = (id: RowSpec['id'], label: string, decision: ApprovalDecision['decision'] & ('allow_once' | 'allow_always' | 'deny')): RowSpec => ({ id, label: [{ text: label }], action: { kind: 'decide', decision: { decision } } })

export function phoneCard(approval: ApprovalRequest, agent: string): CardModel | null {
  if (isPhonesQuestion(approval)) return {
    kind: 'phones', glyph: 'phone', agent, well: null, title: PHONES_QUESTION,
    rows: [row('always', PHONES_ANSWERS.allow, 'allow_always'), row('decline', PHONES_ANSWERS.deny, 'deny')],
  }
  const sandbox = phoneSandboxCardInput(approval)
  const answers = sandbox && phoneSandboxAnswers(sandbox)
  return sandbox && answers && {
    kind: 'phones', glyph: 'phone', service: sandbox.service, agent, well: null, title: phoneSandboxTitle(sandbox), meta: phoneSandboxMeta(sandbox),
    rows: [row('once', answers.start, 'allow_once'), row('decline', answers.deny, 'deny')],
  }
}
