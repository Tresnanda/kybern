// Inputs: Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice. Every control is the kit's.
//
// The block owns the value (`value` prop) and hears about changes through its handler (`onChange`, `onClick`…). Its answer
// takes a round trip through the sandbox, so each control shows the reader's change at once and reconciles when the answer
// settles (`useEcho`). A `Slider` sends its value as it moves (`SEND_MS`) and once more on release.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { type UiElement, type UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { answeredOption } from '../../../../../packages/kybern-client/src/ui/replies.ts'
import { Button as KitButton, type ButtonVariant } from '../../kit/Button.tsx'
import { Checkbox as KitCheckbox } from '../../kit/Checkbox.tsx'
import { useControls } from '../../kit/controls.ts'
import { IconButton } from '../../kit/IconButton.tsx'
import { Segmented as KitSegmented } from '../../kit/Segmented.tsx'
import { Select as KitSelect } from '../../kit/Select.tsx'
import { Slider as KitSlider } from '../../kit/Slider.tsx'
import { Switch as KitSwitch } from '../../kit/Switch.tsx'
import { TextField as KitTextField } from '../../kit/Field.tsx'
import { TextArea as KitTextArea } from '../../kit/TextArea.tsx'
import { DURATION, EASE } from '../../motion/kit.tsx'
import { strokeDraw } from '../../motion/success.ts'
import { PATCHED_NATIVE } from '../../native/local-build.ts'
import { N } from '../../nav/glyphs.ts'
import { T } from '../../transcript/glyphs.ts'
import { Label, REDUCED_MOTION, useTheme } from '../../ui.tsx'
import { FIELD_WIDTH, UI_FONT, useActed, useKept, useUi } from './context.tsx'
import { useEcho } from './echo.ts'
import { Figures } from './figures.tsx'
import { Flow } from './flow.tsx'
import { fitSegments, measureOf } from './fit.ts'
import { bool, handler, json, num, oneOf, optionCount, options, str, textOf, type Option } from './props.ts'
import { LeftOut } from './leftOut.tsx'
import { rowCorners, RowLine, Surface, SURFACE, useInset, useRowStates } from './surface.tsx'
import { iconSource, Line } from './text.tsx'
import { textWidth, useAvailable } from './width.tsx'

/** The block passed this value and hears about its changes: its answer is the truth. */
const owned = (node: UiElement, value: string, on = 'onChange') => node.props[value] !== undefined && handler(node.props, on) !== undefined

const labelOf = (node: UiElement, fallback = '') => str(node.props, 'label') ?? (textOf(node.children).trim() || fallback)

function useSend(node: UiElement, key: string) {
  const { dispatch, interactive } = useUi()
  const name = handler(node.props, key)
  return (...args: UiJson[]) => { if (interactive && name) dispatch(name, args) }
}

/** How long a button that copied says so. */
const COPIED_MS = 1400
const COPIES = /^copy\b/i

export function Button({ node }: { node: UiElement }) {
  const send = useSend(node, 'onClick')
  const variant = oneOf<ButtonVariant>(node.props, 'variant', ['primary', 'secondary', 'ghost'], 'secondary')
  const text = labelOf(node, 'Continue')
  const [copied, setCopied] = useState(false)
  const pressed = useActed('copy', () => setCopied(true))
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])
  // A copy button wears the copy glyph whatever the block named, so its check has a place to land.
  const rest = COPIES.test(text) ? T.copy : iconSource(str(node.props, 'icon'))
  const icon = copied ? N.check : rest
  return <div style={{ display: 'flex', flexDirection: 'row' }}>
    <KitButton testId={`ui-${node.id}`} variant={variant} danger={bool(node.props, 'danger')} disabled={bool(node.props, 'disabled')} swapIcon {...(icon ? { icon } : {})} onClick={() => { pressed(); send() }}>{text}</KitButton>
  </div>
}

/** `format`: `"{value} min"`-style text for the value (else `unit` after it). */
export function formatValue(value: number, format: string | undefined, unit: string | undefined): string {
  const shown = Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (format) return /\{(value)?\}/.test(format) ? format.replace(/\{(value)?\}/g, shown) : format
  return unit ? `${shown} ${unit}` : shown
}

