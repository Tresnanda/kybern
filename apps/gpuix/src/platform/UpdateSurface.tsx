// The desktop's `views/AppUpdate.tsx` on GPUIX: the rail's update badge with its
// card (progress and retry stay in place), the once-per-version release
// announcement in the bottom-right corner, and the release details dialog.
// State and actions are `platform/update.ts`; copy and order match the desktop.
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWindowSize } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { Alert02Icon, ArrowRight01Icon, ArrowUpRight01Icon, Cancel01Icon, Download04Icon } from '@hugeicons/core-free-icons'
import { releasePresentation } from '@/lib/releaseNotes'
import { glyph, Icon } from '../icons.tsx'
import { Dialog, Tip, muted } from '../nav/overlay.tsx'
import { PopupLayer, surfaceShadow } from '../composer/Menu.tsx'
import { Spinner } from '../shell/Connection.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { ink, Label, LOGO_SVG, REDUCED_MOTION, rest, useTheme } from '../ui.tsx'
import { CARD, HarnessUpdateRow, idleKinds, UpdateCapsule, UpdateListRow, UpdateTile } from '../harnessUpdates/Rows.tsx'
import { MenuItem } from '../nav/overlay.tsx'
import { useControls } from '../kit/controls.ts'
import type { Theme } from '../theme.ts'
import { contents, type PlannedMachine } from '../updateAll/plan.ts'
import { APP, appView, isSettled, machineView, runLabel, type StepView } from '../updateAll/run.ts'
import { dismissUpdateAll, laterUpdateAll, openUpdateAll, retryUpdateAll, seenNow, startUpdateAll, updateCardOpen, useUpdateAll, useUpdatePlan } from '../updateAll/store.ts'
import { glyphOfMachine } from '../machines/index.ts'
import { useUpdateRun } from '../machines/network.ts'
import { Ring } from '../notes/kit.tsx'
import { updateHarnesses, useUpdateRows } from '../harnessUpdates/store.ts'
import { canCheckForUpdates, closeUpdateDetails, dismissUpdateAnnouncement, installAppUpdate, manualUpdateText, openUpdateDetails, useAppUpdate } from './update.ts'
import { pressTransform } from '../motion/press.ts'
import { BLUR, EASE, SCALE } from '../motion/kit.tsx'
import { Presence } from '../motion/Presence.tsx'
import { frostBackdrop, frostFill, useGlass } from './glass.ts'
import { writeClipboardText } from './os.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { NOTIFICATION_INSET } from '../shell/toastPlacement.ts'
import { WebCover } from '../native/WebCover.tsx'

const ICON = { alert: glyph(Alert02Icon), download: glyph(Download04Icon), arrowRight: glyph(ArrowRight01Icon), arrowUpRight: glyph(ArrowUpRight01Icon), x: glyph(Cancel01Icon) }

/**
 * `release-background.png` (AGENTS.md: the branded artwork), from the desktop's public folder or the app's Resources.
 * Off macOS copies pre-filtered near their drawn size (`sips -Z`): 420 px for the compact card (`release-artwork-card.jpg`),
 * 768 px for the dialog (`release-artwork.jpg`). The art is a fine dot grid and the renderer samples images bilinearly
 * without mipmaps, so the 2560 px original drawn into the 326 px card at 1x (8x smaller) showed heavy moire on Windows.
 * macOS draws at 2x from the original as before.
 */
const OFF_MAC_ARTWORK = { card: 'release-artwork-card.jpg', dialog: 'release-artwork.jpg' } as const
const artwork = (compact: boolean) => process.platform !== 'darwin' ? fileURLToPath(new URL(`../assets/${OFF_MAC_ARTWORK[compact ? 'card' : 'dialog']}`, import.meta.url)) : ARTWORK
const ARTWORK = (() => {
  const packaged = process.env.KYBERN_GPUIX_RESOURCES && path.join(process.env.KYBERN_GPUIX_RESOURCES, 'release-background.png')
  return packaged && existsSync(packaged) ? packaged : fileURLToPath(new URL('../../../../assets/release-background.png', import.meta.url))
})()

