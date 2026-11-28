// Settings › Agent providers › ACP agents (#297 item 7). Agents that speak the Agent Client Protocol, on the connected machine:
// the ones added (each an account of the `acp` harness), what each can and can't do, its keys, and the ACP registry to add more.
// The daemon installs at the registry's exact version and never updates by itself; a newer version is offered here.
import { useState } from 'react'
import { ACP_AGENTS_FEATURE, type AcpAgentSummary, type AcpRegistryAgent, type Problem, type TerminalInfo } from '../../../../packages/kybern-client/src/types.ts'
import { describe } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireClient } from '../state.ts'
import { loadProviders } from '../nav/live.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Screen as TerminalScreen } from '../terminal/Terminal.tsx'
import { Row, Section } from './controls.tsx'
import { useResource } from './resource.ts'
import { agentFacts, installLine, publisherLine, splitArguments } from './acpAgentsModel.ts'

const REGISTRY_PAGE = 12
/** How the daemon writes a value it keeps in the secret store (`kybern-secret:<name>`). */
const SECRET_REFERENCE = 'kybern-secret:'

export function AcpAgents() {
  const info = useResource('daemon.info', {})
  const supported = !!info.data?.features?.includes(ACP_AGENTS_FEATURE)
  const list = useResource('acp.agents.list', { probe: true }, supported)
  const [adding, setAdding] = useState(false)
  if (!info.data) return null
  if (!supported) {
    return <Section title="ACP agents"><Row title="Update Kybern on this machine to add ACP agents" description="It runs an older Kybern that can't install or run them." /></Section>
  }
  const agents = list.data?.agents ?? []
  const changed = () => { list.refresh(); void loadProviders(true) }
  const rows = agents.flatMap((agent) => agentRows(agent, changed))
  return <>
    <Section id="acp-agents" title="ACP agents" accessory={!adding && <Button testId="acp-add-local" size="sm" onClick={() => setAdding(true)}>Add local command</Button>}>
      {agents.length === 0 && !adding && <Row key="empty" title="No ACP agents yet" description={list.loading ? 'Checking this machine…' : 'Add one from the registry below, or run an ACP command you already have.'} />}
      {rows}
      {adding && <LocalCommand key="local" onDone={(added) => { setAdding(false); if (added) changed() }} />}
    </Section>
    <Registry installed={agents} onInstalled={changed} />
  </>
}

/** An agent's rows: the agent, its problem, what it can do, its keys and sign-in. */
function agentRows(agent: AcpAgentSummary, changed: () => void) {
  const rows = [<AgentRow key={`${agent.instance}:agent`} agent={agent} changed={changed} />]
  if (agent.problem) rows.push(<AgentProblem key={`${agent.instance}:problem`} problem={agent.problem} name={agent.name} />)
  const methods = agent.capabilities?.auth_methods ?? []
  for (const method of methods) {
    if (method.kind === 'env_var') for (const variable of method.env ?? []) rows.push(<KeyRow key={`${agent.instance}:key:${variable.name}`} agent={agent} name={variable.name} label={variable.label ?? method.name} set={!!variable.set} secret={variable.secret !== false} changed={changed} />)
  }
  // Keys saved for variables the agent didn't advertise (`GEMINI_API_KEY` for Gemini CLI), then a row to add one.
  const advertised = new Set(methods.flatMap((method) => (method.env ?? []).map((variable) => variable.name)))
  for (const [name, value] of Object.entries(agent.agent.env ?? {})) {
    if (!advertised.has(name) && value.startsWith(SECRET_REFERENCE)) rows.push(<KeyRow key={`${agent.instance}:key:${name}`} agent={agent} name={name} label={name} set secret changed={changed} />)
  }
  rows.push(<AddKey key={`${agent.instance}:add-key`} agent={agent} changed={changed} />)
  if (methods.some((method) => method.kind === 'terminal')) rows.push(<TerminalSignIn key={`${agent.instance}:terminal`} agent={agent} />)
  return rows
}

