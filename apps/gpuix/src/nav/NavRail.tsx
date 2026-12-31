// The app rail: Home, Notes, Tasks, Pull requests and Usage under one sliding pill, then the plan-usage rings and
// Settings at the foot. It sits on the window's frame. Every button has a tooltip on the right.
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { useTasks } from '../tasks/store.ts'
import { useEffect, useState } from 'react'
import {
  PROVIDER_NAMES,
  bindingLimit,
  limitLabel,
  limitLeftLabel,
  limitPace,
  limitTone,
  limitUsed,
  limitsStale,
  resetIn,
  staleCaption,
  staleFix,
  updatedAgo,
} from '@/lib/providerUsage'
import type { ProviderKind, ProviderLimits } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { RAIL } from '../shell/layout.ts'
import type { Theme } from '../theme.ts'
import { N } from './glyphs.ts'
import { goPage } from './history.ts'
import { askLimits } from './live.ts'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { Tip } from './overlay.tsx'
import { useHover } from '../kit/hover.tsx'
import { getNav, setNav, useNav, type Page } from './store.ts'
import { openSettingsTab } from '../settings/SettingsScreen.tsx'
import { resolveAction } from '../problems/actions.ts'
import { showDialog } from '../dialogs/store.ts'
import { RailUpdateButton } from '../platform/UpdateSurface.tsx'
import { CardAccounts, useCardRefresh } from '../usage/CardAccounts.tsx'
import { AccountDot, LimitMeter } from '../usage/AccountMark.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { MENU, menuFill, MenuLead, MenuLine, menuRow, MenuText } from '../kit/menuRow.tsx'
import { useAccountsEverywhere, type UnifiedView } from '../accounts/store.ts'
import { railEntries, type RailEntry } from '../accounts/unified.ts'
import { signInOn } from '../accounts/actions.ts'
import { pressTransform } from '../motion/press.ts'
import { DURATION, EASE } from '../motion/kit.tsx'
import { ringValue } from '../motion/success.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { fadeTo } from '../shell/motion.ts'
import { useSandboxesPage } from '../sandboxes/store.ts'
import { RailSpaces, useRailSpacesVisible } from '../spaces/RailSpaces.tsx'

const EVERY_ITEM: { page: Page; icon: string; label: string }[] = [
  { page: 'home', icon: N.home, label: 'Home' },
  { page: 'notes', icon: N.note, label: 'Notes' },
  { page: 'tasks', icon: N.tasks, label: 'Tasks' },
  { page: 'schedules', icon: N.schedules, label: 'Schedules' },
  { page: 'sandboxes', icon: N.sandboxes, label: 'Sandboxes' },
  { page: 'pulls', icon: N.pullRequest, label: 'Pull requests' },
  { page: 'usage', icon: N.usage, label: 'Usage' },
]
/** Without Sandboxes, while this Kybern has none. */
const PLAIN_ITEMS = EVERY_ITEM.filter((item) => item.page !== 'sandboxes')

/** `--app-rail-idle` / `--app-rail-hover` / `--app-rail-active` (`kit.css:131-133`). */
const railIdle = (t: Theme) => ink(t, 0.62)
const railHover = (t: Theme) => ink(t, 0.06)
const railActive = (t: Theme) => ink(t, 0.1)

/** A button and the gap under it: the pill travels one step per destination. */
const STEP = 42

