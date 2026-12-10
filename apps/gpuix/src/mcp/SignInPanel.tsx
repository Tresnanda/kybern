// What a waiting gateway sign-in shows under its Settings row or thread card: the page is open in the browser, and the address the
// browser ended on can be pasted here (needed when no daemon on this computer catches the redirect, as with a browser on a computer
// without Kybern). Pasting finishes the sign-in on the daemon that holds the server.
import { useState } from 'react'
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { readClipboardText } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { finishSignIn, forgetSignIn, reopenSignIn, type PendingSignIn } from './signIn.ts'

export function SignInPanel({ sign, machineId, testId }: { sign: PendingSignIn; machineId?: MachineId | null; testId: string }) {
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
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
      <Label color={t.textSecondary} size={13} lineHeight={19} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{sign.phase === 'starting' ? 'Opening the sign-in page…' : 'Continue in your browser.'}</Label>
      {sign.url && <Button testId={`${testId}-reopen`} variant="ghost" size="sm" onClick={() => reopenSignIn(sign)}>Open page again</Button>}
      <Button testId={`${testId}-cancel`} variant="ghost" size="sm" onClick={() => forgetSignIn(sign.server, machineId)}>Cancel</Button>
    </div>
    <Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>Paste the address your browser ended on</Label>
    <TextField
      label="Paste the address your browser ended on" testId={`${testId}-address`} mono value={address} disabled={busy} placeholder="http://127.0.0.1:…/callback?code=…" width="100%"
      {...{ spellcheck: false, autocomplete: 'off' }}
      onChange={(next) => { setAddress(next); setFailure('') }} onSubmit={() => void send()}
      trailing={address.trim()
        ? <Button variant="primary" size="sm" testId={`${testId}-send`} busy={busy} disabled={busy} onClick={() => void send()}>Continue</Button>
        : <Button variant="ghost" size="sm" testId={`${testId}-paste`} label="Paste the address" onClick={() => { void readClipboardText().then((clip) => { const text = clip.trim(); if (text) setAddress(text) }) }}>Paste</Button>}
    />
    {failure && <Label color={t.warning} size={12} lineHeight={17}>{failure}</Label>}
  </div>
}