/** `--toast-open` 350 ms / `--toast-close` 250 ms, `--toast-ease`, 16px rise, scale `--scale-medium` and a 2px blur (motion.css:68-96). */
const TOAST_HIDDEN = { opacity: 0, translateY: 16, scale: SCALE.medium, blur: BLUR.small } as const
const TOAST_ENTER = (): PaintTransformProps | undefined => PATCHED_NATIVE && !REDUCED_MOTION
  ? { initial: TOAST_HIDDEN, animate: { opacity: 1, translateY: 0, scale: 1, blur: 0 }, transition: { duration: 0.35, ease: [...EASE.smoothOut] } }
  : undefined
const TOAST_EXIT = { to: TOAST_HIDDEN, duration: 0.25, ease: EASE.smoothOut } as const

function useUpdateLabel() {
  const phase = useAppUpdate(s => s.phase)
  const progress = useAppUpdate(s => s.progress)
  const errorKind = useAppUpdate(s => s.errorKind)
  // A deb or rpm install downloads the package for the user to install (`update.ts` `manualUpdate`).
  const manual = useAppUpdate(s => s.manual)
  const busy = phase === 'installing' || phase === 'checking'
  const label = manual ? 'Download update' : phase === 'installing' ? (progress === null ? 'Updating…' : `Updating… ${Math.round(progress * 100)}%`) : errorKind === 'install' ? 'Retry update' : 'Update and restart'
  return { busy, label, errorKind, manual }
}

function ReleaseArtwork({ compact = false }: { compact?: boolean }) {
  const size = useWindowSize({ intervalMs: 250 })
  // `h-36` compact, `h-[clamp(5rem,20vh,11rem)]` in the dialog.
  const height = compact ? 144 : Math.min(176, Math.max(80, size.height * 0.2))
  return <div style={{ display: 'flex', position: 'relative', alignItems: 'center', justifyContent: 'center', marginLeft: 12, marginRight: 12, marginTop: 12, height, flexShrink: 0, borderRadius: 16, overflow: 'hidden', pointerEvents: 'none' }}>
    <img src={artwork(compact)} objectFit="cover" style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
    <svg source={LOGO_SVG} style={{ width: compact ? 76 : 96, height: (compact ? 76 : 96) * 315 / 504, color: '#ffffff', pointerEvents: 'none' }} />
  </div>
}

/** The round dark button over the artwork (`!size-8 !rounded-full !bg-black/35`). */
function ArtworkClose({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  return <IconButton testId={testId} label={label} icon={ICON.x} size="lg" color="#ffffff" onClick={onClick} style={{ position: 'absolute', right: 20, top: 20, borderRadius: 16, backgroundColor: 'rgba(0, 0, 0, 0.35)', hover: { backgroundColor: 'rgba(0, 0, 0, 0.55)' }, active: { backgroundColor: 'rgba(0, 0, 0, 0.65)' } }} />
}

/** About nine rows; more machines scroll under the header. */
const LIST_MAX = 400

/** The card's depth without a border: a hairline ring of shadow, a close contact shadow and a soft ambient one. */
function cardShadow(t: Theme) {
  return t.variant === 'dark'
    ? [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 0.5, color: 'rgba(255, 255, 255, 0.10)' }, { offsetX: 0, offsetY: 2, blurRadius: 6, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.24)' }, { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -4, color: 'rgba(0, 0, 0, 0.40)' }]
    : [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 0.5, color: 'rgba(0, 0, 0, 0.08)' }, { offsetX: 0, offsetY: 2, blurRadius: 6, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.05)' }, { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -4, color: 'rgba(0, 0, 0, 0.14)' }]
}

/** The one text button in the card's header ("Update All", "Dismiss"): no fill until hover. */
function HeaderButton({ children, testId, disabled = false, onClick }: { children: string; testId: string; disabled?: boolean; onClick: () => void }) {
  const t = useTheme()
  const c = useControls()
  return <div testId={testId} role="button" aria-label={children} aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : 0}
    onClick={() => { if (!disabled) onClick() }} onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick() }}
    paintTransform={pressTransform(!disabled, 0.96, 0.15, 0.15)}
    style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: 6, paddingRight: 6, borderRadius: 6, cursor: disabled ? 'default' : 'pointer', ...(disabled ? {} : { hover: { backgroundColor: c.ghost.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }) }}>
    <Label color={disabled ? t.textTertiary : t.text} size={13} lineHeight={18} weight={500} style={{ pointerEvents: 'none' }}>{children}</Label>
  </div>
}

