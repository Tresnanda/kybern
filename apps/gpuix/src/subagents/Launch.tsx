import { MatrixLoader } from '../MatrixLoader.tsx'
import type { Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { ProviderKind, RuntimeTask, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { delegateTitle, parseDelegateInput, parseDelegateResult } from '../../../../packages/kybern-client/src/orchestrationTools.ts'
import { childStartedAt, childEndedAt, conflictsLabel, delegationMeta, launchState, delegationState, workspaceLabel } from '../../../../packages/kybern-client/src/delegations.ts'
import { subagentSpan, subagentThreadPhase, subagentPhaseWord, subagentTypeLabel } from '../../../../packages/kybern-client/src/subagents.ts'
import { defaultOverrideText } from '../../../../packages/kybern-client/src/coordinatorSettings.ts'
import { toolLine } from '../../../../packages/kybern-client/src/toolActivity.ts'
import { useNav } from '../nav/store.ts'
import { openThread } from '../nav/history.ts'
import { Icon } from '../icons.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { T } from '../transcript/glyphs.ts'
import { Para, muted } from '../transcript/kit.tsx'
import { SubagentHover } from './Hover.tsx'
import { Elapsed } from './Elapsed.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { useState, type ReactNode } from 'react'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { fadeTo } from '../shell/motion.ts'
import { useApp, usePaneAccess } from '../state.ts'
import { summonFromRow, summonedByTap, useWaitingSince } from '../requests/surfaced.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine, machineHub } from '../machines/index.ts'
import { placeOf } from '../machines/ThreadMachine.tsx'
import { placeMachine, placeSentence, placeService } from '../../../../packages/kybern-client/src/threadPlace.ts'
import { sandboxSentence } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { useAccountNames } from '../accounts/store.ts'
import { otherAccountName } from '../accounts/unified.ts'
export function LaunchMember({ block, thread, task, delegated = false, grouped = false }: { block: Block; thread?: Thread & { machineId?: string }; task?: RuntimeTask; delegated?: boolean; grouped?: boolean }) {
  const t = useTheme(), catalog = useNav(s => s.providers)
  const call = block.kind === 'tool' ? block : null
  const input = call && delegated ? parseDelegateInput(call.call.input) : null
  const result = call && delegated ? parseDelegateResult(call.output) : null
  const id = thread?.id ?? result?.threadId
  const rawProvider = thread?.provider.kind ?? result?.provider ?? input?.provider
  // The child's own harness (any kind, Antigravity and Grok Build included); not known yet draws the generic mark, never Claude's.
  const provider = (rawProvider ?? '') as ProviderKind
  const title = thread?.title || task?.title || (call ? delegated ? delegateTitle(call.call.input, result) : toolLine(call.call, call.complete).detail : '') || 'Subagent'
  const known = thread?.subagent ? { phase: subagentThreadPhase(thread), word: subagentPhaseWord(thread) } : result?.status && !thread ? delegationState(result.status) : launchState(thread, { complete: call?.complete ?? true, isError: call?.isError ?? task?.status === 'failed' })
  // A delegated agent waiting on a request says so, a question as "Needs input" (the sidebar's words), even before its thread loads.
  const pending = useNav(s => delegated && id ? s.pending[id]?.own : undefined)
  const state = pending && (known.phase === 'working' || known.phase === 'waiting') ? { phase: 'waiting' as const, word: pending === 'question' ? 'Needs input' : 'Needs approval' } : known
  const info = thread?.delegation
  // Where the child runs (`threadPlace`), on the avatar: a sandbox's logo, or another machine's badge with its name after the model
  // ("Sonnet 5.5 · on Windows PC": the badge alone is only a letter). A sandbox is never "on" the machine that keeps it, and its logo
  // says it once. The workspace shows only for the child's own worktree: a shared checkout is the default and says nothing.
  // Subagent rows keep their type label.
  const ownerId = delegated ? thread?.machineId ?? result?.machine?.id : undefined
  const asked = result?.workspace ?? input?.workspace
  const place = placeOf({ sandbox: thread?.sandbox, machineId: ownerId }, info?.workspace ?? asked)
  const machineId = delegated ? placeMachine(place) : undefined
  const machineName = machineId ? machineHub().set.displayName(machineId) : undefined
  const service = delegated ? placeService(place) : undefined
  // A delegated row's line also names the child's account when it isn't the default (`DelegatedMeta`).
  const model = thread?.model ?? result?.model ?? input?.model
  const workspace = !delegated ? null : place.kind === 'sandbox' ? (service ? null : 'Sandbox') : info ? workspaceLabel(info) : asked === 'worktree' ? workspaceLabel({ workspace: asked }) : null
  const sentence = delegated ? placeSentence(place, (id) => machineHub().set.displayName(id) ?? id) : null
  const meta = delegated ? '' : [subagentTypeLabel(thread?.subagent?.agent_type), model].filter(Boolean).join(' · ')
  // Waiting on the person is not working: the clock stops when the agent began to wait.
  const waitingSince = useWaitingSince(delegated ? id : undefined)
  const waitedFrom = state.phase === 'waiting' ? waitingSince ?? (thread ? Date.parse(thread.updated_at) : null) : null
  const start = thread?.subagent ? subagentSpan(thread) : thread ? { startedAt: childStartedAt(thread), endedAt: waitedFrom ?? childEndedAt(thread) } : state.phase === 'working' ? { startedAt: Date.parse(block.at), endedAt: null } : null
  // "Needs input" brings the agent's card up in this thread; the rest of the row opens the agent's thread.
  const root = useApp((s) => s.selectedId)
  const open = id ? () => { if (!summonedByTap()) openThread(id, thread?.machineId) } : undefined
  const override = info?.default_override ? defaultOverrideText(info.default_override, catalog) : null
  if (!delegated) {
    const row = <div testId={`launch-member-${block.id}`} role="button" aria-label={`${id ? 'Open ' : ''}${title}, ${state.word}`} tabIndex={0} onClick={id ? () => openThread(id, thread?.machineId) : undefined} onKeyDown={event => { if (id && (event.key === 'enter' || event.key === 'space')) openThread(id, thread?.machineId) }} style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, height: grouped ? 32 : 40, paddingLeft: 6, paddingRight: 6, borderRadius: 8, minWidth: 0, cursor: id ? 'pointer' : 'default', hover: { backgroundColor: t.buttonSecondaryHover } }}>
      {grouped ? <SwapOnChange kind="icon" active={state.phase} style={{ width: 14, height: 14, flexShrink: 0 }}>{state.phase === 'working' ? <MatrixLoader /> : <Icon source={state.phase === 'failed' ? T.alert : T.check} size={14} color={muted(t)} />}</SwapOnChange> : <ProviderMark kind={provider} size={12} />}
      <Label color={t.text} size={13} truncate style={{ maxWidth: '55%', flexShrink: 0 }}>{title}</Label>
      <Label color={muted(t)} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>{grouped ? [subagentTypeLabel(thread?.subagent?.agent_type), thread?.subagent?.detail].filter(Boolean).join(' · ') : meta}</Label>
      {start?.startedAt && <Elapsed startedAt={start.startedAt} endedAt={start.endedAt} />}
      {!grouped && state.phase === 'working' && <MatrixLoader />}
      <Icon source={T.chevronRight} size={14} color={muted(t)} />
    </div>
    return <PinRow id={thread?.machineId ? undefined : id} title={title}>{thread?.subagent ? <SubagentHover thread={thread}>{row}</SubagentHover> : row}</PinRow>
  }
  // Avatar · title over meta · then one trailing column pinned to the card's edge: the status word over the elapsed clock, both
  // right-aligned, so every row's status lines up under the group's chevron however long its title is.
  const row = (pin: ReactNode) => <div testId={`launch-member-${block.id}`} role="button" aria-label={`${id ? 'Open ' : ''}${title}${sentence ? `. ${sentence}` : ''}, ${state.word}`} tabIndex={0} onClick={open} style={{ display: 'flex', gap: 10, alignItems: 'center', flexGrow: 1, minHeight: 44, paddingLeft: 6, paddingRight: 5, borderRadius: 8, minWidth: 0, cursor: id ? 'pointer' : 'default', hover: { backgroundColor: t.buttonSecondaryHover } }}>
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 12, backgroundColor: t.buttonSecondary, flexShrink: 0 }}>
      <ProviderMark kind={provider} size={12} />
      {machineId && <div style={{ position: 'absolute', right: -4, bottom: -3, display: 'flex' }}><MachineBadge glyph={glyphOfMachine(machineId)} size={12} name={machineName} testId={`launch-machine-${block.id}`} /></div>}
      {service && <div style={{ position: 'absolute', right: -4, bottom: -3, display: 'flex' }}><Tip label={thread?.sandbox ? sandboxSentence(thread.sandbox) : sentence ?? ''} size={12}><ServiceTile service={service} size={12} testId={`launch-sandbox-${block.id}`} /></Tip></div>}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={13} lineHeight={18} truncate>{title}</Label>
      <DelegatedMeta thread={thread} machineId={ownerId} line={(account) => delegationMeta(model, provider, catalog, workspace, machineName, account)} />
    </div>
    {!!info?.conflicts?.length && <Label color={t.red} size={11} style={{ flexShrink: 0 }}>{conflictsLabel(info.conflicts.length)}</Label>}
    {pin}
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 }}>
      <SwapOnChange active={state.word} style={{ flexShrink: 0 }}>{state.phase === 'waiting' && id && root
        ? <div testId={`launch-needs-${block.id}`} role="button" tabIndex={0} aria-label={`Answer ${title} here`} onClick={() => summonFromRow(root, id)} onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') summonFromRow(root, id) }} style={{ display: 'flex', borderRadius: 5, paddingLeft: 4, paddingRight: 4, marginRight: -4, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}>
          <Label color={t.text} size={12} lineHeight={18} weight={500}>{state.word}</Label>
        </div>
        : <Label color={state.phase === 'failed' ? t.red : state.phase === 'waiting' ? t.text : muted(t)} size={12} lineHeight={18} weight={state.phase === 'waiting' ? 500 : 400}>{state.word}</Label>}</SwapOnChange>
      {start?.startedAt && <Elapsed startedAt={start.startedAt} endedAt={start.endedAt} tabular />}
    </div>
    <Icon source={T.chevronRight} size={14} color={id ? muted(t) : 'rgba(0, 0, 0, 0)'} style={{ flexShrink: 0 }} />
  </div>
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><PinRow id={thread?.machineId ? undefined : id} title={title} inline>{row}</PinRow>{override && <Para color={muted(t)} size={11} style={{ paddingLeft: 40, paddingBottom: 6 }}>{override}</Para>}</div>
}

