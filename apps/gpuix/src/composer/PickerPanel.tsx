// The shell the composer's two-column pickers share (the model picker, the Run on picker): a panel that opens upward from the
// chip, a rail of places on the left and a list on the right. Sizes, the trigger, the popup and the rows' look live here, so the
// pickers can't drift apart; what the rail and the list hold is each picker's own.
import { useGpuix, type PublicInstance, type StyleDesc } from '@gpuix/react'
import { memo, useCallback, useRef, type ReactNode } from 'react'
import { useControls } from '../kit/controls.ts'
import { MENU } from '../kit/menuRow.tsx'
import type { Theme } from '../theme.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { popoverStyle, PopupLayer } from './Menu.tsx'
import { RAIL_GAP, RAIL_PAD, RAIL_ROW_HEIGHT, RAIL_WIDTH, ROW_RADIUS } from './pickerSizes.ts'

export interface PickerPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  enabled?: boolean
  trigger: ReactNode
  testId: string
  panelTestId: string
  width: number
  side?: 'top' | 'bottom'
  priority?: number
  /** The arrow keys, Enter and Space open it from the chip, as the picker menus do. */
  openKeys?: boolean
  /** Receives `close`, which gives the focus back to the trigger. */
  children: (close: () => void) => ReactNode
}

/** The chip and the panel over it. A press outside closes it, and so does a press on the chip. */
export function PickerPanel({ open, onOpenChange, enabled = true, trigger, testId, panelTestId, width, side = 'top', priority, openKeys = false, children }: PickerPanelProps) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const pressedWhileOpen = useRef(false)
  const dismissedByOutside = useRef(false)
  const triggerRef = useRef<PublicInstance | null>(null)
  const change = useRef(onOpenChange)
  change.current = onOpenChange
  const close = useCallback(() => {
    change.current(false)
    if (triggerRef.current) renderer?.focusElement?.(triggerRef.current.id)
  }, [renderer])
  return (
    <div style={{ display: 'flex', position: 'relative', minWidth: 0, flexShrink: 1 }}>
      <div
        ref={(el) => { triggerRef.current = el }}
        testId={testId}
        tabIndex={0}
        onMouseDown={() => { pressedWhileOpen.current = open }}
        onClick={() => {
          if (!enabled) return
          if (dismissedByOutside.current) { dismissedByOutside.current = false; return }
          if (pressedWhileOpen.current) { pressedWhileOpen.current = false; close(); return }
          onOpenChange(true)
        }}
        {...(openKeys ? { onKeyDown: (e: { key?: string }) => { if (enabled && (e.key === 'enter' || e.key === 'space' || e.key === 'down' || e.key === 'up')) onOpenChange(true) } } : {})}
        style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}
      >
        {trigger}
      </div>
      {open && (
        // The desktop popover's open (`ModelPicker.tsx:129`): 250 ms smooth-out fade from the trigger.
        <PopupLayer
          side={side}
          align="end"
          sideOffset={6}
          collisionPadding={8}
          testId={panelTestId}
          {...(priority !== undefined ? { priority } : {})}
          onMouseDownOutside={() => {
            dismissedByOutside.current = true
            queueMicrotask(() => { dismissedByOutside.current = false })
            close()
          }}
          style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width }}
        >
          {children(close)}
        </PopupLayer>
      )}
    </div>
  )
}

/** A rail row's box and label color: the selected one is the kit's accent-tint pill, like every other selection. */
export function useRailRow(selected: boolean): { color: string; style: StyleDesc } {
  const t = useTheme()
  const controls = useControls()
  return {
    color: selected ? t.text : t.textSecondary,
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
      minWidth: 0,
      height: RAIL_ROW_HEIGHT,
      paddingLeft: 8,
      paddingRight: 8,
      borderRadius: ROW_RADIUS,
      cursor: 'pointer',
      ...(selected ? { backgroundColor: controls.chip.selBg } : {}),
      hover: { backgroundColor: selected ? controls.chip.selBg : controls.ghost.hover },
    },
  }
}

/** A rail row's 14 px lead and its name. */
export function RailRowContent({ lead, color, children }: { lead: ReactNode; color: string; children: string }) {
  return <>
    <div style={{ display: 'flex', width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>{lead}</div>
    <Label color={color} weight={500} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0, pointerEvents: 'none' }}>{children}</Label>
  </>
}

/** The rail's column: `bordered` draws the hairline where the pane begins. */
export function railStyle(ink: (alpha: number) => string, bordered: boolean, room = 0): StyleDesc {
  return { display: 'flex', flexDirection: 'column', width: RAIL_WIDTH + room, flexShrink: 0, padding: RAIL_PAD, gap: RAIL_GAP, ...(bordered ? { borderRightWidth: 1, borderColor: ink(0.07) } : {}) }
}

/** A list row's box: the current choice keeps a soft fill, the row under the pointer or the keys a lighter one. */
export const listRowStyle = (t: Theme, { selected, active }: { selected: boolean; active: boolean }): StyleDesc => ({
  display: 'flex',
  alignItems: 'center',
  gap: MENU.gap,
  minWidth: 0,
  paddingLeft: MENU.px,
  paddingRight: MENU.px,
  borderRadius: ROW_RADIUS,
  cursor: 'default',
  ...(selected ? { backgroundColor: t.buttonSecondary } : active ? { backgroundColor: t.buttonSecondaryHover } : {}),
})

/** A section's label over its rows ("Favorites", "New sandbox"). */
export const SectionHeader = memo(function SectionHeader({ label, icon }: { label: string; icon?: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 10, paddingBottom: 4 }}>
      {icon && <ProviderMark kind={icon} size={11} />}
      <Label color={t.textTertiary} size={12} lineHeight={21} truncate>
        {label}
      </Label>
    </div>
  )
})
