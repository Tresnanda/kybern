// The two steps before a thread can run in a sandbox: connect a service, sign in to an agent. The Sandboxes page shows them
// while nothing is set up, and the same steps open in a dialog over the composer when "New sandbox" is chosen first.
import { useState, type ReactNode } from 'react'
import { bringsOthersNote, listed, signInsHeldBack } from '../../../../packages/kybern-client/src/sandboxSignIns.ts'
import type { SandboxGithub, SandboxSignIn } from '../../../../packages/kybern-client/src/types.ts'
import { DialogBody, DialogFooter } from '../environments/kit.tsx'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { Switch } from '../kit/Switch.tsx'
import { BRANDS } from '../mcp/brands.ts'
import { pathSvg } from '../mcp/logos.ts'
import { SwapOnChange } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import { useSettings } from '../settings/store.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { agentsInOrder, isConnected, setupState, signedInResult, signInVerb, type SandboxSetupState } from './model.ts'
import { ServiceTile } from './ServiceTile.tsx'
import { closeSandboxSetup, refreshSandboxes, setGithub, showSandboxSheet, useSandboxes } from './store.ts'

/** How far the setup is, as the store knows it. */
export function useSetupState(): SandboxSetupState {
  const services = useSandboxes((s) => s.services)
  const signIns = useSandboxes((s) => s.signIns)
  return setupState(services, signIns)
}

/** Agents shown before "More agents". */
const FIRST_AGENTS = 3
/** The number's circle and the gap after it: everything in a step lines up with its title. */
const INDENT = 24 + 12

export function SetupSteps() {
  const t = useTheme()
  const services = useSandboxes((s) => s.services)
  const signIns = useSandboxes((s) => s.signIns)
  const loaded = useSandboxes((s) => s.loaded)
  const error = useSandboxes((s) => s.error)
  const preferred = useSettings().settings?.default_provider
  const github = useSandboxes((s) => s.github)
  const setup = setupState(services, signIns)
  const others = bringsOthersNote(setup.services, signIns, github)
  // Said where the person decides: signed in at the service, or maybe, or kept from using that by the GitHub switch below.
  const note = !setup.signedIn && setup.maybeAt.length ? `If you’re signed in to an agent at ${listed(setup.maybeAt, 'or')}, you can go on. If not, the first thread asks you to sign in.`
    : !setup.signedIn || setup.services.some((service) => service.sign_ins_bring_others && !signInsHeldBack(service, github)) ? others : null
  const [all, setAll] = useState(false)
  const agents = agentsInOrder(signIns, preferred)
  if (error && !loaded) return <ProblemLine error={error} action="load the sandboxes" retry={() => void refreshSandboxes()} testId="sandbox-setup-problem" />
  return <div testId="sandbox-steps" style={{ display: 'flex', flexDirection: 'column' }}>
    <Step n={1} title="Connect a sandbox service" done={setup.connected} result={setup.services.map((service) => service.name).join(', ')} testId="sandbox-step-service">
      {services.map((service) => <Offer key={service.id} testId={`sandbox-offer-${service.id}`} lead={<ServiceTile service={service.id} size={28} />} name={service.name} note={service.connected && !isConnected(service) ? 'The API key was refused' : undefined}>
        <Button testId={`sandbox-connect-${service.id}`} label={`Connect ${service.name}`} onClick={() => showSandboxSheet({ kind: 'connect', service: service.id })}>{service.connected ? 'Replace key' : 'Connect'}</Button>
      </Offer>)}
    </Step>
    <div style={{ height: 1, marginTop: 16, marginBottom: 16, backgroundColor: ink(t, 0.08) }} />
    <Step n={2} title="Sign in to an agent" done={setup.signedIn} waiting={!setup.connected} result={signedInResult(setup)} note={note} testId="sandbox-step-agent">
      {(all ? agents : agents.slice(0, FIRST_AGENTS)).map((agent, i) => <AgentOffer key={agent.agent} agent={agent} primary={i === 0 && !setup.ready} />)}
      {!all && agents.length > FIRST_AGENTS && <div style={{ display: 'flex' }}><Button variant="ghost" size="md" testId="sandbox-more-agents" style={{ marginLeft: -8 }} onClick={() => setAll(true)}>More agents</Button></div>}
    </Step>
    {setup.connected && <GithubOffer />}
  </div>
}

