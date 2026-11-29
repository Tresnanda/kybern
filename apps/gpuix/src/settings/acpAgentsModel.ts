// The words the ACP agents section shows, from what the daemon reports.
import type { AcpAgentSummary, AcpRegistryAgent } from '../../../../packages/kybern-client/src/types.ts'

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