export function NavRail() {
  const page = useNav((s) => s.page)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const t = useTheme()
  const destination = settingsOpen ? null : page
  const items = useSandboxesPage() ? EVERY_ITEM : PLAIN_ITEMS
  const index = items.findIndex((item) => item.page === destination)
  // ⌘1…⌘5 and the other shortcuts jump; a click slides (`keyboardNav` is cleared by any press).
  const keyboard = useNav((s) => s.keyboardNav)
  const jump = REDUCED_MOTION || keyboard
  const spacesShown = useRailSpacesVisible()
  return (
    // A cached island sized by its row (`cache="fill"`, native/README.md).
    // Empty rail space drags the window; the button groups do not (desktop `NavRail`).
    <div {...FILL_ISLAND} windowDrag style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: RAIL, flexShrink: 0, paddingBottom: 4 }}>
      <div windowDrag={false} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, position: 'relative' }}>
        {/* One sliding pill marks the active destination (`t-tabs-pill`, 250 ms smooth-out). It sits in the first destination's slot
            and is moved by paint (`paintTransform`): no layout or render per frame, where the old `top` tween re-laid out the window. */}
        <div
          paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateY: Math.max(index, 0) * STEP, opacity: index < 0 ? 0 : 1 }, transition: { duration: jump ? 0 : DURATION.fast, ease: [...EASE.smoothOut] } } : undefined}
          style={{ position: 'absolute', left: 0, top: 6, width: 36, height: 36, borderRadius: 10, backgroundColor: railActive(t), pointerEvents: 'none', ...(PATCHED_NATIVE ? {} : { top: 6 + Math.max(index, 0) * STEP, opacity: index < 0 ? 0 : 1 }) }}
        />
        {items.map((item) => (
          <RailButton key={item.page} icon={item.icon} label={item.label} active={item.page === destination} onClick={() => goPage(item.page)} testId={`rail-${item.page}`} />
        ))}
      </div>
      {spacesShown ? <RailSpaces /> : <div style={{ flexGrow: 1 }} />}
      <div windowDrag={false} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
        <RailUsage />
        <RailUpdateButton />
        <RailButton
          icon={N.settings}
          label="Settings"
          shortcut={['⌘', ',']}
          active={settingsOpen}
          activeFill
          onClick={() => setNav({ settingsOpen: !getNav().settingsOpen })}
          testId="rail-settings"
        />
      </div>
    </div>
  )
}

function RailButton({
  icon,
  label,
  shortcut,
  active,
  activeFill,
  onClick,
  testId,
}: {
  icon: string
  label: string
  shortcut?: string[]
  active: boolean
  activeFill?: boolean
  onClick: () => void
  testId: string
}) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  return (
    <Tip label={label} shortcut={shortcut} side="right" sideOffset={6} size={36}>
      <div
        testId={testId}
        role="button"
        aria-label={label}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={onClick}
        paintTransform={pressTransform()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          position: 'relative',
          borderRadius: 10,
          cursor: 'pointer',
          ...(active && activeFill ? { backgroundColor: railActive(t) } : {}),
          ...(active ? {} : { hover: { backgroundColor: railHover(t) } }),
        }}
      >
        <Icon source={icon} size={18} color={active || hover ? t.text : railIdle(t)} />
        {testId === 'rail-tasks' && <TasksReviewDot />}
      </div>
    </Tip>
  )
}

function TasksReviewDot() {
  const t = useTheme()
  const needsReview = useTasks((s) => Object.values(s.tasks).some((task) => task.status === 'needs_review'))
  return needsReview ? <div testId="tasks-review-dot" style={{ position: 'absolute', right: 5, top: 5, width: 5, height: 5, borderRadius: 3, backgroundColor: t.taskReview, pointerEvents: 'none' }} /> : null
}

// ---- plan usage rings ----

const R = 10.25

/** A 24px ring: the track, and an arc for what is left, starting at 12 o'clock (`ringValue`: drawn in on its first value, then
 *  easing from value to value natively). */
