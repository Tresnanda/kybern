// The picture of the Connect scene: this computer, with the sign-in page's waves on its screen, and the phone beside it. What the
// person needs next is on the computer's screen (the browser, then the QR code), so the picture does the explaining. The same family as
// the page in the browser (`services/connect/src/pages.ts`): grey waves and a sign when nothing came of it.
import { fileURLToPath } from 'node:url'
import { useMemo, type ReactNode } from 'react'
import { pairingQrMatrix, pairingQrSvg } from '../environments/qr.ts'
import { GithubIcon } from '@hugeicons/core-free-icons'
import { glyph, Icon } from '../icons.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Presence } from '../motion/Presence.tsx'
import { EASE } from '../motion/tokens.ts'
import { N } from '../nav/glyphs.ts'
import { riseTransform } from '../onboarding/motion.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import type { Step } from './model.ts'

const asset = (name: string) => fileURLToPath(new URL(`../assets/connect/${name}.jpg`, import.meta.url))
const WAVES = { light: asset('waves-light'), dark: asset('waves-dark'), lightOff: asset('waves-light-off'), darkOff: asset('waves-dark-off') }

const GITHUB = glyph(GithubIcon)
const RATIO = 16 / 10.2
/** The computer's screen and its base. */
export const pictureHeight = (width: number) => Math.round(width / RATIO) + BASE
const BASE = 11
const BEZEL = 8

function Waves({ off = false }: { off?: boolean }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  return <img src={off ? (dark ? WAVES.darkOff : WAVES.lightOff) : dark ? WAVES.dark : WAVES.light} objectFit="cover" style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
}

/** What is on a screen, in its own small window. A change arrives from a little smaller; Reduce Motion fades it in. */
function OnScreen({ id, children, padding }: { id: string; children: ReactNode; padding: [number, number] }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  return <div key={id} paintTransform={riseTransform({ y: 0, scale: 0.96, duration: 0.35 })} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: 52, minHeight: 52, paddingLeft: padding[0], paddingRight: padding[0], paddingTop: padding[1], paddingBottom: padding[1], borderRadius: 16, borderWidth: 1, borderColor: dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.1)', backgroundColor: dark ? '#1c1c1e' : '#ffffff', boxShadow: { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -8, color: 'rgba(0, 0, 0, 0.35)' } }}>{children}</div>
}

/** Whole modules, so a camera reads it as surely as it can: as large as the screen of the computer allows. */
function Qr({ url, room }: { url: string; room: number }) {
  const code = useMemo(() => ({ svg: pairingQrSvg(url, true), box: pairingQrMatrix(url, true).length + 8 }), [url])
  const module = Math.max(1, Math.floor((room / code.box) * 2) / 2)
  const side = code.box * module
  return <div key={url} testId="connect-qr" role="img" aria-label="QR code that signs in a phone" paintTransform={riseTransform({ y: 0, duration: 0.25 })} style={{ display: 'flex', width: side, height: side, borderRadius: 14, backgroundColor: '#ffffff', boxShadow: { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -8, color: 'rgba(0, 0, 0, 0.35)' } }}>
    <svg source={code.svg} style={{ width: side, height: side, color: '#000000' }} />
  </div>
}

