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
  return [by, agent.license ? `${agent.license} license` : 'License not listed', agent.repository ?? agent.website ?? 'No repository listed'].join(' · ')
}

/**
 * What an ACP agent can and can't do in Kybern, from what it negotiated. Fork, conversation rewind, subagents, the usage meter
 * and session import are never available through the generic ACP contract today; a rollback starts a fresh session.
 */
export function agentFacts(agent: AcpAgentSummary): { can: string[]; cannot: string[] } {
  const caps = agent.capabilities
  const can: string[] = []
  const cannot: string[] = []
  if (caps?.load_session) can.push('reopen its conversations')
  else if (caps) cannot.push('reopen a conversation after it stops')
  if (caps?.images) can.push('read images')
  if (agent.permission_modes.includes('auto')) can.push('run in Auto with its own checks')
  cannot.push('fork or rewind a conversation (a rollback starts a fresh session)', 'run subagents', 'show a usage meter', 'import its saved sessions yet')
  return { can, cannot }
}

/** One argument per non-empty line, without the spaces around it: no shell splitting, quoting or expansion. */
export const splitArguments = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean)