const RING_TRACK = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="${R}" stroke="#000" stroke-width="2"/></svg>`
function ringSvg(left: number | null): { track: string; arc: ReturnType<typeof ringValue> | null } {
  if (left === null || left <= 0) return { track: RING_TRACK, arc: null }
  return { track: RING_TRACK, arc: ringValue({ size: 24, radius: R, strokeWidth: 2, fraction: Math.min(100, left) / 100, drawIn: true }) }
}

function toneColor(t: Theme, tone: ReturnType<typeof limitTone>) {
  return tone === 'critical' ? t.v('--destructive') : tone === 'warning' ? t.warning : ink(t, 0.62)
}

/** One ring per agent, filled with what is left of its default account's tightest limit, read on whichever machine has it;
 *  hovering opens its card. */
function RailUsage() {
  const own = useNav((s) => s.limits)
  const view = useAccountsEverywhere()
  // One shared card (`RailUsage.tsx`: 80 ms open, 100 ms close): moving to the next ring carries it over
  // without replaying it. The controller keeps one card visible app-wide and applies every leave.
  const { ctl, state } = useHover<ProviderKind>({ delay: 80, closeDelay: 100, hoverable: true })
  const now = Date.now()
  const glance = railEntries(view.groups, own, view.primaryId)
  if (glance.length === 0) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      {glance.map((rail) => (
        <UsageRing
          key={rail.kind}
          rail={rail}
          view={view}
          used={bindingLimit(rail.entry.limits, now)?.used ?? null}
          now={now}
          open={state.active === rail.kind}
          instant={state.instant}
          onEnter={() => ctl.enter(rail.kind)}
          onLeave={() => ctl.leave(rail.kind)}
          onCardEnter={() => ctl.popupEnter()}
          onCardLeave={() => ctl.popupLeave()}
        />
      ))}
    </div>
  )
}

function UsageRing({
  rail,
  view,
  used,
  now,
  open,
  onEnter,
  onLeave,
  onCardEnter,
  onCardLeave,
  instant,
}: {
  rail: RailEntry
  view: UnifiedView
  instant: boolean
  used: number | null
  now: number
  open: boolean
  onEnter: () => void
  onLeave: () => void
  onCardEnter: () => void
  onCardLeave: () => void
}) {
  const t = useTheme()
  const entry = rail.entry
  const left = used === null ? null : 100 - used
  const stale = used === null || limitsStale(entry, now)
  const svg = ringSvg(left)
  // `.rail-usage-arc` (400 ms ease-out): the arc strokes itself in when it first has a value, then eases from the old value to the
  // new one (native, N2). Stale data dims (150 ms).
  const dim = fadeTo(stale ? 0.5 : 1)
  return (
    <div style={{ display: 'flex', position: 'relative' }}>
      <div
        testId={`rail-usage-${rail.kind}`}
        aria-label={`${used === null ? `${PROVIDER_NAMES[rail.kind] ?? rail.kind}: not read since reset` : `${PROVIDER_NAMES[rail.kind] ?? rail.kind}: ${Math.round(100 - used)}% left`}`}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onClick={() => goPage('usage')}
        paintTransform={pressTransform()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          borderRadius: 10,
          cursor: 'pointer',
          ...(open ? { backgroundColor: railHover(t) } : {}),
          hover: { backgroundColor: railHover(t) },
        }}
      >
        <div paintTransform={dim.paintTransform} style={{ position: 'relative', width: 24, height: 24, pointerEvents: 'none', ...dim.style }}>
          <svg source={svg.track} style={{ position: 'absolute', left: 0, top: 0, width: 24, height: 24, color: ink(t, 0.12), pointerEvents: 'none' }} />
          {svg.arc && <svg source={svg.arc.source} {...(svg.arc.paintAnimation ? { paintAnimation: svg.arc.paintAnimation } : {})} style={{ position: 'absolute', left: 0, top: 0, width: 24, height: 24, color: toneColor(t, limitTone(used)), pointerEvents: 'none' }} />}
          <div style={{ position: 'absolute', left: 0, top: 0, width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
            <ProviderMark kind={rail.kind} size={11} />
          </div>
          <DefaultDot color={rail.account?.color} />
        </div>
      </div>
      {open && (
        // `PopoverPopup` (250 ms smooth-out, drifting from the ring's side); moving to
        // the next ring carries the card over without replaying it.
        <PopupLayer
          still={instant}
          side="right"
          align="end"
          sideOffset={8}
          onMouseEnter={onCardEnter}
          onMouseLeave={onCardLeave}
          style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: 320, padding: 6 }}
        >
          <UsageCard rail={rail} view={view} />
        </PopupLayer>
      )}
    </div>
  )
}

/** A colored default account also wears its dot beside the ring (`DefaultRing`). */
function DefaultDot({ color }: { color?: string }) {
  return color ? <div style={{ position: 'absolute', right: -4, top: -4, pointerEvents: 'none' }}><AccountDot color={color} /></div> : null
}

/** An agent's accounts, the one in use open on its limits. Opening re-reads them. The page behind the ring has the rest. */
function UsageCard({ rail, view }: { rail: RailEntry; view: UnifiedView }) {
  const t = useTheme()
  const { entry, kind, account } = rail
  const refreshing = useNav((s) => s.limitsRefreshing.includes(kind))
  const now = Date.now()
  useEffect(() => {
    askLimits(true)
  }, [kind])
  useCardRefresh(kind, view)
  // A sign-in that lapsed is fixed on the machine the limits were read from.
  const away = rail.machineId !== view.primaryId ? view.machines.find((m) => m.machineId === rail.machineId) : undefined
  const fix = refreshing ? undefined : staleFix(entry)
  const signIn = fix && away && account
    ? { testId: 'usage-card-sign-in', label: `Sign in on ${away.name}`, onClick: () => signInOn(account, { machineId: away.machineId, name: away.name }) }
    : fix ? resolveAction(fix, {}, 'usage-card-sign-in') : null
  // Numbers just read say nothing about their age; old ones do.
  const ago = updatedAgo(entry.updated_at, now)
  const old = refreshing ? null : staleCaption(entry, now) ?? (ago && limitsStale(entry, now) ? `Last updated ${ago}${away ? ` on ${away.name}` : ''}` : null)
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: MENU.gap, height: 32, paddingLeft: MENU.px, paddingRight: 2 }}>
        <MenuLead><ProviderMark kind={kind} size={14} /></MenuLead>
        <Label color={t.text} weight={500} truncate style={{ flexGrow: 1 }}>{PROVIDER_NAMES[kind] ?? kind}</Label>
        <IconButton icon={N.plus} label="Add account" size="sm" glyph={14} quiet testId="usage-card-add" onClick={() => showDialog({ kind: 'account', provider: kind })} />
      </div>
      <CardAccounts kind={kind} limits={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Limits entry={entry} now={now} />
          {old && <Label color={t.textTertiary} size={12} lineHeight={16}>{old}</Label>}
          {signIn && <div style={{ display: 'flex' }}><Button size="sm" testId={signIn.testId} onClick={signIn.onClick}>{signIn.label}</Button></div>}
        </div>
      } />
      <MenuLine />
      <div testId="usage-card-accounts" role="button" tabIndex={0} onClick={() => openSettingsTab('accounts')} style={{ ...menuRow(t), cursor: 'pointer', hover: menuFill(t, { active: true }) }}>
        <MenuText>Manage accounts…</MenuText>
      </div>
    </>
  )
}

/** What is left of each limit: the number, its bar, and when it comes back, said once for limits that come back together. */
function Limits({ entry, now }: { entry: ProviderLimits; now: number }) {
  const t = useTheme()
  const resets = entry.limits.map((limit) => resetIn(limit.resets_at, now))
  return (
    <>
      {entry.limits.map((limit, i) => {
        const used = limitUsed(limit, now)
        const pace = limitPace(limit, now)
        const reset = resets[i] !== resets[i + 1] ? resets[i] : null
        const label = limitLabel(limit, entry.provider)
        return (
          <div key={`${limit.window_minutes ?? ''}-${limit.name}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
              <Label color={t.textSecondary} size={13} lineHeight={18} truncate>{label}</Label>
              <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{limitLeftLabel(limit, now)}</Label>
            </div>
            {used !== null && <LimitMeter left={100 - used} pace={pace} label={label} />}
            {(reset || pace?.short) && (
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{reset ?? ''}</Label>
                {pace?.short && <Label color={t.warning} size={12} lineHeight={16}>{pace.label}</Label>}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
