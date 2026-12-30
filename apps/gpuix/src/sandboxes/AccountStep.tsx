// Codex in a sandbox borrows a ChatGPT account this computer is already signed in to: choose which one.
import { useState } from 'react'
import type { AccountSummary, ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { RadioRow } from '../kit/RadioRow.tsx'
import { showDialog } from '../dialogs/store.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import { isCliInstance } from '../shared/lib/accounts.ts'
import { useAccounts, useAccountsFeed } from '../usage/accounts.ts'
import { close, SheetProblem, SheetStep, type SheetAction } from './sheetParts.tsx'
import { useMachineLists } from '../composer/machineTarget.ts'
import { machineName } from '../machines/ThreadMachine.tsx'
import { chooseAgentAccount, useSandboxSource, type SandboxHome } from './store.ts'

export const accountTitle = (account: Pick<AccountSummary, 'name' | 'identity' | 'provider'>) => (isCliInstance(account.provider.instance) ? account.identity?.email ?? account.name : account.name)

/** `home`: the machine whose sandboxes use the account, and whose accounts they borrow; unset for this computer. */
export function AccountStep({ agent, home, other, onDone }: { agent: ProviderKind; home?: SandboxHome; other?: SheetAction; onDone: () => void }) {
  useAccountsFeed()
  const name = PROVIDER_LABEL[agent] ?? agent
  const here = useAccounts(agent)
  const there = useMachineLists(home).accounts
  const accounts = (home ? there.filter((account) => account.provider.kind === agent) : here).filter((account) => account.status === 'signed_in' || account.status === 'unknown')
  const source = useSandboxSource(home).signIns.find((item) => item.agent === agent)?.source
  const [picked, setPicked] = useState<string | null>(source?.kind === 'account' ? source.account : null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const chosen = accounts.find((account) => account.provider.instance === picked) ?? accounts.find((account) => account.is_default) ?? accounts[0]
  const save = async () => {
    if (!chosen || busy) return
    setBusy(true); setProblem(null)
    try { await chooseAgentAccount(agent, chosen.provider.instance, home); onDone() } catch (error) { setProblem(failure(`use ${name} in sandboxes`, error)); setBusy(false) }
  }
  if (!accounts.length) return <SheetStep
    testId="sandbox-account" title={`Sign in to ${name} on ${home ? machineName(home) : 'this computer'}`} description="Sandboxes then use the same ChatGPT account." other={other}
    primary={{ label: 'Sign in…', testId: 'sandbox-account-sign-in', focus: true, onClick: () => {
      close()
      showDialog(home ? { kind: 'account', provider: agent, items: [{ id: `${home}:${agent}:new`, machineId: home, machine: machineName(home), kind: agent, method: 'sign_in' }] } : { kind: 'account', provider: agent })
    } }}
  />
  return <SheetStep
    testId="sandbox-account" title={`Choose an account for ${name}`} description="What sandboxes use counts toward its limits." other={other}
    primary={{ label: 'Use account', testId: 'sandbox-account-save', focus: true, busy, onClick: () => void save() }}
  >
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {accounts.map((account) => <RadioRow key={account.provider.instance} testId={`sandbox-account-${account.provider.instance}`} checked={account === chosen} title={accountTitle(account)} description={account.identity?.email && account.identity.email !== accountTitle(account) ? account.identity.email : undefined} onSelect={() => setPicked(account.provider.instance)} />)}
    </div>
    {problem && <SheetProblem problem={problem} testId="sandbox-account-problem" />}
  </SheetStep>
}
