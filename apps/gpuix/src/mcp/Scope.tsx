// The per-project and per-thread switches of the MCP gateway (T3 Code's ThreadToolOverrides). Each gateway server is on or off for a
// project (Settings → Projects) and for a thread (the thread's ··· menu → Tools). The daemon says what each level gets
// (`mcp.servers.list { project_id | thread_id }` → `scope`); a switch saves `settings.mcp_gateway.projects` or `.threads`, and turning it
// back to what the level above says removes the choice (`withScopeChoice`).
import { useEffect, useState } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { MachineId, McpServerEntry, McpServersListResult, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { MenuCheckboxItem, MenuSeparator, MenuSub } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { Row, Section } from '../settings/controls.tsx'
import { S } from '../settings/glyphs.ts'
import { latestSettings, setSettings, updateSettings, useSettings } from '../settings/store.ts'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Switch } from '../kit/Switch.tsx'
import { getClient, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { MCP_GATEWAY_FEATURE, withScopeChoice } from './model.ts'

const supports = (client: KybernClient | null | undefined) => !!client?.info?.features?.includes(MCP_GATEWAY_FEATURE)
/** What a server gets at this level, and what the level above says. */
const effective = (entry: McpServerEntry) => entry.scope?.enabled ?? entry.server.enabled !== false
const inheritedOf = (entry: McpServerEntry) => entry.scope?.inherited ?? entry.server.enabled !== false
const patchScope = (list: McpServersListResult, name: string, enabled: boolean): McpServersListResult =>
  ({ ...list, servers: list.servers.map((entry) => (entry.name === name ? { ...entry, scope: { inherited: inheritedOf(entry), ...entry.scope, enabled } } : entry)) })

/** Settings → Projects: a switch per gateway server for this project, while the gateway is on and has servers. Keyed by project. */
export function ProjectTools({ projectId }: { projectId: string }) {
  const status = useApp((s) => s.status)
  const { settings } = useSettings()
  const on = status === 'open' && supports(getClient()) && !!settings?.mcp_gateway?.enabled
  const [list, setList] = useState<McpServersListResult | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const client = getClient()
    if (!on || !client) return
    let live = true
    client.call('mcp.servers.list', { project_id: projectId }).then((next) => { if (live) setList(next) }, () => { /* the section stays hidden */ })
    return () => { live = false }
  }, [on, projectId, generation])
  if (!on || !list?.servers.length) return null
  const toggle = (entry: McpServerEntry, enabled: boolean) => {
    setList((shown) => shown && patchScope(shown, entry.name, enabled))
    const gateway = latestSettings()?.mcp_gateway
    void updateSettings({ mcp_gateway: { ...gateway, projects: withScopeChoice(gateway?.projects, projectId, entry.name, enabled, inheritedOf(entry)) } }).then(() => setGeneration((value) => value + 1))
  }
  return <Section title="MCP servers">
    {list.servers.map((entry) => <Row key={entry.name} title={entry.name} lead={<AgentTile name={entry.name} size={28} />} testId={`project-mcp-${entry.name}`}>
      <Switch aria-label={`Use ${entry.name} in this project`} testId={`project-mcp-switch-${entry.name}`} checked={effective(entry)} onCheckedChange={(enabled) => toggle(entry, enabled)} />
    </Row>)}
  </Section>
}

/** Turn a server on or off for one thread, in the settings of the machine that runs it. */
async function saveThreadChoice(client: KybernClient, threadId: ThreadId, entry: McpServerEntry, enabled: boolean) {
  const base = await client.call('settings.get', {})
  const gateway = base.mcp_gateway
  const saved = await client.call('settings.update', { settings: { ...base, mcp_gateway: { ...gateway, threads: withScopeChoice(gateway?.threads, threadId, entry.name, enabled, inheritedOf(entry)) } }, base })
  // The Settings page shows this machine's document: keep it current.
  if (client === getClient()) setSettings(saved)
}

/** Lists seen per thread, so the menu shows its Tools at once the next time it opens. */
const seen = new Map<string, McpServersListResult>()

/** The thread menu's Tools: a check per gateway server, while the gateway is on in the thread's machine and it has servers. */
export function ThreadToolsMenu({ threadId, machineId }: { threadId: ThreadId; machineId?: MachineId }) {
  const key = `${machineId ?? ''}:${threadId}`
  const live = useThreadLive(threadId, machineId)
  const [list, setList] = useState<McpServersListResult | null>(() => seen.get(key) ?? null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const client = threadClientOrNull(threadId, machineId)
    if (!live || !supports(client)) return
    let current = true
    client!.call('mcp.servers.list', { thread_id: threadId }).then((next) => { seen.set(key, next); if (current) setList(next) }, () => { /* the menu goes without Tools */ })
    return () => { current = false }
  }, [key, live, generation])
  if (!list?.enabled || !list.servers.length) return null
  const toggle = (entry: McpServerEntry, enabled: boolean) => {
    const client = threadClientOrNull(threadId, machineId)
    if (!client) return
    setList((shown) => shown && patchScope(shown, entry.name, enabled))
    void saveThreadChoice(client, threadId, entry, enabled)
      .catch((error) => toastProblem(error, { action: `turn ${entry.name} ${enabled ? 'on' : 'off'} in this thread` }))
      .finally(() => setGeneration((value) => value + 1))
  }
  return <>
    <MenuSeparator />
    <MenuSub id="tools" testId="header-tools" icon={S.mcp} label="Tools" width={224} maxHeight={320}>
      {list.servers.map((entry) => <MenuCheckboxItem key={entry.name} id={`tool:${entry.name}`} testId={`header-tool-${entry.name}`} label={entry.name} checked={effective(entry)} onCheckedChange={(enabled) => toggle(entry, enabled)} />)}
    </MenuSub>
  </>
}