/** The rail button's glyph: what the run needs from someone first, then whether anything moves. */
function RailUpdateIcon({ seconds, failed, working, share, color }: { seconds: number | null; failed: boolean; working: boolean; share: { done: number; total: number } | null; color: string }) {
  if (seconds !== null) return <Label color={color} size={13} lineHeight={16} weight={600}>{String(seconds)}</Label>
  if (failed) return <Icon source={ICON.alert} size={16} color={color} />
  if (working) return <Spinner size={14} color={color} />
  // Every machine left waits for its own threads, which can take hours: a still ring, not a spinner.
  if (share) return <Ring done={share.done} total={share.total} color={color} size={15} />
  return <Icon source={ICON.download} size={16} color={color} />
}

/** Another machine: what it has to update, then how far it is, in the same row. */
function MachineUpdateRow({ id, name, planned, step, disabled }: { id: string; name: string; planned: PlannedMachine | undefined; step: StepView | null; disabled: boolean }) {
  const t = useTheme()
  const glyph = glyphOfMachine(id)
  const detail = step ? step.text : planned ? contents(planned) : ''
  const capsule = step
    ? step.failed ? <UpdateCapsule testId={`update-machine-${id}-retry`} label={`Retry ${name}`} onClick={() => retryUpdateAll(id)}>Retry</UpdateCapsule>
      : step.busy && !step.waiting ? <UpdateCapsule testId={`update-machine-${id}-busy`} label={`Updating ${name}`} busy onClick={() => {}}>{step.percent === undefined ? '' : `${Math.round(step.percent)}%`}</UpdateCapsule>
      : null
    : planned && <UpdateCapsule testId={`update-machine-${id}-update`} label={`Update ${name}`} disabled={disabled} onClick={() => startUpdateAll({ machines: [planned], skipped: [] }, 'everything')}>Update</UpdateCapsule>
  return <UpdateListRow testId={`update-machine-${id}`} label={`${name}: ${detail}`} name={name} detail={detail} failed={step?.failed}
    tile={<UpdateTile><Label color={t.textSecondary} size={glyph.letter.length > 1 ? 12 : 15} lineHeight={18} weight={600}>{glyph.letter}</Label></UpdateTile>}
    tip={!step && planned?.kybern ? `Restarts Kybern on ${name} once its threads finish.` : undefined}
    capsule={capsule} />
}

/**
 * The app rail's update entry, above Settings, shown when any machine has something to update, and while an "Update all" runs.
 * Updating Kybern restarts it, so the badge opens a small card instead of installing on one click: the Kybern update of this
 * computer, a row per agent here (`harnessUpdates/Rows.tsx`), then a row per other machine. Update All asks first
 * (`updateAll/Dialog.tsx`); the rows then say how far each machine is.
 */
