// The one scene of a sign-in, in setup, in the notice and in Settings: the picture, a headline and at most one sentence. It changes its
// content as the sign-in goes on; the frame around it keeps its place and draws the buttons (`sceneAction`, `sceneWayOut`).
import { useEffect, useRef, useState } from 'react'
import { CONNECT_SIGN_IN_ACTION } from '../../../../packages/kybern-client/src/problems.ts'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { useDetails } from '../kit/Problem.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { useEnvironment } from '../shell/environment.ts'
import { getClient } from '../state.ts'
import { joinedNames, renewIn, shortName, type Step } from './model.ts'
import { answerSignIn, connectFlow, newLink, openPage, signIn } from './store.ts'

/** What to call the computer that signs in, where it isn't the one the person sits at: the app may be at a daemon elsewhere. */
export function useElsewhere(): string | null {
  const { local, name } = useEnvironment()
  return local ? null : getClient()?.info?.hostname ?? name
}

export interface SceneWords { title: string; body?: string; /** The technical text, where the words alone don't help. */ detail?: string }
export function sceneWords(step: Step, status: ConnectStatus, elsewhere: string | null): SceneWords {
  const it = elsewhere === null ? null : shortName(elsewhere)
  switch (step.kind) {
    case 'offer': return { title: 'Take your agents with you', body: `Reach ${it ?? 'this computer'} from your phone or another computer. Only your devices can read what’s sent.` }
    case 'browser': return { title: 'Finish in your browser' }
    case 'question': return { title: `Signed in as @${step.account.login}`, body: 'Is this you?' }
    case 'allow': return { title: `Allow ${it ?? 'this computer'} on ${step.machines.length === 1 ? shortName(step.machines[0]!) : 'one you use already'}`, body: 'Open Kybern there and check that it shows this code.' }
    case 'scan': return { title: 'Scan with your phone’s camera' }
    case 'connected': return step.name !== null
      ? { title: `${shortName(step.name)} is connected` }
      : { title: `${it ?? 'This computer'} is connected`, body: `Reach it from ${joinedNames(status.devices.map((device) => shortName(device.name)))}.` }
    case 'problem': {
      const view = describe(step.error, { action: status.account ? 'make a code for your phone' : 'sign in with GitHub' })
      return { title: view.title, body: view.body, ...(view.secondary?.id === 'copy_detail' && view.detail ? { detail: view.detail } : {}) }
    }
  }
}

export interface SceneAction { label: string; run: () => void; busy?: boolean; github?: boolean; testId: string; /** Only a press counts, Return doesn't. */ deliberate?: boolean }
/** What moves the scene on, or null where the phone does. */
export function sceneAction(step: Step, status: ConnectStatus): SceneAction | null {
  switch (step.kind) {
    case 'offer': return { label: 'Continue with GitHub', run: () => void signIn(), busy: step.busy, github: true, testId: 'connect-github' }
    case 'browser': return { label: 'Open browser again', run: () => openPage(step.url), testId: 'connect-open' }
    case 'question': return { label: 'Yes, it’s me', run: () => void answerSignIn(step.account.id, true), busy: step.busy, testId: 'connect-yes', deliberate: true }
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

/** The way out of a sign-in that is under way, in the place of the frame's own. `cancel`: what the frame does with "Cancel". */
export function sceneWayOut(step: Step, cancel: () => void): SceneAction | null {
  switch (step.kind) {
    case 'browser': case 'allow': return { label: 'Cancel', run: cancel, testId: 'connect-cancel' }
    case 'question': return { label: 'No', run: () => void answerSignIn(step.account.id, false), testId: 'connect-no' }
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

export function Details({ words }: { words: SceneWords }) {
  const { toggle, box } = useDetails(words.detail, 'connect-problem')
  return toggle ? <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, width: '100%' }}>{toggle}{box}</div> : null
}