function AgentRow({ agent, changed }: { agent: AcpAgentSummary; changed: () => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState<'update' | 'remove' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const upgrade = async () => {
    setBusy('update')
    try { await requireClient().call('acp.agents.update', { instance: agent.instance, upgrade: true }); toast.success(`${agent.name} updated to ${agent.latest_version}`); changed() }
    catch (error) { toastProblem(error, { action: `update ${agent.name}` }) } finally { setBusy(null) }
  }
  const remove = async () => {
    setBusy('remove')
    try { await requireClient().call('acp.agents.remove', { instance: agent.instance }); toast.success(`${agent.name} removed`); changed() }
    catch (error) { toastProblem(error, { action: `remove ${agent.name}` }) } finally { setBusy(null) }
  }
  const version = agent.capabilities?.agent_version ?? agent.agent.version
  // Honest parity: what it can do here, and what no ACP agent can yet.
  const facts = agentFacts(agent)
  return <>
    <Row title={agent.name} mark="acp" description={<div testId={`acp-agent-${agent.instance}`} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} truncate style={{ maxWidth: 451 }}>{[agent.agent.program, ...(agent.agent.args ?? [])].join(' ')}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ maxWidth: 451 }}>{[installLine(agent), ...facts.can].join(' · ')}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ maxWidth: 451 }}>{facts.cannot}</Label>
    </div>}>
      {version && <Label color={t.textSecondary} size={12}>{version}</Label>}
      {agent.latest_version && <Button testId={`acp-agent-update-${agent.instance}`} busy={busy === 'update'} disabled={!!busy} onClick={() => void upgrade()}>Update to {agent.latest_version}</Button>}
      <Button testId={`acp-agent-remove-${agent.instance}`} variant="ghost" busy={busy === 'remove'} disabled={!!busy} onClick={() => setConfirming(true)}>Remove</Button>
    </Row>
    <AlertDialog open={confirming} onOpenChange={setConfirming} width={448} testId="acp-remove">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove ${agent.name}?`}</AlertDialogTitle>
        <AlertDialogDescription>{agent.agent.source === 'registry' ? 'Its keys and the files Kybern installed are deleted. Threads that used it keep their history.' : 'Its keys are deleted. Your program stays where it is, and threads that used it keep their history.'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="acp-remove-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="acp-remove-confirm" onClick={() => void remove()}>{`Remove ${agent.name}`}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  </>
}

function AgentProblem({ problem, name }: { problem: Problem; name: string }) {
  const view = describe({ data: { problem } }, { action: `start ${name}` })
  return <div style={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}><ProblemRow tone={problem.kind === 'signed_out' ? 'warning' : 'danger'} title={view.title} body={view.body} detail={view.detail} testId={`acp-problem-${name}`} /></div>
}

function KeyRow({ agent, name, label, set, secret, changed }: { agent: AcpAgentSummary; name: string; label: string; set: boolean; secret: boolean; changed: () => void }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const write = async (next: string) => {
    setBusy(true)
    try { await requireClient().call('acp.agents.set_secret', { instance: agent.instance, name, value: next }); setValue(''); toast.success(next ? `${label} saved` : `${label} removed`); changed() }
    catch (error) { toastProblem(error, { action: `save ${label}` }) } finally { setBusy(false) }
  }
  return <Row title={label} description={set ? `Saved as ${name}. Only ${agent.name} reads it.` : `Kept in this machine's secret store as ${name}.`}>
    {set
      ? <Button testId={`acp-key-remove-${name}`} disabled={busy} onClick={() => void write('')}>Remove key</Button>
      : <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <TextField testId={`acp-key-${name}`} label={label} secure={secret} placeholder={name} value={value} onChange={setValue} onSubmit={() => { if (value.trim() && !busy) void write(value.trim()) }} width={200} />
        <Button testId={`acp-key-save-${name}`} variant="primary" busy={busy} disabled={busy || !value.trim()} onClick={() => void write(value.trim())}>Save key</Button>
      </div>}
  </Row>
}

/** A key for any variable the agent reads, kept in the secret store like the ones it advertises. */
function AddKey({ agent, changed }: { agent: AcpAgentSummary; changed: () => void }) {
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim())
  const save = async () => {
    setBusy(true)
    try { await requireClient().call('acp.agents.set_secret', { instance: agent.instance, name: name.trim(), value: value.trim() }); toast.success(`${name.trim()} saved`); setName(''); setValue(''); changed() }
    catch (error) { toastProblem(error, { action: `save ${name.trim()}` }) } finally { setBusy(false) }
  }
  return <Row title="Add a key" description="For a key it reads from its environment.">
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`acp-add-key-name-${agent.instance}`} label="Variable" mono placeholder="API_KEY" value={name} onChange={setName} width={150} invalid={!!name.trim() && !valid} />
      <TextField testId={`acp-add-key-value-${agent.instance}`} label="Key" secure placeholder="Key" value={value} onChange={setValue} onSubmit={() => { if (valid && value.trim() && !busy) void save() }} width={150} />
      <Button testId={`acp-add-key-save-${agent.instance}`} variant="primary" busy={busy} disabled={busy || !valid || !value.trim()} onClick={() => void save()}>Save key</Button>
    </div>
  </Row>
}

