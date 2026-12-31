// "Add a server" in Settings → Tools: one box to paste into. Kybern reads the link, command or JSON (`paste.ts`), shows the server
// it found and asks only for what a guide can't know: a key, a folder. Details holds the rest, and "Fill it in yourself" the whole
// form for a server nobody wrote a guide for. A guide with several servers adds them together.
import { useEffect, useState } from 'react'
import type { McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, Field, Hint } from '../kit/Dialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Dialog } from '../nav/overlay.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { useSettingsModal } from '../settings/controls.tsx'
import { pickFolder } from '../settings/external.ts'
import { joinCommand } from '../shared/commandLine.ts'
import { Label, useTheme } from '../ui.tsx'
import { shownName } from './catalog.ts'
import { toolsClient, useToolsMachine } from './machine.ts'
import { draftErrors, emptyDraft, hasErrors, serverFromDraft, type ServerDraft } from './model.ts'
import { fillBlanks, readPasted, type Blank, type PastedServer } from './paste.ts'
import { detailErrors, neededRows, NeededValues, ServerDetails } from './ServerDialog.tsx'
import { ServerTile } from './ServerTile.tsx'

/** Someone typing is not told what is wrong with every letter. */
const SAY_AFTER = 700

export function AddServer({ taken, onClose, onAdded }: { taken: readonly string[]; onClose: () => void; onAdded: (list: McpServersListResult, names: string[]) => void }) {
  const machine = useToolsMachine()
  useSettingsModal(true)
  const [text, setText] = useState('')
  const [servers, setServers] = useState<PastedServer[]>([])
  const [problem, setProblem] = useState('')
  const [said, setSaid] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [byHand, setByHand] = useState(false)
  const [details, setDetails] = useState(false)
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  useEffect(() => {
    if (!problem) { setSaid(''); return }
    const timer = setTimeout(() => setSaid(problem), SAY_AFTER)
    return () => clearTimeout(timer)
  }, [problem])
  const read = (next: string) => {
    const pasted = readPasted(next, taken)
    setText(next); setServers(pasted.servers); setProblem(pasted.problem ?? ''); setValues({}); setTried(false); setError(null)
  }
  const change = (at: number, patch: Partial<ServerDraft>) => { setServers((all) => all.map((server, i) => (i === at ? { ...server, draft: { ...server.draft, ...patch } } : server))); setError(null) }
  const others = (at: number) => [...taken, ...servers.filter((_, i) => i !== at).map((server) => server.draft.name)]
  const only = servers.length === 1 ? servers[0]! : null
  const complete = servers.length > 0 && servers.every((server) => server.blanks.every((blank) => values[blank.text]?.trim()) && neededRows(server.draft).every((row) => row.value.trim()))
  const add = async () => {
    if (busy || !servers.length || !byHand && !complete) return
    setTried(true)
    const bad = servers.findIndex((server, i) => hasErrors(draftErrors(server.draft, others(i))))
    if (bad >= 0) { if (hasErrors(detailErrors(servers[bad]!.draft, draftErrors(servers[bad]!.draft, others(bad))))) setDetails(true); return }
    setBusy(true); setError(null)
    const names: string[] = []
    let list: McpServersListResult | null = null
    try {
      for (const server of servers) {
        const name = server.draft.name.trim()
        try { list = await toolsClient(machine).call('mcp.servers.save', { name, server: serverFromDraft(fillBlanks(server, values)) }) }
        // What was added stays added; the sheet keeps the ones that are left.
        catch (e) { setServers((all) => all.filter((item) => !names.includes(item.draft.name.trim()))); setError(failure(`add ${name}`, e)); return }
        names.push(name)
      }
      if (list) onAdded(list, names)
    } finally { setBusy(false) }
  }
  return <Dialog onClose={onClose} width={560} testId="mcp-add-dialog">
    <DialogHeader title="Add a server" onClose={onClose} />
    <DialogBody footer scroll>
      {!byHand && <TextArea testId="mcp-paste" label="Link, command or JSON" autoFocus placeholder="Paste its link, its command, or the JSON from its setup guide" value={text} onChange={read} width="100%" minRows={3} maxRows={6} {...{ spellcheck: false }} />}
      {!byHand && said && <Hint>{said}</Hint>}
      {!byHand && servers.map((server, i) => <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <FoundServer draft={fillBlanks({ ...server, blanks: server.blanks.filter((blank) => blank.kind !== 'secret') }, values)} onRemove={servers.length > 1 ? () => setServers((all) => all.filter((_, at) => at !== i)) : undefined} />
        {server.blanks.map((blank) => <BlankField key={blank.text} blank={blank} here={!machine} value={values[blank.text] ?? ''} onChange={(value) => setValues((all) => ({ ...all, [blank.text]: value }))} onSubmit={() => void add()} />)}
        <NeededValues draft={server.draft} errors={draftErrors(server.draft, others(i))} tried={tried} onChange={(patch) => change(i, patch)} onSubmit={() => void add()} />
      </div>)}
      {!byHand && only && <Disclosure testId="mcp-server-details" label="Details" open={details} toggle={() => setDetails(!details)} />}
      {only && (byHand || details) && <ServerDetails draft={only.draft} errors={draftErrors(only.draft, taken)} tried={tried} onChange={(patch) => change(0, patch)} onSubmit={() => void add()} />}
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-server-save-problem" />}
    </DialogBody>
    <DialogFooter>
      {!byHand && !text.trim() && <div style={{ display: 'flex', flexGrow: 1 }}><Button size="lg" variant="ghost" testId="mcp-add-by-hand" onClick={() => { setByHand(true); setServers([{ draft: emptyDraft(), blanks: [] }]) }}>Fill it in yourself</Button></div>}
      <Button size="lg" testId="mcp-server-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-server-save" busy={busy} disabled={busy || !byHand && !complete} onClick={() => void add()}>{servers.length > 1 ? `Add ${servers.length} servers` : 'Add server'}</Button>
    </DialogFooter>
  </Dialog>
}

