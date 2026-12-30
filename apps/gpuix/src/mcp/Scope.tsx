// The per-project and per-thread tool settings of the MCP gateway (T3 Code's ThreadToolOverrides, design D7 and D10). Each server name is
// on or off for a project (Settings → Projects) and for a thread (the thread's ··· menu → Tools). A name with something to pick (a second
// account, or the same name on another machine) also gets a compact menu: which account, which machine, and Use both. The daemon says what
// each level gets (`mcp.servers.list { project_id | thread_id }` → `scope` and each peer's `route`); a choice saves
// `settings.mcp_gateway.projects` or `.threads` (`withSelection`), and a switch back to what the level above says removes it.
import { useEffect, useState } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { serversForSandbox } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import type { MachineId, McpSelection, McpServersListResult, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator, MenuSub } from '../nav/overlay.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { toastProblem } from '../problems/toast.ts'
import { Row, Section } from '../settings/controls.tsx'
import { S } from '../settings/glyphs.ts'
import { latestSettings, setSettings, updateSettings, useSettings } from '../settings/store.ts'
import { Switch } from '../kit/Switch.tsx'
import { getClient, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { choiceSummary, hasChoices, onlyElsewhere, pickHost, toolChoices, withSelection, type ToolChoice } from './choices.ts'
import { MCP_GATEWAY_FEATURE } from './model.ts'
import { ServerTile } from './ServerTile.tsx'

const supports = (client: KybernClient | null | undefined) => !!client?.info?.features?.includes(MCP_GATEWAY_FEATURE)

type Patch = { [K in keyof McpSelection]?: McpSelection[K] | null }

/** The switch's change: back to what the level above says removes it. */
const turn = (choice: ToolChoice, enabled: boolean): Patch => ({ enabled: enabled === choice.inherited ? null : enabled })

/** What the list shows at once after a change, until the daemon's next answer. */
function patched(list: McpServersListResult, choice: ToolChoice, patch: Patch): McpServersListResult {
  const selection = { ...choice.selection } as Record<string, unknown>
  for (const [key, value] of Object.entries(patch)) { if (value == null || value === false) delete selection[key]; else selection[key] = value }
  const enabled = patch.enabled !== undefined ? (patch.enabled ?? choice.inherited) : choice.enabled
  return {
    ...list,
    servers: list.servers.map((entry) => entry.name !== choice.name ? entry : { ...entry, scope: { inherited: choice.inherited, ...entry.scope, enabled, selection: selection as McpSelection, ...(patch.account ? { account: patch.account } : {}) } }),
  }
}

/** Settings → Projects: each gateway server for this project, while the gateway is on and has servers. Keyed by project. */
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
  const choices = list ? toolChoices(list) : []
  if (!on || !list || !choices.length) return null
  const change = (choice: ToolChoice, patch: Patch) => {
    setList((shown) => shown && patched(shown, choice, patch))
    const gateway = latestSettings()?.mcp_gateway
    void updateSettings({ mcp_gateway: { ...gateway, projects: withSelection(gateway?.projects, projectId, choice.name, patch) } })
      .catch((error) => toastProblem(error, { action: `change ${choice.name} for this project` }))
      .finally(() => setGeneration((value) => value + 1))
  }
  return <Section title="MCP servers">
    {choices.map((choice) => <Row key={choice.name} title={choice.name} description={onlyElsewhere(choice) ?? undefined} lead={<ServerTile name={choice.name} transport={choice.local?.server.transport} size={28} />} testId={`project-mcp-${choice.name}`}>
      {hasChoices(choice) && <ChoiceMenu choice={choice} here={list.machine_name} testId={`project-mcp-pick-${choice.name}`} onChange={(patch) => change(choice, patch)} />}
      <Switch aria-label={`Use ${choice.name} in this project`} testId={`project-mcp-switch-${choice.name}`} checked={choice.enabled} onCheckedChange={(enabled) => change(choice, turn(choice, enabled))} />
    </Row>)}
  </Section>
}

/** The compact picker beside a project's switch: the summary on a chip, the choices in its menu. */
function ChoiceMenu({ choice, here, testId, onChange }: { choice: ToolChoice; here: string; testId: string; onChange: (patch: Patch) => void }) {
  const summary = choiceSummary(choice, here)
  return <Menu testId={testId} align="end" minWidth={232} trigger={(open) => <PickerChip size="sm" open={open} maxWidth={200} label={`${choice.name}: ${summary}`} testId={`${testId}-chip`}>{summary}</PickerChip>}>
    <ChoiceItems choice={choice} here={here} testId={testId} onChange={onChange} />
  </Menu>
}