function TerminalSignIn({ agent }: { agent: AcpAgentSummary }) {
  const [terminal, setTerminal] = useState<TerminalInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const open = async () => {
    setBusy(true)
    try { setTerminal(await requireClient().call('providers.accounts.sign_in', { kind: 'acp', instance: agent.instance })) }
    catch (error) { toastProblem(error, { action: `sign in to ${agent.name}` }) } finally { setBusy(false) }
  }
  if (terminal) return <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 18 }}>
    <div style={{ height: 260, display: 'flex' }}><TerminalScreen key={terminal.id} info={terminal} width={600} /></div>
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Button testId="acp-terminal-done" onClick={() => setTerminal(null)}>Done</Button></div>
  </div>
  return <Row title="Sign in in a terminal" description={`Runs ${agent.name}'s own sign-in. Its next thread starts with the new login.`}>
    <Button testId={`acp-terminal-${agent.instance}`} busy={busy} disabled={busy} onClick={() => void open()}>Open terminal</Button>
  </Row>
}

function LocalCommand({ onDone }: { onDone: (added: boolean) => void }) {
  const t = useTheme()
  const [name, setName] = useState('')
  const [program, setProgram] = useState('')
  const [args, setArgs] = useState('')
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try { const agent = await requireClient().call('acp.agents.add_local', { name: name.trim(), program: program.trim(), args: splitArguments(args) }); toast.success(`${agent.name} added`); onDone(true) }
    catch (error) { toastProblem(error, { action: 'add the agent' }) } finally { setBusy(false) }
  }
  const ready = !!name.trim() && !!program.trim() && !busy
  return <div testId="acp-local-form" style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 18 }}>
    <Label color={t.textSecondary} size={13} lineHeight={19.5}>Kybern runs the program directly, without a shell. Put each argument on its own line.</Label>
    <TextField testId="acp-local-name" label="Name" placeholder="My agent" value={name} onChange={setName} width="100%" />
    <TextField testId="acp-local-program" label="Program" mono placeholder="/usr/local/bin/my-agent" value={program} onChange={setProgram} width="100%" />
    <TextArea testId="acp-local-args" label="Arguments" placeholder={'--acp\n--verbose'} value={args} onChange={setArgs} width="100%" minRows={2} maxRows={6} style={{ fontFamily: FONT_MONO }} />
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
      <Button testId="acp-local-cancel" variant="secondary" disabled={busy} onClick={() => onDone(false)}>Cancel</Button>
      <Button testId="acp-local-add" variant="primary" busy={busy} disabled={!ready} onClick={() => void add()}>Add agent</Button>
    </div>
  </div>
}

