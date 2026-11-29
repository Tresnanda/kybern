// The words the ACP agents section shows, from what the daemon reports.
import type { AcpAgentSummary, AcpAuthEnvVar, AcpRegistryAgent } from '../../../../packages/kybern-client/src/types.ts'

const list = (items: readonly string[]) => new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(items)

/** "Installed from the ACP registry", "Runs your own copy", "A local command". */
export function installLine(agent: AcpAgentSummary): string {
  switch (agent.agent.source) {
    case 'registry': return agent.agent.version ? `Installed from the ACP registry at ${agent.agent.version}` : 'Installed from the ACP registry'
    case 'override': return 'Runs your own copy with the registry’s arguments'
    default: return 'A local command'
  }
}

/** Who publishes a registry agent, its license and its repository, for the browser and the install confirmation. */
export function publisherLine(agent: AcpRegistryAgent): string {
  const by = agent.authors?.length ? `By ${list(agent.authors)}` : 'Publisher not listed'
  const link = (agent.repository ?? agent.website)?.replace(/^https:\/\//, '')
  return [by, agent.license ? `${agent.license} license` : 'License not listed', link ?? 'No repository listed'].join(' · ')
}

/**
 * What an ACP agent can and can't do in Kybern, from what it negotiated: the protocol and what it can (`ACP v2 · Reopens conversations · Reads images`)
 * and the line of what no ACP agent can do here yet. A rollback starts a fresh session instead of rewinding it.
 */
export function agentFacts(agent: AcpAgentSummary): { can: string[]; cannot: string } {
  const caps = agent.capabilities
  const can: string[] = []
  if (caps) can.push(`ACP v${caps.protocol_version}`)
  if (caps?.load_session) can.push('Reopens conversations')
  if (caps?.images) can.push('Reads images')
  if (agent.permission_modes.includes('auto')) can.push('Has its own Auto mode')
  // Kybern imports an agent's sessions when it lists them and can reopen them (`session/list` and `session/load`).
  const imports = !!caps?.list_sessions && !!caps.load_session
  return { can, cannot: imports ? 'No fork, rewind, subagents or usage meter' : 'No fork, rewind, subagents, usage meter or session import' }
}

/** One argument per non-empty line, without the spaces around it: no shell splitting, quoting or expansion. */
export const splitArguments = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean)

/**
 * Where an added agent stands, in a few words, and the one fix its row offers: `update` (a newer registry version),
 * `add_key` (it reads a key and none is saved, with no other way to sign in), `sign_in`, `reinstall` (Kybern's copy is gone),
 * `edit_command` (your program is gone), `check_again` (it failed to start for another reason), or none.
 */
export type AgentFix = 'update' | 'add_key' | 'sign_in' | 'reinstall' | 'edit_command' | 'check_again'
export interface AgentStatus { line: string; tone: 'normal' | 'warning' | 'danger'; fix: AgentFix | null; key?: AcpAuthEnvVar }

/** The key an agent needs before it can start: it asks for one, none is saved, and it offers no other sign-in. */
export function neededKey(agent: AcpAgentSummary): AcpAuthEnvVar | undefined {
  const methods = agent.capabilities?.auth_methods ?? []
  const keys = methods.filter((method) => method.kind === 'env_var').flatMap((method) => method.env ?? [])
  if (!keys.length || methods.some((method) => method.kind !== 'env_var')) return undefined
  if (keys.some((key) => key.set) || Object.keys(agent.agent.env ?? {}).some((name) => keys.some((key) => key.name === name))) return undefined
  return keys.find((key) => !key.optional) ?? keys[0]
}

export function agentStatus(agent: AcpAgentSummary): AgentStatus {
  const version = agent.agent.version ?? agent.capabilities?.agent_version ?? null
  const problem = agent.problem
  if (problem?.kind === 'tool_missing') {
    return agent.agent.source === 'registry'
      ? { line: 'Its program is missing. Install it again.', tone: 'danger', fix: 'reinstall' }
      : { line: 'Can’t find its program', tone: 'danger', fix: 'edit_command' }
  }
  const key = neededKey(agent)
  if (key) return { line: 'Needs an API key', tone: 'warning', fix: 'add_key', key }
  if (problem?.kind === 'signed_out') return { line: 'Needs you to sign in', tone: 'warning', fix: agent.capabilities?.auth_methods?.some((m) => m.kind === 'terminal') ? 'sign_in' : 'add_key' }
  if (problem) return { line: problem.title ?? 'Didn’t start', tone: 'danger', fix: 'check_again' }
  if (agent.latest_version) return { line: `Version ${version ?? 'unknown'} · ${agent.latest_version} is available`, tone: 'normal', fix: 'update' }
  switch (agent.agent.source) {
    case 'registry': return { line: version ? `Version ${version}` : 'Ready', tone: 'normal', fix: null }
    case 'override': return { line: version ? `Your installed copy · version ${version}` : 'Your installed copy', tone: 'normal', fix: null }
    default: return { line: 'Your own command', tone: 'normal', fix: null }
  }
}

/**
 * Agents people look for first, in this order; the rest follow by name. Claude and Codex are left out: Kybern runs them
 * natively (Installed agents, above), and their registry wrappers are easy to mistake for them.
 */
export const POPULAR_AGENTS = ['gemini', 'github-copilot-cli', 'goose', 'qwen-code', 'cline', 'opencode', 'mistral-vibe', 'kimi-code', 'amp-acp', 'auggie', 'factory-droid', 'junie']

/** The registry in the order the list shows it: popular agents first, then by name; a search matches name, id, description and authors. */
export function registryOrder(agents: readonly AcpRegistryAgent[], query = ''): AcpRegistryAgent[] {
  const lower = query.trim().toLowerCase()
  const rank = (agent: AcpRegistryAgent) => { const at = POPULAR_AGENTS.indexOf(agent.id); return at < 0 ? POPULAR_AGENTS.length : at }
  return agents
    .filter((agent) => !lower || `${agent.name} ${agent.id} ${agent.description ?? ''} ${(agent.authors ?? []).join(' ')}`.toLowerCase().includes(lower))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

/** What the install confirmation says Kybern will do, in plain words. */
export function installSentence(agent: AcpRegistryAgent, where: string, program?: string): string {
  const how = program
    ? `Kybern runs your copy at ${program}.`
    : agent.install === 'npm'
      ? `Kybern installs it from npm on ${where} and checks it’s the published package. Its install scripts don’t run.`
      : agent.install === 'uv'
        ? `Kybern installs it with uv on ${where}.`
        : `Kybern downloads it to ${where} and checks the download before it runs.`
  return `${how} It doesn’t update by itself: when there’s a new version, Update appears here.`
}