/** A dragged slider sends at most one value a frame; the session holds back the ones a slow block cannot keep up with. */
const SEND_MS = 16
export function Slider({ node }: { node: UiElement }) {
  const t = useTheme()
  const send = useSend(node, 'onChange')
  const min = num(node.props, 'min', 0)
  const max = Math.max(min + 1e-9, num(node.props, 'max', 100))
  const step = Math.max((max - min) / 1000, num(node.props, 'step', 1) || 1)
  // The kit slider moves in whole steps: it runs over step indices and this maps them back.
  const stops = Math.max(1, Math.round((max - min) / step))
  const toValue = (i: number) => Number((min + i * step).toFixed(6))
  const [value, setValue] = useEcho(num(node.props, 'value', min), owned(node, 'value'))
  const index = Math.round((Math.min(max, Math.max(min, value)) - min) / step)
  const label = str(node.props, 'label')
  const shown = formatValue(value, str(node.props, 'format'), str(node.props, 'unit'))
  const available = useAvailable()
  const last = useRef(0), pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current) }, [])
  const change = (i: number, commit: boolean) => {
    const next = toValue(i)
    setValue(next)
    if (pending.current) { clearTimeout(pending.current); pending.current = null }
    const wait = SEND_MS - (Date.now() - last.current)
    if (commit || wait <= 0) { last.current = Date.now(); send(next) }
    else pending.current = setTimeout(() => { pending.current = null; last.current = Date.now(); send(next) }, wait)
  }
  // The value reads beside its label, on the line above; the track under them has the full width to be precise in.
  const track = <KitSlider testId={`ui-${node.id}-slider`} fill bare width={label ? available : Math.max(96, available - textWidth(shown, 13, 500) - 24)} min={0} max={stops} value={index} valueLabel="" aria-label={label ?? 'Value'} ariaValueText={shown}
    onChange={i => change(i, false)} onCommit={i => change(i, true)} />
  const figure = <Figures text={shown} color={t.text} size={13} lineHeight={18} weight={600} />
  if (!label) return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12, minWidth: 0 }}>{track}{figure}</div>
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ whiteSpace: 'normal', flexShrink: 1, minWidth: 0 }}>{label}</Label>
      {figure}
    </div>
    <div style={{ display: 'flex', flexDirection: 'row' }}>{track}</div>
  </div>
}

/** A toggle and its words, side by side: the words are part of the target. */
function LabeledToggle({ node, control, onToggle }: { node: UiElement; control: ReactNode; onToggle: () => void }) {
  const t = useTheme()
  const label = labelOf(node)
  const detail = str(node.props, 'detail')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
    {/* `textWidth` is an estimate: a little room to spare, or the last word wraps beside empty space. */}
    <div style={{ display: 'flex', alignItems: 'center', height: 20, flexShrink: 0 }}>{control}</div>
    <div onClick={onToggle} style={{ display: 'flex', flexDirection: 'column', flexShrink: 1, flexBasis: Math.ceil(Math.max(textWidth(label, 13), textWidth(detail ?? '', 12)) * 1.1) + 4, minWidth: 0, cursor: 'pointer' }}>
      {label && <Label color={t.text} size={13} lineHeight={20} style={{ whiteSpace: 'normal' }}>{label}</Label>}
      {detail && <Label color={t.textSecondary} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{detail}</Label>}
    </div>
  </div>
}

