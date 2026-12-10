// Adding GitHub from the catalog: its MCP server registers no apps, so it takes a token the person makes on GitHub. The token
// is saved as a secret `Authorization` header: the daemon's secret store keeps it, agents never see it.
import { useState } from 'react'
import { DialogBody, DialogFooter, Field, Hint } from '../environments/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { openExternal } from '../settings/external.ts'
import { useSettingsModal } from '../settings/controls.tsx'
import { S } from '../settings/glyphs.ts'
import { GITHUB_TOKEN_SCOPES, GITHUB_TOKEN_URL, type CatalogEntry } from './catalog.ts'

export function TokenDialog({ entry, onClose, onSave }: { entry: CatalogEntry; onClose: () => void; onSave: (token: string) => Promise<void> }) {
  useSettingsModal(true)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const save = async () => {
    if (busy || !token.trim()) return
    setBusy(true); setError(null)
    try { await onSave(token.trim()) } catch (e) { setError(failure(`add ${entry.name}`, e)) } finally { setBusy(false) }
  }
  return <Dialog onClose={onClose} width={460} testId="mcp-token-dialog">
    <DialogHeader title={`Add ${entry.name}`} onClose={onClose} />
    <DialogBody footer>
      <Hint>{`${entry.name} signs in with a personal access token. Kybern keeps it; agents never see it.`}</Hint>
      <Field label="Token">
        <TextField testId="mcp-token" label="Token" secure mono autoFocus placeholder="github_pat_…" value={token} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => { setToken(value); setError(null) }} onSubmit={() => void save()} width="100%" />
        <Hint>{GITHUB_TOKEN_SCOPES}</Hint>
      </Field>
      <div style={{ display: 'flex' }}>
        <Button testId="mcp-token-create" variant="ghost" size="sm" accent iconAfter={S.externalLink} onClick={() => void openExternal(GITHUB_TOKEN_URL).catch((e) => setError(failure('open GitHub', e)))}>Create a token on GitHub</Button>
      </div>
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-token-problem" />}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" testId="mcp-token-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-token-save" busy={busy} disabled={busy || !token.trim()} onClick={() => void save()}>{`Add ${entry.name}`}</Button>
    </DialogFooter>
  </Dialog>
}
