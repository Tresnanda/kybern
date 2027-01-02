// The last step of setup, where Kybern Connect can be used: sign in with GitHub, then the code for the phone, on one scene whose picture
// and words change (`connect/Scene.tsx`). "Not now" and "Start building" end setup from anywhere in it, and the offer never comes back.
import { useWindowSize } from '@gpuix/react'
import { GithubIcon } from '@hugeicons/core-free-icons'
import { recordOffer } from '../connect/choice.ts'
import { Picture, pictureHeight } from '../connect/Picture.tsx'
import { Details, sceneAction, sceneWayOut, sceneWords, useElsewhere, useFreshLink } from '../connect/Scene.tsx'
import { cancelSignIn, connectStore, useConnect, useConnectStep } from '../connect/store.ts'
import { configDir } from '../environments/registry.ts'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TITLEBAR } from '../nav/TitleBar.tsx'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { Label, useTheme } from '../ui.tsx'
import { Cta, ctaForeground } from './Cta.tsx'
import { finishFlow, goFrom } from './flow.ts'
import { In, riseTransform } from './motion.tsx'
import { getImportSummary } from './projectsStore.ts'
import { SceneHeading, useScenePrimary } from './sceneKit.tsx'

const GITHUB = glyph(GithubIcon)
const SIDE_PAD = 32

export function ConnectScene() {
  const status = useConnect()
  // The step is only reached with an answer; a daemon that goes away meanwhile leaves the last one up.
  return status ? <Scene status={status} /> : null
}

function Scene({ status }: { status: ConnectStatus }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900
  const step = useConnectStep(status)
  useFreshLink(step)
  const words = sceneWords(step, status, useElsewhere())
  const action = sceneAction(step, status)
  // These headlines are whole sentences: smaller, they stay on one line.
  const heading = width < 640 || step.kind === 'problem' || step.kind === 'allow' ? 32 : 40
  // What the words and the buttons leave of the window, and never so small that a phone can't read the code.
  const picture = Math.min(460, width - SIDE_PAD * 2 - 48, Math.max(340, Math.round((height - TITLEBAR - 300) * 1.57)))
  const done = () => {
    cancelSignIn()
    recordOffer(configDir(), connectStore.get().status && status.account ? 'signed-in' : 'later')
    finishFlow('built', getImportSummary().recentProjectId)
  }
  const out = sceneWayOut(step, cancelSignIn)
  const back = () => { cancelSignIn(); goFrom('connect', 'prefs') }
  useScenePrimary('connect', action ? (action.busy || action.deliberate ? null : action.run) : out ? null : done)
  return (
    <div testId="onboarding-connect-step" style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', flexDirection: 'column', overflowY: 'scroll' }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flexShrink: 0, minHeight: height, paddingTop: TITLEBAR + 8, paddingBottom: 32, paddingLeft: SIDE_PAD, paddingRight: SIDE_PAD }}>
        <In delay={0.1} y={14} style={{ height: pictureHeight(picture) }}><Picture step={step} width={picture} /></In>
        <div style={{ height: 40 }} />
        <SceneHeading id="connect" label={words.title}>
          <div key={words.title} role="status" aria-live="polite" paintTransform={riseTransform({ y: 6, duration: 0.3 })} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, minHeight: 46 + 10 + 62, width: Math.min(560, width - SIDE_PAD * 2) }}>
            <Label color={t.text} size={heading} lineHeight={Math.round(heading * 1.15)} font="Cal Sans" style={{ textAlign: 'center' }}>{words.title}</Label>
            {words.body && <Label color={t.textSecondary} size={16} lineHeight={24} style={{ textAlign: 'center', maxWidth: 440 }}>{words.body}</Label>}
            <Details words={words} />
          </div>
        </SceneHeading>
        <div style={{ height: 16 }} />
        <In delay={0.3} y={10} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: Math.min(560, width - SIDE_PAD * 2) }}>
          <Button testId="onboarding-connect-back" variant="ghost" size="lg" icon="arrowLeft" onClick={back}>Back</Button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {out ? <Button key="out" testId={out.testId} variant={action ? 'ghost' : 'secondary'} size="lg" disabled={action?.busy} onClick={out.run}>{out.label}</Button>
              : action && <Button testId="onboarding-connect-later" variant="ghost" size="lg" onClick={done}>Not now</Button>}
            {action
              ? <Cta key={action.testId} testId={action.testId} busy={action.busy} arrow={false} onClick={action.run} lead={action.github ? <Icon source={GITHUB} size={17} color={ctaForeground(t)} style={{ pointerEvents: 'none' }} /> : undefined}>{action.label}</Cta>
              : !out && <Cta testId="onboarding-done" onClick={done}>Start building</Cta>}
          </div>
        </In>
      </div>
    </div>
  )
}
