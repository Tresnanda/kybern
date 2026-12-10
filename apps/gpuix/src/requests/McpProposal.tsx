// `kybern_mcp_propose`'s card: an agent proposes a server for the MCP gateway and nothing is added until the reader answers. It
// is built like the schedule card: the server's tile (`mcp/ServerTile.tsx`, the brand's mark for a catalog service), "Add Sentry"
// with the catalog's one line, the agent's reason, then exactly what would be added (the full address, or the command line), and
// Dismiss / Approve. A token service (GitHub) opens Settings → Tools' token step first; the token is saved with `mcp.servers.save`
// and never rides on the answer.
//
//   [◆] Add Sentry                                     1 of 2
//       Investigate errors and releases
//   Read the crash behind issue 12.
//   ┌ https://mcp.sentry.dev/mcp ───────────────────────────┐
//   Asks you to sign in to Sentry after adding
//   Dismiss                                       (Approve ⌘↵)
import { useEffect, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, McpProposalInput } from '../../../../packages/kybern-client/src/types.ts'
import { mcpProposalNeedsToken, mcpProposalNotes, mcpProposalSubtitle, mcpProposalTitle } from '../../../../packages/kybern-client/src/mcpProposals.ts'
import { Button } from '../kit/Button.tsx'
import { CATALOG, catalogServer } from '../mcp/catalog.ts'
import { ServerTile } from '../mcp/ServerTile.tsx'
import { TokenDialog } from '../mcp/TokenDialog.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { isPrimary } from '../platform/keys.ts'
import { problemSentence } from '../problems/sentence.ts'
import { callThread } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { Para } from '../transcript/kit.tsx'
import { respondApproval } from '../transcript/store.ts'
import { Label } from '../ui.tsx'
import { CardShell, CodeWell, useCardTokens, Well } from './Card.tsx'
import { keyboardAnswer } from './Panel.tsx'

export function McpProposalPanel({ approval, input, count }: { approval: ApprovalRequest; input: McpProposalInput; count: number }) {
  const { t } = useCardTokens()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const title = mcpProposalTitle(input)
  const entry = input.catalog ? CATALOG.find((item) => item.id === input.catalog!.id) ?? null : null
  const token = mcpProposalNeedsToken(input) && !!entry
  const respond = async (decision: ApprovalDecision) => {
    if (busy) return
    setBusy(true); setError('')
    try { await respondApproval(approval.id, decision) } catch (e) { setError(problemSentence(e, { action: 'send your answer' })); setBusy(false) }
  }
  const approve = () => { if (token) setAsking(true); else void respond({ decision: 'allow_once' }) }
  useEffect(() => addWindowKeyHandler((e) => {
    if (busy || asking || e.key !== 'enter' || !isPrimary(e.modifiers)) return false
    keyboardAnswer(); approve(); return true
  }), [busy, asking, token])
  // The token is saved on the thread's machine, as Settings → Tools saves it; the Allow then finds the server listed.
  const saveToken = async (value: string) => {
    await callThread(approval.thread_id, 'mcp.servers.save', { name: input.name, server: catalogServer(entry!, value) })
    setAsking(false)
    await respond({ decision: 'allow_once' })
  }
  const transport = input.server.transport
  const notes = mcpProposalNotes(input)
  return (
    <CardShell testId="mcp-proposal" stealFocus={false}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <ServerTile name={input.name} transport={transport} {...(input.catalog ? { brand: input.catalog.id } : {})} size={30} testId="mcp-proposal-tile" />
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{`Add ${title}`}</Label>
          <Label color={t.textSecondary} size={12.5} lineHeight={18} truncate>{mcpProposalSubtitle(input)}</Label>
        </div>
        {count > 1 && <Label color={t.textTertiary} size={12}>{`1 of ${count}`}</Label>}
      </div>
      {input.reason && <Para color={t.text} size={13} lineHeight={19} style={{ marginTop: 12 }}>{input.reason}</Para>}
      {transport.type === 'stdio'
        ? <CodeWell command={input.target} expanded={expanded} onToggle={() => setExpanded((open) => !open)} />
        : (
          <Well>
            <text testId="mcp-proposal-target" style={{ fontFamily: FONT_MONO, fontSize: 12, lineHeight: 18, color: t.text, minWidth: 0, userSelect: 'text' }}>{input.target}</text>
          </Well>
        )}
      {notes.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8, minWidth: 0 }}>
          {notes.map((note) => <Label key={note} color={t.textTertiary} size={12} lineHeight={17}>{note}</Label>)}
        </div>
      )}
      {error && <Label color={t.red} size={12} lineHeight={17} style={{ marginTop: 8 }}>{error}</Label>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, minHeight: 28 }}>
        <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="mcp-proposal-dismiss" disabled={busy} onClick={() => void respond({ decision: 'deny' })}>Dismiss</Button>
        <div style={{ flexGrow: 1 }} />
        <Button variant="primary" size="sm" swap onKeyboard={keyboardAnswer} kbd="⌘↵" testId="mcp-proposal-approve" disabled={busy} onClick={approve}>{busy ? 'Adding…' : token ? 'Approve…' : 'Approve'}</Button>
      </div>
      {asking && entry && <TokenDialog entry={entry} onClose={() => setAsking(false)} onSave={saveToken} />}
    </CardShell>
  )
}