function Computer({ width, off, children }: { width: number; off: boolean; children: ReactNode }) {
  const dark = useTheme().variant === 'dark'
  const metal = dark ? ['#66666b', '#3a3a3e'] : ['#e6e6e9', '#b2b2b9']
  return <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: width + 40 }}>
    <div style={{ display: 'flex', width, height: Math.round(width / RATIO), padding: BEZEL, borderTopLeftRadius: 16, borderTopRightRadius: 16, borderBottomLeftRadius: 3, borderBottomRightRadius: 3, borderWidth: 1, borderColor: dark ? '#3a3a3d' : '#2c2c2e', backgroundColor: '#0b0b0c' }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', flexGrow: 1, minWidth: 0, borderRadius: 8, overflow: 'hidden' }}>
        <Waves off={off} />
        {children}
      </div>
    </div>
    <div style={{ display: 'flex', justifyContent: 'center', width: width + 40, height: BASE, borderTopLeftRadius: 2, borderTopRightRadius: 2, borderBottomLeftRadius: 11, borderBottomRightRadius: 11, background: { type: 'linear-gradient', angle: 180, stops: [{ color: metal[0], position: 0 }, { color: metal[1], position: 1 }] as [{ color: string; position: number }, { color: string; position: number }] }, boxShadow: { offsetX: 0, offsetY: 16, blurRadius: 24, spreadRadius: -6, color: dark ? 'rgba(0, 0, 0, 0.6)' : 'rgba(0, 0, 0, 0.2)' } }}>
      <div style={{ width: 64, height: 5, borderBottomLeftRadius: 5, borderBottomRightRadius: 5, backgroundColor: dark ? '#2c2c2f' : '#b4b4ba' }} />
    </div>
  </div>
}

function Phone({ width, children }: { width: number; children?: ReactNode }) {
  const radius = Math.round(width * 0.2)
  return <div style={{ display: 'flex', width, height: Math.round(width * 1.96), padding: 5, borderRadius: radius, borderWidth: 1, borderColor: '#3a3a3d', backgroundColor: '#0b0b0c', boxShadow: { offsetX: 0, offsetY: 14, blurRadius: 30, spreadRadius: -6, color: 'rgba(0, 0, 0, 0.45)' } }}>
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', flexGrow: 1, minWidth: 0, borderRadius: radius - 5, overflow: 'hidden' }}>
      <Waves />
      {children}
    </div>
  </div>
}

export function Picture({ step, width }: { step: Step; width: number }) {
  const t = useTheme()
  const height = pictureHeight(width)
  const phone = Math.round(width * 0.23)
  const beside = step.kind === 'offer' || step.kind === 'connected'
  const check = <Icon source={N.check} size={30} color={t.variant === 'dark' ? '#30d158' : '#248a3d'} />
  return <div style={{ position: 'relative', display: 'flex', width: width + 40, height, flexShrink: 0 }}>
    <Computer width={width} off={step.kind === 'problem'}>
      {step.kind === 'browser' && <OnScreen id="browser" padding={[16, 16]}><Icon source={N.globe} size={30} color={t.text} /></OnScreen>}
      {step.kind === 'question' && <OnScreen id="question" padding={[16, 16]}><Icon source={GITHUB} size={30} color={t.text} /></OnScreen>}
      {step.kind === 'allow' && <OnScreen id={step.code} padding={[26, 20]}><Label color={t.text} size={Math.round(width * 0.068)} lineHeight={Math.round(width * 0.08)} weight={600} style={{ whiteSpace: 'nowrap', userSelect: 'text' }}>{step.code}</Label></OnScreen>}
      {step.kind === 'scan' && (step.link ? <Qr url={step.link.url} room={height - BASE - BEZEL * 2 - 20} /> : <OnScreen id="wait" padding={[16, 16]}><Spinner size={20} color={t.textSecondary} /></OnScreen>)}
      {step.kind === 'connected' && step.name === null && <OnScreen id="check" padding={[16, 16]}>{check}</OnScreen>}
      {step.kind === 'problem' && <OnScreen id="sign" padding={[16, 16]}><Icon source={N.alert} size={26} color={t.textSecondary} /></OnScreen>}
    </Computer>
    <div style={{ position: 'absolute', right: -Math.round(phone * 0.3), bottom: -6, width: phone, height: Math.round(phone * 1.96) }}>
      <Presence show={beside} enter={riseTransform({ x: 24, y: 0, duration: 0.45 })} exit={REDUCED_MOTION ? { to: { opacity: 0 }, duration: 0.15 } : { to: { opacity: 0, translateX: 12 }, duration: 0.18, ease: EASE.out }}>
        <Phone width={phone}>{step.kind === 'connected' && step.name !== null && <OnScreen id="check" padding={[10, 10]}>{check}</OnScreen>}</Phone>
      </Presence>
    </div>
  </div>
}
