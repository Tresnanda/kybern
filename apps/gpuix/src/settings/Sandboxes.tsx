// Settings → Sandboxes: what sandboxes run on and sign in with. One control per row; the threads themselves are on the
// Sandboxes page, which repeats none of this. The sheets it opens are `sandboxes/Sheets.tsx`.
import { useEffect } from 'react'
import { describe } from '../problems/describe.ts'
import { bringsOthersNote, needsSignIn, PREFER_TITLE, preferLabels, signInLine } from '../../../../packages/kybern-client/src/sandboxSignIns.ts'
import { SANDBOX_SUBJECTS, type SandboxServiceInfo, type SandboxSignIn, type SandboxSignInPreference } from '../../../../packages/kybern-client/src/types.ts'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Switch } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '../nav/overlay.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { accountTitle } from '../sandboxes/AccountStep.tsx'
import { askDisconnectService } from '../sandboxes/actions.ts'
import { isConnected, signInVerb } from '../sandboxes/model.ts'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { GITHUB_NOTE, githubTitle, GithubTile } from '../sandboxes/Setup.tsx'
import { preferSignIn, refreshSandboxes, removeAgentSignIn, removeGithubToken, setGithub, showSandboxSheet, useSandboxes } from '../sandboxes/store.ts'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import { useAccounts, useAccountsFeed } from '../usage/accounts.ts'
import { ProviderMark } from '../ui.tsx'
import { PageBlock, Row, Section } from './controls.tsx'
import { SandboxLimits } from './SandboxAgentLimits.tsx'

const TILE = 32

export function Sandboxes() {
  const services = useSandboxes((s) => s.services)
  const signIns = useSandboxes((s) => s.signIns)
  const github = useSandboxes((s) => s.github)
  const loaded = useSandboxes((s) => s.loaded)
  const error = useSandboxes((s) => s.error)
  useAccountsFeed()
  // Whether the keys still work is only asked while somebody looks.
  useEffect(() => { void refreshSandboxes(true) }, [])
  if (error && !loaded) return <PageBlock><ProblemLine error={error} action="load the sandboxes" retry={() => void refreshSandboxes()} testId="settings-sandboxes-problem" /></PageBlock>
  if (!loaded) return null
  const others = bringsOthersNote(services, signIns, github)
  // The agents that work somewhere, or did; the rest are under Add agent. With none yet, all of them show what there is.
  const used = signIns.filter((agent) => agent.status !== 'signed_out' || !needsSignIn(agent) || agent.services?.some((entry) => entry.through === 'service'))
  const listed = used.length ? used : signIns
  return <>
    <Section title="Services">
      {services.map((service) => <ServiceRow key={service.id} service={service} />)}
    </Section>
    <Section title="Agents" note={others ?? undefined} noteTestId="sandbox-agents-note" accessory={listed.length < signIns.length && <AddAgent agents={signIns.filter((agent) => !listed.includes(agent))} />}>
      {listed.map((agent) => <AgentRow key={agent.agent} agent={agent} />)}
    </Section>
    <GithubSection />
    <SandboxLimits />
  </>
}

function AddAgent({ agents }: { agents: SandboxSignIn[] }) {
  return <Menu align="end" minWidth={200} testId="sandbox-agents-add" trigger={() => <Button size="sm" icon={N.plus}>Add agent</Button>}>
    {agents.map(({ agent }) => <MenuItem key={agent} id={agent} testId={`sandbox-agent-${agent}-add`} iconNode={<ProviderMark kind={agent} size={14} />} label={PROVIDER_LABEL[agent] ?? agent} onSelect={() => showSandboxSheet({ kind: 'sign_in', agent, row: true })} />)}
  </Menu>
}

function ServiceRow({ service }: { service: SandboxServiceInfo }) {
  const id = `sandbox-service-${service.id}`
  const connect = () => showSandboxSheet({ kind: 'connect', service: service.id })
  const account = [service.account?.label, service.account?.plan].filter(Boolean).join(' · ')
  const view = service.problem ? describe({ data: { problem: service.problem } }, { action: `check ${service.name}` }) : null
  // Sandboxes that are left there, also at a service that isn't connected now: the help says how to be rid of them.
  const left = service.problem?.subject === SANDBOX_SUBJECTS.notConnected || service.problem?.subject === SANDBOX_SUBJECTS.leftByRemoved
  const problem = view && (left ? `${view.title}. ${view.body}` : view.title)
  return <Row testId={id} title={service.name} lead={<ServiceTile service={service.id} size={TILE} />} description={service.connected ? problem ?? (account || 'Connected') : left ? problem ?? undefined : undefined}>
    {!service.connected ? <Button testId={`${id}-connect`} label={`Connect ${service.name}`} onClick={connect}>Connect</Button>
      : !isConnected(service) ? <Button testId={`${id}-replace`} label={service.connects_in_browser ? `Connect ${service.name} again` : `Replace the ${service.name} key`} onClick={connect}>{service.connects_in_browser ? 'Connect again' : 'Replace key'}</Button>
        : <More name={service.name} testId={id}>
          <MenuItem id="replace" testId={`${id}-replace`} label={service.connects_in_browser ? 'Connect again…' : 'Replace key…'} onSelect={connect} />
          <MenuItem id="disconnect" testId={`${id}-disconnect`} label="Disconnect" destructive onSelect={() => void askDisconnectService(service.id).catch((error) => toastProblem(error, { action: `disconnect ${service.name}` }))} />
        </More>}
  </Row>
}

