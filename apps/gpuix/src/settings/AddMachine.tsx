// "Add a machine": every way to add one, in a sheet. The code another machine shows; the connections this computer already has
// (SSH, paired, seen on the tailnet); an SSH host or address of your own, in its own dialog; and a code to enter elsewhere.
import { useState, useSyncExternalStore } from 'react'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Hint } from '../kit/Dialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { MachineSetupList } from '../machines/MachineSetup.tsx'
import { joinByCode, showCode } from '../machines/network.ts'
import { Dialog } from '../nav/overlay.tsx'
import { problemLine } from '../problems/describe.ts'
import { toast } from '../shell/toasts.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, useSettingsModal } from './controls.tsx'
import { SheetRows } from '../kit/SheetRows.tsx'

let open = false
const listeners = new Set<() => void>()
const change = (next: boolean) => { if (open === next) return; open = next; for (const listener of listeners) listener() }
export const openAddMachine = () => change(true)
export const closeAddMachine = () => change(false)
export const useAddMachine = () => useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => open)

export function AddMachineSheet() {
  const t = useTheme()
  useSettingsModal(true)
  const [code, setCode] = useState('')
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [shown, setShown] = useState<{ code: string; endpoints: string[] } | null>(null)
  const ready = /^\d{6}$/.test(code.trim()) && !!address.trim()
  /** Both copied together from the other machine: pasting into either field fills both. */
  const fill = (text: string, own: (value: string) => void) => {
    const digits = /(?:^|\D)(\d{6})(?!\d)/.exec(text)?.[1], link = /https?:\/\/\S+/.exec(text)?.[0]
    if (digits && link) { setCode(digits); setAddress(link) } else own(text)
  }
  const add = async () => {
    if (!ready || busy) return
    setError(''); setBusy(true)
    try { const card = await joinByCode(code, address); toast.success(`Added ${card.name}`); closeAddMachine() } catch (e) { setError(problemLine(e, { action: 'add that machine' })) } finally { setBusy(false) }
  }
  const show = async () => {
    setError('')
    try { const result = await showCode(); setShown({ code: result.code, endpoints: result.endpoints }) } catch (e) { setError(problemLine(e, { action: 'make a code' })) }
  }
  return <Dialog onClose={closeAddMachine} width={520} testId="machines-add-dialog">
    <DialogHeader title="Add a machine" description="Show a code on the other machine or run kybern machines code." onClose={closeAddMachine} />
    <DialogBody footer scroll>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <TextField testId="machines-code" label="Code" size="lg" width={110} mono autoFocus value={code} onChange={(value) => fill(value, setCode)} placeholder="123456" onSubmit={() => void add()} />
        <TextField testId="machines-address" label="Address" size="lg" width="100%" shell={{ flexGrow: 1 }} value={address} onChange={(value) => fill(value, setAddress)} placeholder="https://machine.ts.net" onSubmit={() => void add()} />
      </div>
      {error && <ErrorText testId="machines-error">{error}</ErrorText>}
      <SheetRows>
        <Row title="Over SSH or an address"><Button testId="machines-add-ssh" size="sm" label="Add a machine over SSH or an address" onClick={() => { closeAddMachine(); showEnvironmentDialog({ kind: 'add' }) }}>Set up…</Button></Row>
        {shown
          ? <Row title="Enter this on the other machine" description={<div testId="machines-shown-code" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <Label color={t.text} size={22} lineHeight={28} weight={600} font={FONT_MONO}>{shown.code}</Label>
            <Hint>{shown.endpoints.length ? shown.endpoints.join(' · ') : 'No reachable address yet.'}</Hint>
            <Hint>The code works for ten minutes.</Hint>
          </div>} />
          : <Row title="Show a code for this machine"><Button testId="machines-show-code" size="sm" label="Show a code for this machine" onClick={() => void show()}>Show code</Button></Row>}
      </SheetRows>
      <MachineSetupList />
    </DialogBody>
    <DialogFooter><Button size="lg" onClick={closeAddMachine}>Cancel</Button><Button testId="machines-add" size="lg" variant="primary" disabled={!ready || busy} busy={busy} onClick={() => void add()}>Add machine</Button></DialogFooter>
  </Dialog>
}
