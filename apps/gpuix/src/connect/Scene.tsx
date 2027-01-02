// The one scene of a sign-in, in setup, in the notice and in Settings: the picture, a headline and at most one sentence. It changes its
// content as the sign-in goes on; the frame around it keeps its place and draws the buttons (`sceneActions`).
import { useEffect, useRef, useState } from 'react'
import { CONNECT_SIGN_IN_ACTION } from '../../../../packages/kybern-client/src/problems.ts'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { useDetails } from '../kit/Problem.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { writeClipboardText } from '../platform/os.ts'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { S } from '../settings/glyphs.ts'
import { N } from '../nav/glyphs.ts'
import { joinedNames, renewIn, type Step } from './model.ts'
import { connectFlow, newLink, openPage, signIn } from './store.ts'

/** A name somebody gave, short enough for a headline. */
const short = (name: string, max = 40) => ([...name].length > max ? `${[...name].slice(0, max - 1).join('').trimEnd()}…` : name)

export interface SceneWords { title: string; body?: string; /** The technical text, where the words alone don't help. */ detail?: string }
export function sceneWords(step: Step, status: ConnectStatus): SceneWords {
  switch (step.kind) {
    case 'offer': return { title: 'Take your agents with you', body: 'Reach this computer from your phone or another computer. Only your devices can read what’s sent.' }
    case 'browser': return { title: 'Continue in your browser', body: 'Make sure the page shows this code.' }
    case 'scan': return { title: 'Scan with your phone’s camera' }
    case 'connected': return step.name !== null
      ? { title: `${short(step.name)} is connected` }
      : { title: 'This computer is connected', body: `Reach it from ${joinedNames(status.devices.map((device) => short(device.name)))}.` }
    case 'problem': {
      const view = describe(step.error, { action: status.account ? 'make a code for your phone' : 'sign in with GitHub' })
      return { title: view.title, body: view.body, ...(view.secondary?.id === 'copy_detail' && view.detail ? { detail: view.detail } : {}) }
    }
  }
}

export interface SceneAction { label: string; run: () => void; busy?: boolean; github?: boolean; testId: string }
/** What moves the scene on, or null where the phone does. */
export function sceneAction(step: Step, status: ConnectStatus): SceneAction | null {
  switch (step.kind) {
    case 'offer': return { label: 'Continue with GitHub', run: () => void signIn(), busy: step.busy, github: true, testId: 'connect-github' }
    case 'browser': return { label: 'Open page', run: () => openPage(step.url), testId: 'connect-open' }
    case 'problem': {
      const again = () => void (status.account ? newLink() : signIn())
      const view = describe(step.error, { action: 'sign in with GitHub' })
      // Signing in and trying again both happen on this scene.
      const here = !view.action || view.action.id === 'retry' || view.action.id === CONNECT_SIGN_IN_ACTION
      const fix = here ? undefined : problemProps(view, { retry: again }).primary
      return { label: fix?.label ?? view.action?.label ?? 'Try again', run: fix?.onClick ?? again, testId: 'connect-again' }
    }
    default: return null
  }
}

/** While a QR code is on screen there is always one that works. */
export function useFreshLink(step: Step) {
  const scanning = step.kind === 'scan'
  const link = connectFlow.use((s) => s.link)
  const asked = useRef(0)
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (!scanning) return
    let off = () => {}
    const ask = () => { asked.current = Date.now(); void newLink().finally(() => setRound((n) => n + 1)) }
    // A failed renewal leaves the old code up and is tried again, not at once.
    const wait = Math.max(link ? renewIn(link, Date.now()) : 0, asked.current ? asked.current + 10_000 - Date.now() : 0)
    const timer = setTimeout(() => {
      if (isWindowVisible()) return ask()
      off = onWindowVisibility((visible) => { if (visible) { off(); ask() } })
    }, wait)
    return () => { clearTimeout(timer); off() }
  }, [scanning, link, round])
}

/** For a browser on another computer: the one this app controls may have none. */
export function CopyLink({ step }: { step: Step }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1400); return () => clearTimeout(timer) }, [copied])
  if (step.kind !== 'browser') return null
  return <Button testId="connect-copy" variant="ghost" size="sm" swapIcon icon={copied ? N.check : S.copy} onClick={() => void writeClipboardText(step.url).then(() => setCopied(true), (error) => { toastProblem(error, { action: 'copy the link' }) })}>Copy link</Button>
}

export function Details({ words }: { words: SceneWords }) {
  const { toggle, box } = useDetails(words.detail, 'connect-problem')
  return toggle ? <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, width: '100%' }}>{toggle}{box}</div> : null
}
