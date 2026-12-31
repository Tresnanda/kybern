// What a waiting gateway sign-in shows under its Settings row or thread card: "Open page again" and Cancel, and, when no daemon on this
// computer catches the browser's redirect (a browser on a computer without Kybern, an older daemon, a busy port), a field for the
// address the browser ended on. Pasting finishes the sign-in on the daemon that holds the server.
import { useState } from 'react'
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { readClipboardText } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { finishSignIn, forgetSignIn, reopenSignIn, type PendingSignIn } from './signIn.ts'
import { RowDetail } from '../settings/type.tsx'

export function SignInPanel({ sign, machineId, testId, status = false }: { sign: PendingSignIn; machineId?: MachineId | null; testId: string; /** Say what is happening on the first line (a surface whose own line doesn't). */ status?: boolean }) {
  const t = useTheme()
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const send = async () => {
    const value = address.trim()
    if (busy || !value) return
    setBusy(true); setFailure('')
    try { await finishSignIn(sign.server, machineId, value); setAddress('') }
    catch (error) { setFailure(problemSentence(error, { action: `sign in to ${sign.server}` })) }
    finally { setBusy(false) }
  }
  const paste = sign.phase === 'waiting' && !sign.caught
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 24 }}>
      {status && <RowDetail style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingRight: 4 }}>{sign.phase === 'starting' ? 'Opening the sign-in page…' : 'Waiting for your browser…'}</RowDetail>}
      {sign.url && <Button testId={`${testId}-reopen`} variant="ghost" size="sm" onClick={() => reopenSignIn(sign)}>Open page again</Button>}
      <Button testId={`${testId}-cancel`} variant="ghost" size="sm" onClick={() => forgetSignIn(sign.server, machineId)}>Cancel</Button>
    </div>
    {paste && <TextField
      label="Address your browser ended on" testId={`${testId}-address`} mono value={address} disabled={busy} placeholder="Paste the address your browser ended on" width="100%"
      {...{ spellcheck: false, autocomplete: 'off' }}
      onChange={(next) => { setAddress(next); setFailure('') }} onSubmit={() => void send()}
      trailing={address.trim()
        ? <Button variant="primary" size="sm" testId={`${testId}-send`} busy={busy} disabled={busy} onClick={() => void send()}>Continue</Button>
        : <Button variant="ghost" size="sm" testId={`${testId}-paste`} label="Paste the address" onClick={() => { void readClipboardText().then((clip) => { const text = clip.trim(); if (text) setAddress(text) }) }}>Paste</Button>}
    />}
    {failure && <Label color={t.warning} size={12} lineHeight={17}>{failure}</Label>}
  </div>
}
