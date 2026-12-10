// A server the thread's sessions reach through the MCP gateway needs a sign-in (`mcp_sign_in_requested`). Drawn like a page row
// (`PageRow.tsx`): a quiet line under the turn with Dismiss and Sign in; while the browser is open it shows the paste field
// (`mcp/SignInPanel.tsx`). Signed in, or dismissed, it keeps one muted line.
import { useEffect, useState } from 'react'
import type { McpSignInRequest, McpSignInResolution, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { SignInPanel } from '../mcp/SignInPanel.tsx'
import { forgetSignIn, signInTo, usePendingSignIn } from '../mcp/signIn.ts'
import { problemSentence } from '../problems/sentence.ts'
import { callThread, machineOfThreadId } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'

export function McpSignInRow({ threadId, request, resolution }: { threadId: ThreadId; request: McpSignInRequest; resolution: McpSignInResolution | null }) {
  const t = useTheme()
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState('')
  // The list that holds the server: the machine the request names, else the thread's own.
  const holder = request.machine_id ?? machineOfThreadId(threadId)
  const sign = usePendingSignIn(request.server, holder)
  useEffect(() => { if (resolution) forgetSignIn(request.server, holder) }, [resolution, request.server, holder])
  const dismiss = async () => {
    if (dismissing) return
    setDismissing(true); setError('')
    try { await callThread(threadId, 'mcp.signin.dismiss', { thread_id: threadId, request_id: request.id }) }
    catch (e) { setError(problemSentence(e, { action: 'dismiss the sign-in' })) }
    finally { setDismissing(false) }
  }
  const on = request.machine_name ? ` on ${request.machine_name}` : ''
  const line = resolution === 'signed_in' ? `Signed in to ${request.server}${on}` : resolution === 'dismissed' ? `Dismissed sign-in to ${request.server}${on}` : `Sign in to ${request.server}${on}`
  const settled = !!resolution
  return (
    <div testId={`mcp-sign-in-row:${request.id}`} role="status" style={{ display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 8, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28, minWidth: 0 }}>
        <Icon source={resolution === 'signed_in' ? T.check : T.key} size={14} color={settled ? t.textTertiary : t.textSecondary} />
        <Label color={settled ? t.textTertiary : t.textSecondary} size={13} lineHeight={19} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{line}</Label>
        {!settled && <Button testId="mcp-sign-in-row-dismiss" variant="ghost" size="sm" busy={dismissing} disabled={dismissing} onClick={() => void dismiss()}>Dismiss</Button>}
        {!settled && <Button testId="mcp-sign-in-row-sign-in" variant="primary" size="sm" busy={sign?.phase === 'starting'} disabled={!!sign} onClick={() => void signInTo(request.server, holder)}>Sign in</Button>}
      </div>
      {error && <div style={{ display: 'flex', paddingLeft: 22 }}><Label color={t.warning} size={12} lineHeight={17}>{error}</Label></div>}
      {sign && !settled && <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 22, paddingTop: 2, minWidth: 0 }}><SignInPanel sign={sign} machineId={holder} testId="mcp-sign-in-row-panel" /></div>}
    </div>
  )
}
