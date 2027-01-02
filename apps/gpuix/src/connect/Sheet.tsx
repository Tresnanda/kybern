// The scene in a sheet over the app: the one notice people who had Kybern before get, a sign-in from Settings or from a problem, and
// "Add a phone". Which of them it is only changes the way out; the scene is the same as in setup.
import { useEffect } from 'react'
import { useWindowSize } from '@gpuix/react'
import { GithubIcon } from '@hugeicons/core-free-icons'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { configDir } from '../environments/registry.ts'
import { glyph } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { flow, useFlow } from '../onboarding/flow.ts'
import { riseTransform } from '../onboarding/motion.tsx'
import { openMachinesSheet } from '../settings/machinesSheet.ts'
import { Label, useTheme } from '../ui.tsx'
import { offerChoice, recordOffer } from './choice.ts'
import { offerConnect } from './model.ts'
import { Picture, pictureHeight } from './Picture.tsx'
import { Details, sceneAction, sceneWayOut, sceneWords, useElsewhere, useFreshLink } from './Scene.tsx'
import { cancelSignIn, closeConnectSheet, connectFlow, connectStore, openConnectSheet, startsAtOnce, useConnect, useConnectStep, type SheetKind } from './store.ts'

const GITHUB = glyph(GithubIcon)
/** After the app connects, the notice waits this long so it never lands on the app's first frames. */
const SETTLE_MS = 1200

/** Mounted once in `App.tsx`. */
export function ConnectSheet() {
  const sheet = connectFlow.use((s) => s.sheet)
  const status = useConnect()
  useNotice()
  // Signed in to add a computer: on to what is done on that one.
  const on = sheet === 'computer' && !!status?.account
  useEffect(() => { if (on) { closeConnectSheet(); openMachinesSheet({ kind: 'add' }) } }, [on])
  return sheet && status && !on ? <Sheet sheet={sheet} status={status} /> : null
}

/** The notice, once: never over setup, and not right after it either, when somebody left setup before its last step. */
function useNotice() {
  const status = connectStore.use((s) => s.status)
  const setup = useFlow((s) => s.open || s.releasing || s.finished)
  const answer = setup ? 'none' : offerConnect({ choice: offerChoice(configDir()), status })
  useEffect(() => {
    if (answer === 'record') recordOffer(configDir(), 'signed-in')
    if (answer !== 'offer') return
    const timer = setTimeout(() => { if (!connectFlow.get().sheet && !flow.get().open) openConnectSheet('notice') }, SETTLE_MS)
    return () => clearTimeout(timer)
  }, [answer])
}

function Sheet({ sheet, status }: { sheet: SheetKind; status: ConnectStatus }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const step = useConnectStep(status, sheet === 'phone')
  useFreshLink(step)
  const words = sceneWords(step, status, useElsewhere())
  const action = sceneAction(step, status)
  const width = Math.min(560, size.width - 32)
  const picture = Math.min(width - 104, 400, Math.max(320, Math.round((size.height - 250) * 1.57)))
  const close = () => {
    // Escape, a press outside and "Not now" are the same answer.
    if (sheet === 'notice') recordOffer(configDir(), status.account ? 'signed-in' : 'later')
    closeConnectSheet()
  }
  // Back to the offer, where the sheet has one.
  const out = sceneWayOut(step, startsAtOnce(sheet) ? close : cancelSignIn)
  return <Dialog onClose={close} width={width} radius={24} testId="connect-sheet">
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', maxHeight: size.height - 32, minHeight: 0, overflowY: 'scroll', paddingLeft: 24, paddingRight: 24, paddingTop: 36, paddingBottom: 20 }}>
      <div style={{ display: 'flex', flexShrink: 0, height: pictureHeight(picture) }}><Picture step={step} width={picture} /></div>
      <div key={words.title} role="status" aria-live="polite" paintTransform={riseTransform({ y: 4, duration: 0.25 })} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0, gap: 8, width: '100%', minHeight: sheet === 'phone' && step.kind !== 'problem' ? 28 : 92, marginTop: 32 }}>
        <Label color={t.text} size={22} lineHeight={28} weight={600} style={{ textAlign: 'center' }}>{words.title}</Label>
        {words.body && <Label color={t.textSecondary} size={14} lineHeight={21} style={{ textAlign: 'center', maxWidth: 380 }}>{words.body}</Label>}
        <Details words={words} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexShrink: 0, width: '100%', marginTop: sheet === 'phone' ? 24 : 12 }}>
        {/* The one other way to add a phone, which needs no account. */}
        {sheet === 'phone' && (step.kind === 'offer' || step.kind === 'scan' || step.kind === 'problem') && <><Button size="lg" variant="ghost" testId="connect-use-code" onClick={() => { close(); showEnvironmentDialog({ kind: 'pair' }) }}>Add without GitHub</Button><div style={{ flexGrow: 1 }} /></>}
        {out ? <Button key="out" size="lg" variant={action ? 'ghost' : 'secondary'} testId={out.testId} disabled={action?.busy} onClick={out.run}>{out.label}</Button>
          : action && <Button size="lg" variant="ghost" testId="connect-later" onClick={close}>{sheet === 'notice' ? 'Not now' : 'Cancel'}</Button>}
        {action ? <Button key={action.testId} size="lg" variant="primary" testId={action.testId} busy={action.busy} icon={action.github ? GITHUB : undefined} onClick={action.run}>{action.label}</Button>
          : !out && <Button size="lg" variant={step.kind === 'connected' ? 'primary' : 'secondary'} testId="connect-done" onClick={close}>Done</Button>}
      </div>
    </div>
  </Dialog>
}