export function RailUpdateButton() {
  const t = useTheme()
  const version = useAppUpdate(s => s.version)
  const { busy, label, errorKind, manual } = useUpdateLabel()
  const progress = useAppUpdate(s => s.progress)
  const { rows, starting } = useUpdateRows()
  const plan = useUpdatePlan('everything')
  const run = useUpdateAll(s => s.run)
  const now = useUpdateAll(s => s.now)
  const calm = useUpdateAll(s => s.idle)
  // A member's Kybern progress arrives with the network.
  useUpdateRun()
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const pressedWhileOpen = useRef(false)
  useEffect(() => updateCardOpen(open), [open])
  const app = !!version && canCheckForUpdates()
  const planned = new Map(plan.machines.filter((machine) => !machine.hosted).map((machine) => [machine.id, machine]))
  const inRun = new Map((run?.machines ?? []).filter((machine) => !machine.hosted).map((machine) => [machine.id, machine]))
  const others = [...new Set([...inRun.keys(), ...planned.keys()])].map((id) => ({ id, name: inRun.get(id)?.name ?? planned.get(id)!.name, planned: planned.get(id), step: inRun.has(id) ? machineView(inRun.get(id)!, seenNow(id)) : null }))
  const here = run?.machines.find((machine) => machine.hosted)
  const appStep = run ? appView(run, calm, progress, now) : null
  const showing = app || rows.length > 0 || others.length > 0 || run !== null
  if (open && !showing) setOpen(false)
  if (!showing) return null
  const status = run && runLabel(run, now)
  const running = run !== null && !isSettled(run)
  const steps = [appStep, ...others.map((other) => other.step), here ? machineView(here, seenNow(here.id)) : null]
  const working = run ? steps.some((step) => step?.busy && !step.waiting) : app && busy
  const short = version?.replace(/^v/, '')
  const total = (app ? 1 : 0) + rows.length + others.length
  const tip = status ? status.text : rows.length > 0 || others.length > 0 ? 'Updates available' : busy ? label : `Kybern v${short} is ready`
  const idle = idleKinds(rows, starting)
  const updateAll = () => {
    // Only agents on this computer: nothing restarts, so there is nothing to ask.
    if (others.length === 0 && !(app && !manual)) return void updateHarnesses(idle)
    setOpen(false)
    openUpdateAll('everything')
  }
  // The capsule's word: Restart, or Download for a deb or rpm install, Retry after a failed install, the percent while installing.
  const capsuleText = busy ? (progress === null ? '' : `${Math.round(progress * 100)}%`) : manual ? 'Download' : errorKind === 'install' ? 'Retry' : 'Restart'
  const appCapsule = appStep && run?.app?.phase === 'countdown' ? <UpdateCapsule testId="rail-update-later" label="Restart later" onClick={laterUpdateAll}>Later</UpdateCapsule>
    : appStep?.failed ? <UpdateCapsule testId="rail-update-retry" label="Retry Kybern" onClick={() => retryUpdateAll(APP)}>Retry</UpdateCapsule>
    : appStep?.waiting ? null
    : <UpdateCapsule testId="rail-update-install" label={label} busy={busy || !!appStep} onClick={() => void installAppUpdate()}>{capsuleText}</UpdateCapsule>
  return <div style={{ display: 'flex', position: 'relative' }}>
    <Tip label={tip} side="right" sideOffset={6} size={36} disabled={open}>
      <div testId="rail-update" role="button" aria-label={status ? status.text : 'Updates available'}
        onMouseDown={() => { pressedWhileOpen.current = open }}
        onClick={() => { if (pressedWhileOpen.current) { pressedWhileOpen.current = false; return setOpen(false) } setOpen(true) }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        paintTransform={pressTransform()}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 10, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.06) } }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 14, backgroundColor: ink(t, t.variant === 'dark' ? 0.12 : 0.09), pointerEvents: 'none' }}>
          <RailUpdateIcon seconds={status?.seconds ?? null} failed={status?.failed ?? false} working={working} share={running ? status : null} color={status?.failed ? t.red : rest(t, hover || open || !!status || working)} />
        </div>
      </div>
    </Tip>
    {open && <PopupLayer side="right" align="end" sideOffset={10} tabIndex={0} autoFocus testId="rail-update-card"
      onMouseDownOutside={() => setOpen(false)} onKeyDown={(e) => { if (e.key === 'escape') setOpen(false) }}
      style={{ display: 'flex', flexDirection: 'column', width: CARD.width, padding: CARD.padding, borderRadius: CARD.radius, backgroundColor: t.popover, boxShadow: cardShadow(t) }}>
      {(total > 1 || run) && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 32, paddingLeft: 8, paddingRight: 4, flexShrink: 0 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={600}>Updates</Label>
        {run && !running ? <HeaderButton testId="update-all-dismiss" onClick={dismissUpdateAll}>Dismiss</HeaderButton>
          : status ? <div testId="update-all-progress" style={{ display: 'flex', paddingRight: 6 }}><Label color={t.textSecondary} size={13} lineHeight={18}>{`${status.done} of ${status.total}`}</Label></div>
          : <HeaderButton testId="harness-update-all" disabled={others.length === 0 && !app && idle.length === 0} onClick={updateAll}>Update All</HeaderButton>}
      </div>}
      <div style={{ display: 'flex', flexDirection: 'column', maxHeight: LIST_MAX, minHeight: 0, overflowY: 'scroll' }}>
        {app && <UpdateListRow testId="rail-update-app" label={`Kybern v${short} is ready`} name="Kybern" detail={appStep?.text} failed={appStep?.failed}
          tile={<UpdateTile><svg source={LOGO_SVG} style={{ width: 18, height: 18 * 315 / 504, color: t.text, pointerEvents: 'none' }} /></UpdateTile>}
          tip={appStep ? undefined : manual ? manualUpdateText(manual) : errorKind === 'install' ? 'The last update didn’t install. Try again, or see what’s new.' : 'Restarts Kybern and the agents running on this machine.'}
          onOpen={() => { setOpen(false); openUpdateDetails() }}
          capsule={appCapsule}
          menu={<MenuItem id="details" testId="rail-update-details-menu" label="See What’s New" onSelect={() => { setOpen(false); openUpdateDetails() }} />} />}
        {rows.map((row) => <HarnessUpdateRow key={row.kind} row={row} starting={starting} {...(here?.stage === 'failed' ? { onUpdate: () => retryUpdateAll(here.id) } : {})} />)}
        {others.map((other) => <MachineUpdateRow key={other.id} {...other} disabled={running} />)}
      </div>
    </PopupLayer>}
  </div>
}

