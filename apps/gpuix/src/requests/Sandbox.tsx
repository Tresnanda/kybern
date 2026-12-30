// The two cards a project's first sandbox asks with: which env files may be copied to the service (their names, never what is
// in them), and the setup steps the agent worked out. Closed forms like the project card (`Provision.tsx`), asked once.
import { useState, type ReactNode } from 'react'
import type { ApprovalDecision, ApprovalRequest, SandboxEnvCardInput, SandboxSetupCardInput } from '../../../../packages/kybern-client/src/types.ts'
import { defaultEnvFiles } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { Button } from '../kit/Button.tsx'
import { N } from '../nav/glyphs.ts'
import { EnvFileList } from '../provision/parts.tsx'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { respondApproval } from '../transcript/store.ts'
import { FONT_MONO } from '../theme.ts'
import { Label } from '../ui.tsx'
import { CardShell, Hints, RequestBody, RequestHeader, useCardTokens, Well } from './Card.tsx'
import { keyboardAnswer } from './Panel.tsx'

type Response = Extract<ApprovalDecision, { decision: 'submit' }>['response']

function useAnswer(approval: ApprovalRequest) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const answer = async (response: Response | null) => {
    if (busy) return
    setBusy(true); setError('')
    try { await respondApproval(approval.id, response ? { decision: 'submit', response } : { decision: 'deny' }) }
    catch { setError('Unable to send your answer. Check the connection and try again.'); setBusy(false) }
  }
  return { busy, error, answer }
}

const badge = (count: number) => (count > 1 ? `1 of ${count}` : undefined)

export function SandboxEnvPanel({ approval, input, count }: { approval: ApprovalRequest; input: SandboxEnvCardInput; count: number }) {
  const { busy, error, answer } = useAnswer(approval)
  // Only the files a project normally runs with start ticked, whatever an older daemon marked: Return never sends secrets
  // nobody chose. The ticks alone say what is copied; with none, "Don't copy" is the answer Return gives.
  const [files, setFiles] = useState<string[]>(() => defaultEnvFiles(input))
  const none = files.length === 0
  return <CardShell testId="sandbox-env-panel" stealFocus={false}>
    <RequestHeader glyph={N.sandboxes} title={`Copy env files to ${input.service_name}?`} badge={badge(count)} meta={"Agents in the sandbox can read them."} tileMark={<ServiceTile service={input.service} size={20} />} />
    <RequestBody style={{ gap: 12, marginTop: 12 }}>
      <EnvFileList testId="sandbox-env" plan={input} selected={files} onChange={setFiles} disabled={busy} hint={null} />
    </RequestBody>
    <Hints error={error} left={null} right={<Buttons>
      {none
        ? <Button variant="primary" size="sm" onKeyboard={keyboardAnswer} kbd="↵" testId="sandbox-env-decline" busy={busy} onClick={() => void answer(null)}>Don’t copy</Button>
        : <>
          <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="sandbox-env-decline" disabled={busy} onClick={() => void answer(null)}>Don’t copy</Button>
          <Button variant="primary" size="sm" onKeyboard={keyboardAnswer} kbd="↵" testId="sandbox-env-approve" busy={busy} onClick={() => void answer({ env_files: files })}>Copy</Button>
        </>}
    </Buttons>} />
  </CardShell>
}

export function SandboxSetupPanel({ approval, input, count }: { approval: ApprovalRequest; input: SandboxSetupCardInput; count: number }) {
  const k = useCardTokens()
  const { busy, error, answer } = useAnswer(approval)
  return <CardShell testId="sandbox-setup-panel" stealFocus={false}>
    <RequestHeader glyph={N.sandboxes} title={`Set up every sandbox for ${input.project_name} like this?`} badge={badge(count)} />
    <RequestBody style={{ gap: 12, marginTop: 12 }}>
      <Well style={{ paddingTop: 10, paddingBottom: 10, paddingLeft: 12, paddingRight: 12 }}>
        <div testId="sandbox-setup-steps" style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 260, overflowY: 'scroll' }}>
          {input.steps.map((step, i) => <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <Label color={k.t.textTertiary} size={13} lineHeight={18} style={{ width: 16, flexShrink: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } as never}>{String(i + 1)}</Label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
              <Label color={k.t.text} size={13} lineHeight={18} weight={500}>{step.name}</Label>
              <Label color={k.t.textSecondary} size={12.5} lineHeight={18} font={FONT_MONO}>{step.run}</Label>
            </div>
          </div>)}
        </div>
      </Well>
    </RequestBody>
    <Hints error={error} left={null} right={<Buttons>
      <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="sandbox-setup-decline" disabled={busy} onClick={() => void answer(null)}>Skip setup</Button>
      <Button variant="primary" size="sm" onKeyboard={keyboardAnswer} kbd="↵" testId="sandbox-setup-approve" busy={busy} onClick={() => void answer({ steps: input.steps.map(({ name, run }) => ({ name, run })) })}>Use these steps</Button>
    </Buttons>} />
  </CardShell>
}

const Buttons = ({ children }: { children: ReactNode }) => <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{children}</div>