export function Switch({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const [checked, setChecked] = useEcho(bool(node.props, 'checked', bool(node.props, 'value')), handler(node.props, 'onChange') !== undefined)
  const change = (next: boolean) => { if (!bool(node.props, 'disabled')) { setChecked(next); send(next) } }
  return <LabeledToggle node={node} onToggle={() => change(!checked)} control={<KitSwitch testId={`ui-${node.id}-switch`} aria-label={labelOf(node, 'Switch')} checked={checked} disabled={bool(node.props, 'disabled')} onCheckedChange={change} />} />
}

export function Checkbox({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const [checked, setChecked] = useEcho(bool(node.props, 'checked', bool(node.props, 'value')), handler(node.props, 'onChange') !== undefined)
  const change = (next: boolean) => { if (!bool(node.props, 'disabled')) { setChecked(next); send(next) } }
  return <LabeledToggle node={node} onToggle={() => change(!checked)} control={<KitCheckbox testId={`ui-${node.id}-check`} aria-label={labelOf(node, 'Checkbox')} checked={checked} disabled={bool(node.props, 'disabled')} onCheckedChange={next => change(!!next)} />} />
}

/** The option a value names (`value` compares as JSON). */
const keyOfValue = (list: Option[], value: UiJson | undefined) => list.find(o => JSON.stringify(o.value) === JSON.stringify(value))?.key ?? ''

export function Segmented({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const width = useAvailable()
  const list = options(node.props, UI_DRAW.menuOptions)
  // A value none of the options has (a slider at 1 beside presets 2 and 4) marks nothing; only no value at all starts at the first.
  const given = json(node.props, 'value')
  const [key, setKey] = useEcho(given === undefined || given === null ? list[0]?.key ?? '' : keyOfValue(list, given), owned(node, 'value'))
  if (!list.length) return null
  const change = (next: string) => { setKey(next); send(list.find(o => o.key === next)?.value ?? next) }
  const items = list.map(o => ({ value: o.key, label: o.label }))
  const pad = list.length > UI_DRAW.segments ? null : fitSegments(list.map(o => o.label), width)
  // Labels that would be cut are read whole in a menu.
  if (pad === null) return <div style={{ display: 'flex', flexDirection: 'row' }}><KitSelect testId={`ui-${node.id}`} label={str(node.props, 'label', 'Options')} value={key} width={Math.min(FIELD_WIDTH, width || FIELD_WIDTH)} options={items} onValueChange={change} /></div>
  return <KitSegmented testId={`ui-${node.id}`} size="md" tone="neutral" segmentPadX={pad} aria-label={str(node.props, 'label', 'Options')} value={key} options={items} onChange={change} />
}

export function Select({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const width = useAvailable()
  const list = options(node.props, UI_DRAW.menuOptions)
  const [key, setKey] = useEcho<string | null>(keyOfValue(list, json(node.props, 'value')) || null, owned(node, 'value'))
  const label = str(node.props, 'label')
  return <Field node={node} label={label}>
    <KitSelect testId={`ui-${node.id}-select`} label={label ?? 'Choose'} placeholder={str(node.props, 'placeholder', 'Choose…')} value={key} width={Math.min(FIELD_WIDTH, width || FIELD_WIDTH)}
      options={list.map(o => ({ value: o.key, label: o.label }))}
      onValueChange={next => { setKey(next); send(list.find(o => o.key === next)?.value ?? next) }} />
    <LeftOut shown={list.length} total={optionCount(node.props)} noun="options" />
  </Field>
}

export function TextField({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const submit = useSend(node, 'onSubmit')
  const width = useAvailable()
  const [text, setText] = useEcho(str(node.props, 'value', ''), owned(node, 'value'))
  const label = str(node.props, 'label', 'Text')
  const change = (next: string) => { setText(next); send(next) }
  // `multiline`: the kit's text area, three lines growing to twelve; Enter starts a new line, so leaving it submits.
  return <Field node={node} label={str(node.props, 'label')}>
    {bool(node.props, 'multiline')
      ? <KitTextArea testId={`ui-${node.id}-field`} label={label} placeholder={str(node.props, 'placeholder')} value={text} onChange={change} onBlur={() => submit(text)}
        minRows={3} maxRows={12} width="100%" />
      : <KitTextField testId={`ui-${node.id}-field`} label={label} placeholder={str(node.props, 'placeholder')} value={text} mono={bool(node.props, 'mono')}
        onChange={change} onSubmit={() => submit(text)} size="lg" width={Math.min(FIELD_WIDTH, width || FIELD_WIDTH)} />}
  </Field>
}

const NUMBER_WIDTH = 180
/** A number with its steps at the field's end: one press for the next one, or type it. */
export function NumberField({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const available = useAvailable()
  const min = num(node.props, 'min', -Infinity), max = num(node.props, 'max', Infinity)
  const value = num(node.props, 'value', 0)
  const [draft, setDraft] = useEcho(String(value), false)
  const unit = str(node.props, 'unit')
  const step = num(node.props, 'step', 1) || 1
  const move = (by: number) => {
    const next = Math.min(max, Math.max(min, Number(((Number(draft) || 0) + by * step).toFixed(6))))
    setDraft(String(next))
    if (next !== value) send(next)
  }
  const commit = () => {
    const next = Number(draft)
    if (draft.trim() === '' || !Number.isFinite(next)) { setDraft(String(value)); return }
    const bounded = Math.min(max, Math.max(min, next))
    setDraft(String(bounded))
    if (bounded !== value) send(bounded)
  }
  return <Field node={node} label={str(node.props, 'label')}>
    <KitTextField testId={`ui-${node.id}-field`} label={str(node.props, 'label', 'Number')} value={draft} size="lg" width={available && available <= FIELD_WIDTH ? available : NUMBER_WIDTH}
      onChange={setDraft} onBlur={commit} onSubmit={commit} shell={{ paddingRight: 4 }}
      trailing={<div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
        {unit && <UnitLabel unit={unit} />}
        <IconButton testId={`ui-${node.id}-less`} icon={iconSource('minus')!} label="Less" size="sm" glyph={14} disabled={Number(draft) <= min} onClick={() => move(-1)} />
        <IconButton testId={`ui-${node.id}-more`} icon={N.plus} label="More" size="sm" glyph={14} disabled={Number(draft) >= max} onClick={() => move(1)} />
      </div>} />
  </Field>
}

function UnitLabel({ unit }: { unit: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexShrink: 0, pointerEvents: 'none' }}><Label color={t.textSecondary} size={12}>{unit}</Label></div>
}

function Field({ node, label, children }: { node: UiElement; label?: string; children: React.ReactNode }) {
  const t = useTheme()
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    {label && <Label color={t.text} size={13} lineHeight={18} weight={500}>{label}</Label>}
    {children}
  </div>
}

/** A choice's mark: an empty ring that says "pick one", then the accent disc with its check drawing in. */
const MARK = 18
const CHECK = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.6"><path d="M7 12.6 10.4 16 17 8.6"/></svg>'
function Mark({ on, quiet, draw }: { on: boolean; quiet: boolean; draw: boolean }) {
  const c = useControls()
  const move = { duration: REDUCED_MOTION ? 0 : DURATION.quick, ease: [...EASE.out] as [number, number, number, number] }
  const stroke = on && draw ? strokeDraw(24, 60) : undefined
  return <div style={{ position: 'relative', width: MARK, height: MARK, marginTop: 1, flexShrink: 0, pointerEvents: 'none' }}>
    <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { opacity: quiet || on ? 0 : 1 }, transition: move } : undefined}
      style={{ position: 'absolute', left: 0, top: 0, width: MARK, height: MARK, borderRadius: MARK / 2, borderWidth: 1.5, borderColor: c.check.edge }} />
    {on && <div paintTransform={PATCHED_NATIVE && draw ? { initial: { opacity: 0, ...(REDUCED_MOTION ? {} : { scale: 0.8 }) }, animate: { opacity: 1, ...(REDUCED_MOTION ? {} : { scale: 1 }) }, transition: { ...move, duration: DURATION.quick } } : undefined}
      style={{ position: 'absolute', left: 0, top: 0, width: MARK, height: MARK, borderRadius: MARK / 2, backgroundColor: c.check.on }}>
      <svg source={CHECK} {...(stroke ? { paintAnimation: stroke } : {})} style={{ width: MARK, height: MARK, color: c.check.tick }} />
    </div>}
  </div>
}

/**
 * One tap answers: the options are rows of one surface, each led by a ring. Choosing one calls `onChoose` with the option's
 * value, or, with no handler, replies in the thread as the reader ("Portland", the value as JSON for the agent). The chosen row
 * keeps its check and the others step back, so the block reads as answered: now, and whenever the transcript says it was
 * (`UiRenderContext.answered`). ↑ and ↓ move between rows, Enter or Space chooses.
 */
export function Choice({ node }: { node: UiElement }) {
  const t = useTheme()
  const flat = useInset()
  const available = useAvailable()
  const { act, interactive, dispatch, replies, canReply = true } = useUi()
  const renderer = useGpuix()?.renderer
  const name = handler(node.props, 'onChoose')
  const list = options(node.props, UI_DRAW.choices)
  const rows = useRef(new Map<number, PublicInstance>())
  const [picked, setPicked] = useKept<string | null>(`${node.id}:chosen`, () => keyOfValue(list, json(node.props, 'value')) || null)
  const [draw, setDraw] = useState(false)
  // What the conversation says was chosen: it outlives this row, a restart and this device. Without a handler it is the only
  // truth (an answer that could not be sent is not chosen); a handler's choice is the reader's own tap until then. The look is
  // settled either way, and tapping another option answers again.
  const answered = answeredOption(node.id, list, replies)?.key ?? null
  const chosen = name ? picked ?? answered : answered ?? picked
  const open = interactive && (!!name || canReply)
  const choose = (option: Option) => {
    if (!open || chosen === option.key) return
    setDraw(true)
    if (name || replies === undefined) setPicked(option.key)
    if (name) dispatch(name, [option.value])
    else act({ kind: 'reply', text: option.label, label: option.label, value: option.value, node: node.id })
  }
  const focus = (i: number) => { const row = rows.current.get((i + list.length) % list.length); if (row) renderer?.focusElement?.(row.id) }
  const states = useRowStates(open)
  const label = str(node.props, 'label')
  const at = Math.max(0, list.findIndex(o => o.key === chosen))
  const body = list.map((option, i) => {
    const on = chosen === option.key
    const quiet = chosen !== null && !on
    return <div key={option.key} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      {i > 0 && <RowLine inset={(flat ? 0 : SURFACE.padX) + MARK + 10} />}
      <div ref={(row: PublicInstance | null) => { if (row) rows.current.set(i, row); else rows.current.delete(i) }}
        testId={`ui-${node.id}-option-${option.key}`} role="radio" aria-checked={on} aria-label={option.label} aria-disabled={!open || undefined} tabIndex={i === at && open ? 0 : -1}
        onClick={() => choose(option)}
        onKeyDown={e => {
          if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); choose(option) }
          else if (e.key === 'down' || e.key === 'up') { e.preventDefault?.(); focus(i + (e.key === 'down' ? 1 : -1)) }
        }}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingLeft: flat ? 0 : SURFACE.padX, paddingRight: SURFACE.padX, paddingTop: option.detail ? 8 : 11, paddingBottom: option.detail ? 8 : 11, ...(flat ? { borderRadius: 8 } : rowCorners(i === 0, i === list.length - 1)), ...states }}>
        <Mark on={on} quiet={quiet} draw={draw} />
        <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { opacity: quiet ? 0.5 : 1 }, transition: { duration: DURATION.quick, ease: [...EASE.out] } } : undefined}
          style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
          <Line text={option.label} width={available - (flat ? 0 : SURFACE.padX) - SURFACE.padX - MARK - 10} color={t.text} size={14} lineHeight={20} weight={500} select={false} />
          {option.detail && <text style={{ color: t.textSecondary, fontSize: 12, lineHeight: 17, fontFamily: UI_FONT }}>{option.detail}</text>}
        </div>
      </div>
    </div>
  })
  return <div testId={`ui-${node.id}`} role="radiogroup" aria-label={label} style={{ display: 'flex', flexDirection: 'column', gap: 8, flexGrow: 1, minWidth: 0 }}>
    {label && <Line text={label} width={available} color={t.text} size={14} lineHeight={20} weight={600} style={{ maxWidth: measureOf(label, 14, 600) }} />}
    {textOf(node.children).trim() ? <Flow nodes={node.children} /> : null}
    {list.length > 0 && (flat ? <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{body}</div> : <Surface>{body}</Surface>)}
    <LeftOut shown={list.length} total={optionCount(node.props)} noun="options" />
  </div>
}