/** Infrequent update notices use the toast transition and never take focus. */
function UpdateAnnouncement({ version, notes, leaving, onGone }: { version: string; notes: string | null; leaving: boolean; onGone: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const size = useWindowSize({ intervalMs: 250 })
  const release = useMemo(() => releasePresentation(version, notes), [version, notes])
  // The card enters and leaves by paint (`t-toast`: 16px, scale 0.97 and a 2px blur, 350 / 250 ms) with no layout per frame. Reduce
  // Motion shows it at once and fades it out over 100 ms (`Presence`).
  return <anchored position={{ x: size.width - NOTIFICATION_INSET, y: size.height - NOTIFICATION_INSET }} anchor="bottomRight" fit="snap" snapMargin={NOTIFICATION_INSET} deferred priority={5} occlude style={{ borderRadius: 24 }}>
    <WebCover stack="notice" radius={24}><Presence show={!leaving} enter={TOAST_ENTER()} exit={TOAST_EXIT} onGone={onGone} style={{ borderRadius: 24 }}>
    <div testId="update-announcement" aria-label="Kybern update available" backdrop={frostBackdrop(g, 'menus', 24)} style={{ display: 'flex', flexDirection: 'column', position: 'relative', width: Math.min(352, size.width - 32), borderRadius: 24, borderWidth: 1, borderColor: g.on ? g.frostRim : t.border, backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'), boxShadow: surfaceShadow(t), overflow: 'hidden' }}>
      <ReleaseArtwork compact />
      <ArtworkClose testId="update-announcement-dismiss" label="Dismiss update announcement" onClick={dismissUpdateAnnouncement} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 20 }}>
        <Label color={t.text} size={18} lineHeight={24} weight={500}>{release.title}</Label>
        <Label color={muted(t, 1)} size={14} lineHeight={22} style={{ lineClamp: 3 }}>{release.summary}</Label>
        <Button testId="update-announcement-details" variant="ghost" iconAfter={ICON.arrowRight} onClick={openUpdateDetails} style={{ alignSelf: 'flex-start', marginTop: 8, marginLeft: -12 }}>See what’s new</Button>
      </div>
    </div>
    </Presence></WebCover>
  </anchored>
}

/** A deb or rpm install updates with a command (`manualUpdate` in `update.ts`); this puts it on the clipboard. */
export function CopyUpdateCommand({ command, size, testId }: { command: string; size?: 'sm' | 'lg'; testId: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return <Button size={size} variant="secondary" testId={testId} onClick={() => void writeClipboardText(command).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy command'}</Button>
}

function UpdateDetails({ version, notes }: { version: string; notes: string | null }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const release = useMemo(() => releasePresentation(version, notes), [version, notes])
  const phase = useAppUpdate(s => s.phase)
  const progress = useAppUpdate(s => s.progress)
  const error = useAppUpdate(s => s.error)
  const { busy, label, manual } = useUpdateLabel()
  return <Dialog onClose={closeUpdateDetails} width={576} radius={24} testId="update-details">
    <div style={{ display: 'flex', flexDirection: 'column', position: 'relative', maxHeight: size.height - 32, minHeight: 0 }}>
      <ReleaseArtwork />
      <ArtworkClose testId="update-details-close" label="Close release details" onClick={closeUpdateDetails} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 12, flexShrink: 0 }}>
        <Label color={t.text} size={20} lineHeight={26} weight={500}>{release.title}</Label>
        <Label color={muted(t, 1)} size={13} lineHeight={18}>{`Version ${version.replace(/^v/, '')}`}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 24, paddingRight: 24, paddingBottom: 16, minHeight: 0, flexShrink: 1, overflowY: 'scroll' }}>
        {release.notes
          ? <FencedMarkdown source={release.notes} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />
          : <Label color={muted(t, 1)} size={14} lineHeight={22}>{release.summary}</Label>}
        <Button testId="update-details-notes" variant="ghost" iconAfter={ICON.arrowUpRight} onClick={() => openUrl(release.url)} style={{ alignSelf: 'flex-start', marginTop: 12, marginLeft: -12 }}>Read release notes</Button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 8, flexShrink: 0 }}>
        {phase === 'installing'
          ? <div testId="update-progress" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Label color={muted(t, 1)} size={12}>{progress === 1 ? 'Finishing installation…' : 'Downloading the update…'}</Label>
            {progress !== null && <div style={{ height: 4, borderRadius: 2, backgroundColor: ink(t, 0.12), overflow: 'hidden' }}><div style={{ width: `${Math.round(progress * 1000) / 10}%`, height: 4, backgroundColor: t.text }} /></div>}
          </div>
          : manual ? <Label color={muted(t, 1)} size={12} lineHeight={19} style={{ userSelect: 'text' }}>{manualUpdateText(manual)}</Label>
          : <Label color={muted(t, 1)} size={12} lineHeight={19}>Installing restarts Kybern and the agents running on this machine.</Label>}
        {error && <Label color={t.red} size={12} lineHeight={19}>{error}</Label>}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 16, paddingBottom: 20, flexShrink: 0 }}>
        <Button size="lg" variant="ghost" testId="update-details-later" onClick={closeUpdateDetails}>Later</Button>
        {manual?.command && phase !== 'installing' && <CopyUpdateCommand command={manual.command} size="lg" testId="update-details-copy" />}
        <Button size="lg" variant="primary" testId="update-details-install" disabled={busy} onClick={() => void installAppUpdate()}>{label}</Button>
      </div>
    </div>
  </Dialog>
}

/** App-wide updates stay independent of the selected project or connected daemon. */
export function AppUpdateSurface() {
  const version = useAppUpdate(s => s.version)
  const notes = useAppUpdate(s => s.notes)
  const announcementOpen = useAppUpdate(s => s.announcementOpen)
  const detailsOpen = useAppUpdate(s => s.detailsOpen)
  const showAnnouncement = !!version && announcementOpen && !detailsOpen
  // Keep the card mounted through its exit (AnimatePresence on the desktop).
  const [shown, setShown] = useState<{ version: string; notes: string | null } | null>(null)
  if (showAnnouncement && (shown?.version !== version || shown.notes !== notes)) setShown({ version: version!, notes })
  const gone = useCallback(() => setShown(null), [])
  return <>
    {shown && <AnnouncementPresence key={shown.version} version={shown.version} notes={shown.notes} visible={showAnnouncement} onGone={gone} />}
    {version && detailsOpen && <UpdateDetails version={version} notes={notes} />}
  </>
}

function AnnouncementPresence({ version, notes, visible, onGone }: { version: string; notes: string | null; visible: boolean; onGone: () => void }) {
  return <UpdateAnnouncement version={version} notes={notes} leaving={!visible} onGone={onGone} />
}
