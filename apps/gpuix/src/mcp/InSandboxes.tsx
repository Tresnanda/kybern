// A server's switch for agents in sandboxes. Left alone it follows the daemon's rule: servers on the internet yes, programs on
// this computer and addresses of its network no. The switch always shows which of the two it is.
import { serverInSandboxes } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import { SANDBOXES_FEATURE, type McpServer } from '../../../../packages/kybern-client/src/types.ts'
import { Collapse } from '../motion/kit.tsx'
import { Switch } from '../kit/Switch.tsx'
import { machineHub } from '../machines/index.ts'
import { useSandboxesOn } from '../sandboxes/store.ts'
import { useResource } from '../settings/resource.ts'
import { Label, useTheme } from '../ui.tsx'
import { featuresOfMachine, useToolsMachine } from './machine.ts'
import { RowDetail } from '../settings/type.tsx'

/** Whether the machine Tools shows has sandboxes. */
function useSandboxesThere(): boolean {
  const machine = useToolsMachine()
  const here = useSandboxesOn()
  const able = !!machine && !!featuresOfMachine(machine)?.includes(SANDBOXES_FEATURE)
  const settings = useResource('settings.get', {}, able, machine)
  return machine ? able && !!settings.data?.sandboxes?.enabled : here
}

export function InSandboxes({ server, onChange }: { server: Pick<McpServer, 'in_sandboxes' | 'transport'>; onChange: (in_sandboxes: boolean | undefined) => void }) {
  const t = useTheme()
  const machine = useToolsMachine()
  if (!useSandboxesThere()) return null
  const usual = serverInSandboxes({ transport: server.transport })
  const on = serverInSandboxes(server)
  const computer = machine ? machineHub().set.displayName(machine) : 'this computer'
  const meaning = server.transport.type === 'stdio'
    ? `Through it they can read and change ${server.transport.cwd ? 'files' : 'your project’s folder'} on ${computer}.`
    : `Through it they can reach the network of ${computer}.`
  return <div style={{ display: 'flex', flexDirection: 'column' }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 28 }}>
      <Label color={t.text} size={13} lineHeight={19.5}>Available to agents in sandboxes</Label>
      <Switch testId="mcp-server-in-sandboxes" aria-label="Available to agents in sandboxes" checked={on} onCheckedChange={(next) => onChange(next === usual ? undefined : next)} />
    </div>
    <Collapse open={on && !usual}><div testId="mcp-server-in-sandboxes-note" style={{ display: 'flex', paddingTop: 2, paddingRight: 48 }}><RowDetail style={{ flexShrink: 1, minWidth: 0, whiteSpace: 'normal' }}>{meaning}</RowDetail></div></Collapse>
  </div>
}