/** A delegated row's second line, with the account named when the child runs on one other than the agent's default. */
function DelegatedMeta({ thread, machineId, line }: { thread?: Thread; machineId?: string; line: (account: string | null) => string }) {
  const t = useTheme()
  const { groups, primaryId } = useAccountNames()
  // A child in a sandbox runs on the sandboxes' one sign-in, not one of this computer's accounts.
  const text = line(thread && !thread.sandbox ? otherAccountName(groups, machineId ?? primaryId, thread.provider) : null)
  return text ? <Label color={muted(t)} size={11} lineHeight={15} truncate>{text}</Label> : null
}

/**
 * A row with "Pin as tab" (ADE-54): the child's live transcript opens as a tab of this thread instead of replacing the page. Used
 * by launch members and the transcript's "Delegating …" row. The pin shows while the pointer is over the row or it has keyboard
 * focus (it stays reachable by Tab).
 */
export function PinRow({ id, title, children, inline = false }: { id?: string; title: string; children: ReactNode | ((pin: ReactNode) => ReactNode); inline?: boolean }) {
  const pane = usePaneAccess()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const render = (pin: ReactNode) => typeof children === 'function' ? children(pin) : children
  if (!id) return <div style={{ display: 'flex', width: '100%', minWidth: 0 }}>{render(null)}</div>
  const pin = () => openTabFromPane(pane.id, { kind: 'thread', id, title })
  const shown = hover || focused
  const button = <Tip label="Pin as tab" side="top">
    <div paintTransform={fadeTo(shown ? 1 : 0).paintTransform} style={{ display: 'flex', flexShrink: 0, ...fadeTo(shown ? 1 : 0).style }}>
      <IconButton testId={`pin-child-${id}`} size="sm" icon={N.pin} glyph={13} label={`Pin ${title} as a tab`} onClick={pin} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
    </div>
  </Tip>
  // `inline`: the row places the pin itself (before its trailing status), so rows with and without a pin end at the same edge.
  if (inline) return <div onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} style={{ display: 'flex', width: '100%', minWidth: 0 }}>{render(button)}</div>
  return <div onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} style={{ display: 'flex', alignItems: 'center', width: '100%', minWidth: 0, gap: 2 }}>
    {/* A column, so a row without its own width (the transcript's `RowLine`) stretches to the pin. */}
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>{render(null)}</div>
    {button}
  </div>
}