function AgentRow({ agent }: { agent: SandboxSignIn }) {
  const name = PROVIDER_LABEL[agent.agent] ?? agent.agent
  const id = `sandbox-agent-${agent.agent}`
  const instance = agent.source?.kind === 'account' ? agent.source.account : undefined
  const account = useAccounts(agent.agent).find((item) => item.provider.instance === instance)
  const open = (method?: 'api_key') => showSandboxSheet({ kind: 'sign_in', agent: agent.agent, row: true, ...(method ? { method } : {}) })
  const verb = signInVerb(agent)
  const services = useSandboxes((s) => s.services)
  const github = useSandboxes((s) => s.github)
  const own = agent.status === 'signed_in'
  const choice = preferLabels(agent, services, github)
  const button = needsSignIn(agent)
  const prefer = (value: SandboxSignInPreference) => void preferSignIn(agent.agent, value).catch((error) => toastProblem(error, { action: `change the ${name} sign-in` }))
  return <Row testId={id} title={name} lead={<AgentTile name={name} kind={agent.agent} size={TILE} />} description={signInLine(agent, services, account ? accountTitle(account) : undefined) ?? undefined}>
    {button && <Button testId={`${id}-sign-in`} label={`${verb}: ${name}`} onClick={() => open()}>{verb}</Button>}
    {(choice || !button) && <More name={name} testId={id}>
      {choice && <MenuLabel>{PREFER_TITLE}</MenuLabel>}
      {choice && (['automatic', 'kybern'] as const).map((value) => <MenuItem key={value} id={value} testId={`${id}-${value}`} label={choice[value]} checked={(agent.prefer ?? 'automatic') === value} onSelect={() => prefer(value)} />)}
      {choice && (own || !button) && <MenuSeparator />}
      {!own && !button && <MenuItem id="sign-in" testId={`${id}-also`} label="Sign in with Kybern…" onSelect={() => open()} />}
      {own && <MenuItem id="again" testId={`${id}-again`} label={agent.source?.kind === 'account' ? 'Choose another account…' : agent.source?.kind === 'api_key' ? 'Replace key…' : 'Sign in again…'} onSelect={() => open(agent.source?.kind === 'api_key' ? 'api_key' : undefined)} />}
      {own && <MenuItem id="remove" testId={`${id}-remove`} label={agent.source?.kind === 'account' ? 'Stop using this account' : agent.source?.kind === 'api_key' ? 'Remove key' : agent.services?.some((entry) => entry.through === 'service') ? 'Remove Kybern’s sign-in' : 'Remove sign-in'} destructive onSelect={() => void removeAgentSignIn(agent.agent).catch((error) => toastProblem(error, { action: `remove the ${name} sign-in` }))} />}
    </More>}
  </Row>
}

function GithubSection() {
  const github = useSandboxes((s) => s.github)
  if (!github) return null
  const limited = github.source === 'token'
  const change = (action: Promise<unknown>) => void action.catch((error) => toastProblem(error, { action: 'change GitHub access' }))
  const problem = github.problem ? describe({ data: { problem: github.problem } }, { action: 'reach GitHub' }).title : null
  const uses = !!github.source || github.setting === false
  return <Section title="GitHub">
    {uses && <Row key="use" testId="sandbox-github-row" title={githubTitle(github)} lead={<GithubTile size={TILE} />} description={problem ?? GITHUB_NOTE}>
      <Switch testId="sandbox-github-switch" aria-label={githubTitle(github)} checked={github.setting ?? github.enabled} onCheckedChange={(on) => change(setGithub(on))} />
    </Row>}
    <Row key="limit" testId="sandbox-github-limit" title={github.source ? 'Limit to certain repositories' : 'Push and open pull requests'} lead={github.source ? undefined : <GithubTile size={TILE} />} description={github.source ? undefined : (!uses && problem) || 'Add a GitHub token for the repositories agents work in.'}>
      {limited ? <Button testId="sandbox-github-remove" onClick={() => change(removeGithubToken())}>Remove token</Button>
        : <Button testId="sandbox-github-add" onClick={() => showSandboxSheet({ kind: 'github_token' })}>Add token</Button>}
    </Row>
  </Section>
}

function More({ name, testId, children }: { name: string; testId: string; children: React.ReactNode }) {
  return <Menu align="end" minWidth={190} testId={`${testId}-menu`} trigger={(open) => <IconButton icon={N.ellipsis} label={`Actions for ${name}`} active={open} />}>{children}</Menu>
}