/** The server Kybern read: its mark, its name, and where it is or what it runs. */
function FoundServer({ draft, onRemove }: { draft: ServerDraft; onRemove?: () => void }) {
  const t = useTheme()
  const c = useControls()
  const server = serverFromDraft(draft)
  const { transport } = server
  const line = transport.type === 'http' ? transport.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : joinCommand([transport.command, ...(transport.args ?? [])])
  return <div testId={`mcp-pasted-${draft.name}`} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 10, borderRadius: 14, backgroundColor: c.chip.bg }}>
    <ServerTile name={draft.name} transport={transport} />
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{shownName({ name: draft.name, server })}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={17} truncate>{line}</Label>
    </div>
    {onRemove && <IconButton icon={N.x} quiet size="sm" label={`Leave out ${draft.name}`} testId={`mcp-pasted-remove-${draft.name}`} onClick={onRemove} />}
  </div>
}

/** A stand-in from the guide (`YOUR_API_KEY`, `/path/to/folder`), asked for in words. */
function BlankField({ blank, here, value, onChange, onSubmit }: { blank: Blank; here: boolean; value: string; onChange: (value: string) => void; onSubmit: () => void }) {
  return <Field label={blank.label}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`mcp-blank-${blank.text}`} label={blank.label} size="lg" secure={blank.kind === 'secret'} placeholder={blank.kind === 'folder' ? 'Which folder it may use' : 'Paste it here'} value={value} {...{ spellcheck: false, autocomplete: 'off' }} onChange={onChange} onSubmit={onSubmit} width="100%" />
      {blank.kind === 'folder' && here && <Button size="lg" testId={`mcp-blank-choose-${blank.text}`} onClick={() => void pickFolder().then((folder) => { if (folder) onChange(folder) })}>Choose…</Button>}
    </div>
  </Field>
}
