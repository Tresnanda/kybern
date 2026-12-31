// "Continue on another machine…": pick the machine, and the thread goes there with its conversation and its work. Nothing else
// is asked: the other machine writes the hand-off itself (`threads.move_to_machine`), and the window follows (`follow.ts`).
import { useEffect, useState } from 'react'
import { moveParams, moveQueuedText } from '../../../../packages/kybern-client/src/continueOn.ts'
import { agentLine, defaultAgent, machineChoiceDetail, noAgentWarning, targetModel } from '../../../../packages/kybern-client/src/machineAgents.ts'
import { loadMachineLists, useComposer } from '../composer/store.ts'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Hint } from '../kit/Dialog.tsx'
import { Button } from '../kit/Button.tsx'
import { useMachineAgents } from '../machines/agents.ts'
import { MachineChoice, MachineChoices } from '../machines/MachineChoices.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { toast } from '../shell/toasts.tsx'
import { providerLabel } from '../sidebar/model.ts'
import { callThread, getState, useApp } from '../state.ts'
import { ProvisionLine, useSheetTargets, useTargetFolder } from './targetParts.tsx'

export function MoveSheet({ threadId, machineId, close }: { threadId: string; machineId?: string; close: () => void }) {
  const thread = useApp((s) => s.threads.find((item) => item.id === threadId && item.machineId === machineId))
  const targets = useSheetTargets(thread)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const target = targets.find((item) => item.machineId === picked) ?? targets.find((item) => item.online && !item.missing) ?? targets.find((item) => item.online) ?? targets[0]
  const folder = useTargetFolder(thread, target)
  // The thread keeps its agent and model where the machine has them; the sheet speaks up only when it can't.
  const agents = useMachineAgents(target?.machineId)
  const own = thread?.provider.kind ?? null
  const agent = agents ? defaultAgent(agents, own) : null
  const instead = agents?.find((item) => item.kind === agent && item.kind !== own)
  const warning = agents && target ? noAgentWarning(agents, target.machineName) : null
  const none = !!agents && !agents.some((item) => item.available)
  const lists = useComposer((d) => (target ? d.remote[target.machineId] : undefined))
  useEffect(() => { if (target?.online) void loadMachineLists(target.machineId, false, target.projectId) }, [target?.machineId, target?.online, target?.projectId])
  const move = async () => {
    if (!target || !thread || none || !folder.ready) return
    setBusy(true); setError('')
    try {
      const catalog = lists?.providers.find((item) => item.kind === agent)?.models ?? []
      const choice = targetModel(catalog, agent, { kind: thread.provider.kind, model: thread.model ?? null, effort: thread.effort ?? null }, null)
      const result = await callThread(threadId, 'threads.move_to_machine', { ...moveParams(threadId, target, { note: '' }, '', null, agent, choice), ...folder.params }, machineId)
      // An open thread says it above its composer.
      if (getState().selectedId !== threadId) toast.success(moveQueuedText(result.target_name, target.online))
      close()
    } catch (e) { setError(problemSentence(e, { action: 'move the thread' })); setBusy(false) }
  }
  const dismiss = () => { if (!busy) close() }
  return <Dialog busy={busy} onClose={dismiss} width={440} testId="move-sheet">
    <DialogHeader title="Continue on another machine" description="The thread moves with its conversation and all its changes, committed or not." onClose={dismiss} />
    <DialogBody footer scroll>
      {targets.length === 0
        ? <Hint>No other machine is in your network yet.</Hint>
        : <MachineChoices label="Machine">
          {targets.map((item) => <MachineChoice key={item.machineId} testId={`move-machine-${item.machineId}`} machineId={item.machineId} name={item.machineName} online={item.online} checked={target?.machineId === item.machineId} disabled={busy}
            detail={!item.online ? machineChoiceDetail(false, null) : item.missing ? 'Without this project' : undefined} onSelect={() => setPicked(item.machineId)} />)}
        </MachineChoices>}
      {target?.missing && <ProvisionLine target={target} folder={folder} busy={busy} then="the thread moves there" />}
      {warning ? <ErrorText testId="move-agent-warning">{warning}</ErrorText>
        : instead && target && own ? <Hint>{`${agentLine(agents!.find((item) => item.kind === own) ?? { kind: own, label: providerLabel(own), available: false, signedIn: null }, target.machineName)}, so it continues with ${instead.label}.`}</Hint> : null}
      {error && <ErrorText testId="move-error">{error}</ErrorText>}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
      <Button size="lg" variant="primary" testId="move-confirm" busy={busy} disabled={!target || none || !folder.ready} onClick={() => void move()}>{target ? `Move to ${target.machineName}` : 'Move'}</Button>
    </DialogFooter>
  </Dialog>
}