function Registry({ installed, onInstalled }: { installed: AcpAgentSummary[]; onInstalled: () => void }) {
  const t = useTheme()
  const registry = useResource('acp.registry.list', {})
  const [query, setQuery] = useState('')
  const [count, setCount] = useState(REGISTRY_PAGE)
  const [pending, setPending] = useState<{ agent: AcpRegistryAgent; program?: string } | null>(null)
  const [own, setOwn] = useState<AcpRegistryAgent | null>(null)
  const [ownProgram, setOwnProgram] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const added = new Set(installed.map((agent) => agent.agent.registry_id).filter(Boolean))
  const lower = query.trim().toLowerCase()
  const agents = (registry.data?.agents ?? []).filter((agent) => !lower || `${agent.name} ${agent.id} ${agent.description ?? ''} ${(agent.authors ?? []).join(' ')}`.toLowerCase().includes(lower))
  const install = async (agent: AcpRegistryAgent, program?: string) => {
    setBusy(agent.id)
    try { const result = await requireClient().call('acp.agents.install', { registry_id: agent.id, ...(program ? { program } : {}) }); toast.success(`${result.name} added`); setOwn(null); setOwnProgram(''); onInstalled() }
    catch (error) { toastProblem(error, { action: `add ${agent.name}` }) } finally { setBusy(null) }
  }
  const problem = registry.data?.problem
  const view = problem ? describe({ data: { problem } }, { action: 'load the ACP registry' }) : null
  return <>
    <Section title="Add from the ACP registry" accessory={<SearchField testId="acp-registry-search" label="Search the ACP registry" value={query} onChange={setQuery} width={200} />}>
      {view && <div key="problem" style={{ padding: 18 }}><ProblemRow tone="warning" title={view.title} body={view.body} detail={view.detail} primary={{ label: 'Try again', onClick: () => registry.refresh() }} testId="acp-registry-problem" /></div>}
      {!registry.data && <Row key="loading" title="Loading the registry…" />}
      {registry.data && agents.length === 0 && <Row key="none" title={lower ? `No agents match “${query.trim()}”` : 'No registry agents run on this machine'} />}
      {agents.slice(0, count).map((agent) => <Row key={agent.id} title={agent.name} mark="acp" description={<div testId={`acp-registry-${agent.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        {agent.description && <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ maxWidth: 451 }}>{agent.description}</Label>}
        <Label color={t.textSecondary} size={12} lineHeight={18} style={{ maxWidth: 451 }}>{publisherLine(agent)}</Label>
        {agent.looks_like && <Label color={t.warning} size={12} lineHeight={18} style={{ maxWidth: 451 }}>{`Its name is close to ${agent.looks_like}, but it's a different agent. Check the publisher.`}</Label>}
        {agent.unavailable_reason && <Label color={t.textSecondary} size={12} lineHeight={18} style={{ maxWidth: 451 }}>{agent.unavailable_reason}</Label>}
        {own?.id === agent.id && <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
          <TextField testId={`acp-own-program-${agent.id}`} label={`${agent.name} program`} mono placeholder="/usr/local/bin/agent" value={ownProgram} onChange={setOwnProgram} width={280} />
          <Button testId={`acp-own-add-${agent.id}`} variant="primary" busy={busy === agent.id} disabled={!ownProgram.trim() || !!busy} onClick={() => setPending({ agent, program: ownProgram.trim() })}>Add</Button>
        </div>}
      </div>}>
        {added.has(agent.id)
          ? <Label color={t.textSecondary} size={12}>Added</Label>
          : agent.install
            ? <Button testId={`acp-install-${agent.id}`} busy={busy === agent.id} disabled={!!busy} onClick={() => setPending({ agent })}>Install</Button>
            : agent.allows_override && own?.id !== agent.id && <Button testId={`acp-own-${agent.id}`} onClick={() => { setOwn(agent); setOwnProgram('') }}>Use my copy</Button>}
      </Row>)}
      {agents.length > count && <Row key="more" title=""><Button variant="ghost" onClick={() => setCount((value) => value + REGISTRY_PAGE)}>Show more</Button></Row>}
    </Section>
    <AlertDialog open={!!pending} onOpenChange={(open) => { if (!open) setPending(null) }} width={480} testId="acp-install-confirm">
      {pending && <>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending.program ? `Run ${pending.agent.name} from your copy?` : `Install ${pending.agent.name} ${pending.agent.version}?`}</AlertDialogTitle>
          <AlertDialogDescription>{confirmText(pending.agent, pending.program)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId="acp-install-cancel">Cancel</AlertDialogClose>
          <AlertDialogClose variant="default" testId="acp-install-go" onClick={() => void install(pending.agent, pending.program)}>{pending.program ? 'Add agent' : 'Install'}</AlertDialogClose>
        </AlertDialogFooter>
      </>}
    </AlertDialog>
  </>
}

function confirmText(agent: AcpRegistryAgent, program?: string): string {
  const who = publisherLine(agent)
  const how = program
    ? `Kybern runs ${program} with the registry's arguments.`
    : agent.install === 'npm'
      ? `Kybern installs ${agent.package} on this machine without running its install scripts, and checks its npm signatures.`
      : agent.install === 'uv'
        ? `Kybern installs ${agent.package} with uv on this machine.`
        : 'Kybern downloads it and checks it against the registry’s SHA-256 before it runs.'
  const lookalike = agent.looks_like ? ` Its name is close to ${agent.looks_like}, but it's a different agent.` : ''
  return `${who}. ${how} It never updates by itself.${lookalike}`
}
