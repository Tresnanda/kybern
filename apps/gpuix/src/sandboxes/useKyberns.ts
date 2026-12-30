// "Use Kybern's sign-in", on a reply that stopped because the agent's sign-in at the sandbox service had ended: from now on that
// agent uses the one Kybern keeps, on the machine the thread belongs to, and the message goes again.
import type { ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { toastProblem } from '../problems/toast.ts'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import { machineOfThreadId, requireThreadClient } from '../state.ts'
import { refreshSandboxes } from './store.ts'

export async function useKybernsSignIn(agent: ProviderKind, threadId: string | undefined, again: (() => void) | undefined) {
  try {
    await requireThreadClient(threadId).call('sandbox.sign_ins.prefer', { agent, prefer: 'kybern' })
  } catch (error) { return toastProblem(error, { action: `use Kybern’s ${PROVIDER_LABEL[agent] ?? agent} sign-in` }) }
  again?.()
  void refreshSandboxes(false, threadId ? machineOfThreadId(threadId) : undefined)
}