/** Which account, which machine, and Use both: the same items in a project's menu and a thread's submenu. */
function ChoiceItems({ choice, here, testId, onChange }: { choice: ToolChoice; here: string; testId: string; onChange: (patch: Patch) => void }) {
  const accounts = choice.accounts.length > 1
  const machines = choice.peers.length > 0
  const defaultId = choice.local?.server.default_account && choice.accounts.some((account) => account.id === choice.local!.server.default_account) ? choice.local.server.default_account : choice.accounts[0]?.id
  return <>
    {accounts && <>
      <MenuLabel>Account</MenuLabel>
      {choice.accounts.map((account) => <MenuItem key={account.id} id={`account:${account.id}`} testId={`${testId}-account-${account.id}`} label={account.label} detail={account.id === defaultId ? 'Default' : undefined} checked={choice.account === account.id} keepOpen onSelect={() => onChange({ account: account.id })} />)}
    </>}
    {accounts && machines && <MenuSeparator />}
    {machines && <>
      <MenuLabel>Machine</MenuLabel>
      {choice.local && <MenuItem id="host:local" testId={`${testId}-host-local`} label={here || 'This machine'} detail="This machine" checked={!choice.both && !choice.host} keepOpen onSelect={() => onChange(pickHost(null))} />}
      {choice.peers.map((peer) => <MenuItem key={peer.machine_id} id={`host:${peer.machine_id}`} testId={`${testId}-host-${peer.machine_name}`} label={peer.machine_name} detail={peer.online ? undefined : `${peer.machine_name} is offline`} disabled={!peer.online} checked={!choice.both && choice.host === peer.machine_id} keepOpen onSelect={() => onChange(pickHost(peer.machine_id))} />)}
    </>}
    {(accounts || (machines && (choice.local ? 1 : 0) + choice.peers.length > 1)) && <>
      <MenuSeparator />
      <MenuCheckboxItem id="both" testId={`${testId}-both`} label="Use both" checked={choice.both} onCheckedChange={(both) => onChange(both ? { use_both: true, host: null } : { use_both: null })} />
    </>}
  </>
}

/** Save one thread's choice in the settings of the machine that runs it. */
async function saveThreadChoice(client: KybernClient, threadId: ThreadId, name: string, patch: Patch) {
  const base = await client.call('settings.get', {})
  const gateway = base.mcp_gateway
  const saved = await client.call('settings.update', { settings: { ...base, mcp_gateway: { ...gateway, threads: withSelection(gateway?.threads, threadId, name, patch) } }, base })
  // The Settings page shows this machine's document: keep it current.
  if (client === getClient()) setSettings(saved)
}

/** Lists seen per thread, so the menu shows its Tools at once the next time it opens. */
const seen = new Map<string, McpServersListResult>()

/** The thread menu's Tools: a check per server name, or a submenu with its choices where it has some. */
export function ThreadToolsMenu({ threadId, machineId, sandbox = false }: { threadId: ThreadId; machineId?: MachineId; sandbox?: boolean }) {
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
  const choices = list?.enabled ? toolChoices(sandbox ? serversForSandbox(list) : list) : []
  if (!list || !choices.length) return null
  const change = (choice: ToolChoice, patch: Patch) => {
    const client = threadClientOrNull(threadId, machineId)
    if (!client) return
    setList((shown) => shown && patched(shown, choice, patch))
    void saveThreadChoice(client, threadId, choice.name, patch)
      .catch((error) => toastProblem(error, { action: `change ${choice.name} in this thread` }))
      .finally(() => setGeneration((value) => value + 1))
  }
  return <>
    <MenuSeparator />
    <MenuSub id="tools" testId="header-tools" icon={S.mcp} label="Tools" width={248} maxHeight={360}>
      {choices.map((choice) => hasChoices(choice)
        ? <MenuSub key={choice.name} id={`tool:${choice.name}`} testId={`header-tool-${choice.name}`} label={choice.name} hint={choice.enabled ? choiceSummary(choice, list.machine_name).split(' · ').at(-1) : 'Off'} width={240}>
            <MenuCheckboxItem id="on" testId={`header-tool-${choice.name}-on`} label="Use in this thread" checked={choice.enabled} onCheckedChange={(enabled) => change(choice, turn(choice, enabled))} />
            <MenuSeparator />
            <ChoiceItems choice={choice} here={list.machine_name} testId={`header-tool-${choice.name}`} onChange={(patch) => change(choice, patch)} />
          </MenuSub>
        : <MenuItem key={choice.name} id={`tool:${choice.name}`} testId={`header-tool-${choice.name}`} label={choice.name} detail={onlyElsewhere(choice) ?? undefined} checked={choice.enabled} keepOpen onSelect={() => change(choice, turn(choice, !choice.enabled))} />)}
    </MenuSub>
  </>
}
