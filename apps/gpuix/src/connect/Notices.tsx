// What the other devices of the account do, while the app is open: one that signed in is said once, with Remove; one that waits for
// approval asks at the top right until somebody answers on any computer. And the one confirmation for removing either.
import { useEffect, useState } from 'react'
import type { ConnectJoined, ConnectKind, ConnectWaiting } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { CornerCard, CornerLayer } from '../kit/CornerCard.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText } from '../kit/Dialog.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { Dialog } from '../nav/overlay.tsx'
import { useFlow } from '../onboarding/flow.ts'
import { createStore } from '../onboarding/store.ts'
import { problemLine } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { revokeLeft } from '../settings/access.ts'
import { useSettingsModal } from '../settings/controls.tsx'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { joinedNames } from './model.ts'
import { connectFlow, decideDevice, removeFromConnect, setConnect, useConnect } from './store.ts'

/** Mounted once in `App.tsx`. */
export function ConnectNotices() {
  const setup = useFlow((s) => s.open || s.releasing)
  const { target } = removal.use((s) => s)
  return <>
    {!setup && <Joined />}
    {!setup && <Waiting />}
    {target && <RemoveDialog key={target.id} {...target} />}
  </>
}

// ---- "Pixel 9 signed in" ----

const NONE: readonly ConnectJoined[] = []
/** One toast for everything that is new, until the person closes it. The daemon is told once it was on a visible window. */
function Joined() {
  const joined = useConnect()?.joined ?? NONE
  const scanning = connectFlow.use((s) => s.sheet !== null)
  const [visible, setVisible] = useState(isWindowVisible)
  useEffect(() => onWindowVisibility(setVisible), [])
  useEffect(() => {
    if (!joined.length || !visible || scanning) return
    const one = joined.length === 1 ? joined[0]! : null
    toast.info(`${joinedNames(joined.map((item) => item.name))} signed in`, {
      id: 'connect-joined', duration: Infinity,
      action: one ? { label: 'Remove', onClick: () => askToRemove(one) } : { label: 'Show', onClick: () => openMachines(joined.some((item) => item.kind === 'device') ? 'Phones and tablets' : 'Computers') },
    })
    void setConnect({ seen: joined.map((item) => item.id) }).catch(() => {})
  }, [joined, visible, scanning])
  return null
}

const openMachines = (section: string) => { void import('../settings/SettingsScreen.tsx').then(({ openSettings }) => openSettings({ tab: 'machines', section })).catch(() => {}) }
export const openConnectSettings = () => openMachines('Kybern Connect')

// ---- a device that waits ----

function Waiting() {
  const waiting = useConnect()?.waiting ?? []
  const first = waiting[0]
  const [last, setLast] = useState<ConnectWaiting | undefined>(first)
  if (first && first !== last) setLast(first)
  const shown = first ?? last
  return shown ? <CornerLayer show={!!first}><WaitingCard key={shown.device_id} device={shown} /></CornerLayer> : null
}

export function WaitingCard({ device }: { device: ConnectWaiting }) {
  const t = useTheme()
  return <CornerCard testId="connect-waiting" title={`Allow ${device.name}?`} body="Allow it only if it shows this code.">
    <Label color={t.text} size={28} lineHeight={34} weight={600} style={{ textAlign: 'center' }}>{device.code}</Label>
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><Decide device={device} /></div>
  </CornerCard>
}

export function Decide({ device }: { device: ConnectWaiting }) {
  const [busy, setBusy] = useState<boolean | null>(null)
  const decide = (allow: boolean) => {
    setBusy(allow)
    void decideDevice(device.device_id, allow).catch((error) => toastProblem(error, { action: allow ? `allow ${device.name}` : `turn ${device.name} away` })).finally(() => setBusy(null))
  }
  return <>
    <Button testId={`connect-deny-${device.device_id}`} size="sm" disabled={busy !== null} onClick={() => decide(false)}>Don’t allow</Button>
    <Button testId={`connect-allow-${device.device_id}`} size="sm" variant="primary" busy={busy === true} disabled={busy === false} onClick={() => decide(true)}>Allow</Button>
  </>
}

// ---- removing one ----

interface Target { /** `pairing`: a phone that isn't on the account; its access is its tokens. */ kind: ConnectKind | 'pairing'; id: string; name: string; /** Pairings of this phone that go with it. */ tokens?: readonly string[] }
const removal = createStore<{ target: Target | null }>({ target: null })
export const askToRemove = ({ kind, id, name, tokens }: Target) => removal.set({ target: { kind, id, name, ...(tokens ? { tokens } : {}) } })

function RemoveDialog({ kind, id, name, tokens = [] }: Target) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useSettingsModal(true)
  const close = () => removal.set({ target: null })
  const remove = async () => {
    setBusy(true); setError('')
    try {
      if (tokens.length) await revokeLeft(tokens)
      if (kind !== 'pairing') await removeFromConnect(kind, id)
      toast.dismiss('connect-joined'); close()
    } catch (e) { setError(problemLine(e, { action: `remove ${name}` })); setBusy(false) }
  }
  return <Dialog onClose={close} width={440} busy={busy} testId="connect-remove-dialog">
    <DialogHeader title={`Remove ${name}?`} description={kind === 'machine'
      ? 'Your phones and other computers can’t reach it any more. Its projects and threads stay on it.'
      : 'It can’t reach your computers any more.'} onClose={close} />
    {error && <DialogBody><ErrorText testId="connect-remove-error">{error}</ErrorText></DialogBody>}
    <DialogFooter><Button size="lg" onClick={close}>Cancel</Button><Button size="lg" variant="destructive" testId="connect-remove-confirm" busy={busy} onClick={() => void remove()}>Remove</Button></DialogFooter>
  </Dialog>
}