function Step({ n, title, done, waiting = false, result, note, children, testId }: { n: number; title: string; done: boolean; waiting?: boolean; /** What it was done with, once it is. */ result: string; note?: string | null; children: ReactNode; testId: string }) {
  const t = useTheme()
  const c = useControls()
  const open = !done && !waiting
  return <div testId={testId} aria-label={`Step ${n}: ${title}${done ? ', done' : ''}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, opacity: waiting ? 0.45 : 1 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 24 }}>
      <SwapOnChange active={done ? 'done' : 'number'} kind="icon" style={{ width: 24, height: 24, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 12, backgroundColor: done ? c.chip.selBg : ink(t, 0.08) }}>
          {done
            ? <svg source={N.check} style={{ width: 14, height: 14, color: c.chip.selFg }} />
            : <Label color={t.text} size={13} lineHeight={24} weight={600}>{String(n)}</Label>}
        </div>
      </SwapOnChange>
      <Label color={t.text} size={15} lineHeight={20} weight={600} truncate style={{ flexGrow: 1, minWidth: 0 }}>{title}</Label>
      {done && <Label color={t.textSecondary} size={14} lineHeight={20} truncate style={{ flexShrink: 1, minWidth: 0 }}>{result}</Label>}
    </div>
    {note && !waiting && <div testId={`${testId}-note`} style={{ display: 'flex', flexDirection: 'column', marginTop: -8, paddingLeft: INDENT }}><Label color={t.textSecondary} size={13} lineHeight={18}>{note}</Label></div>}
    {open && <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: INDENT }}>{children}</div>}
  </div>
}

function Offer({ lead, name, note, children, testId }: { lead: ReactNode; name: string; note?: string; children: ReactNode; testId: string }) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 32 }}>
    {lead}
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={20} truncate>{name}</Label>
      {note && <Label color={t.textSecondary} size={13} lineHeight={18}>{note}</Label>}
    </div>
    {children}
  </div>
}

function AgentOffer({ agent, primary }: { agent: SandboxSignIn; primary: boolean }) {
  const name = PROVIDER_LABEL[agent.agent] ?? agent.agent
  return <Offer testId={`sandbox-offer-${agent.agent}`} lead={<AgentTile name={name} kind={agent.agent} size={28} />} name={name} note={agent.status === 'expired' ? 'The sign-in has ended' : undefined}>
    <Button variant={primary ? 'primary' : 'secondary'} testId={`sandbox-sign-in-${agent.agent}`} label={`${signInVerb(agent)}: ${name}`} onClick={() => showSandboxSheet({ kind: 'sign_in', agent: agent.agent, row: true })}>{signInVerb(agent)}</Button>
  </Offer>
}

const GITHUB = pathSvg(BRANDS.github!.path)
export const GithubTile = ({ size }: { size: number }) => <AgentTile name="GitHub" svg={GITHUB} size={size} />

/** Beside the agents: the GitHub login sandboxes get, when this computer has one. */
function GithubOffer() {
  const t = useTheme()
  const github = useSandboxes((s) => s.github)
  if (!github?.source) return null
  return <>
    <div style={{ height: 1, marginTop: 16, marginBottom: 16, backgroundColor: ink(t, 0.08) }} />
    <Offer testId="sandbox-offer-github" lead={<div style={{ display: 'flex', width: 24, justifyContent: 'center', flexShrink: 0 }}><GithubTile size={24} /></div>} name={githubTitle(github)} note={GITHUB_NOTE}>
      <Switch testId="sandbox-setup-github" aria-label={githubTitle(github)} checked={github.enabled} onCheckedChange={(on) => void setGithub(on).catch((error) => toastProblem(error, { action: 'change GitHub access' }))} />
    </Offer>
  </>
}
/** What the switch gives: the GitHub login of this computer, or the token that stands in for it. */
export const githubTitle = (github: Pick<SandboxGithub, 'source'>) => (github.source === 'token' ? 'Use GitHub token' : 'Use GitHub login')
/** The one sentence on what giving it away means. */
export const GITHUB_NOTE = 'Agents can push to every repository it reaches.'

/** The steps over the composer. The typed message stays where it is; "Continue" goes back to it with the sandbox chosen. */
export function SetupDialog({ then }: { then: () => void }) {
  const setup = useSetupState()
  return <Dialog sheet onClose={closeSandboxSetup} width={480} testId="sandbox-setup">
    <DialogHeader title="Run threads in the cloud" onClose={closeSandboxSetup} />
    <DialogBody footer scroll>
      <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 12, flexShrink: 0 }}><SetupSteps /></div>
    </DialogBody>
    <DialogFooter>
      <Button size="lg" testId="sandbox-setup-cancel" onClick={closeSandboxSetup}>Cancel</Button>
      {setup.ready && <Button size="lg" variant="primary" testId="sandbox-setup-continue" onClick={() => { closeSandboxSetup(); then() }}>Continue</Button>}
    </DialogFooter>
  </Dialog>
}
