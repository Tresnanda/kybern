// The machine network's intro: what joining machines over Tailscale is, and Turn on. It opens from Settings → Machines. Until Kybern
// Connect it also opened by itself once; that place belongs to Connect's own offer now (`connect/choice.ts`).
import { createStore } from '../onboarding/store.ts'

/** Tailscale as the requirement line says it. */
export type TailscaleNote = 'running' | 'stopped' | 'missing' | 'unknown'
export function tailscaleNote(tailscale: { installed: boolean; running: boolean } | undefined): TailscaleNote {
  if (!tailscale) return 'unknown'
  if (!tailscale.installed) return 'missing'
  return tailscale.running ? 'running' : 'stopped'
}

/** `intro`: what it is and Turn on. `on`: it is on, and what happens next. */
export type IntroStep = 'intro' | 'on'
interface IntroState { open: boolean; step: IntroStep }
export const intro = createStore<IntroState>({ open: false, step: 'intro' })
export const useIntro = intro.use

export const openIntro = (step: IntroStep = 'intro') => intro.set({ open: true, step })
export const closeIntro = () => intro.set({ open: false })
