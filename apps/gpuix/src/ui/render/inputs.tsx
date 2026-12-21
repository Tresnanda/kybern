// Inputs: Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice. Every control is the kit's.
//
// The block owns the value (`value` prop) and hears about changes through its handler (`onChange`, `onClick`…). The
// runtime answers in its own time, so each control echoes the reader's change at once and takes the block's value
// again as soon as the block sends a new one (`useEcho`). A `Slider` sends its value at most every `UI_LIMITS.minIntervalMs`
// while it moves and once more on release.
import { useEffect, useRef, useState } from 'react'
import { UI_LIMITS, type UiElement, type UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Button as KitButton, type ButtonVariant } from '../../kit/Button.tsx'
import { Checkbox as KitCheckbox } from '../../kit/Checkbox.tsx'
import { Segmented as KitSegmented } from '../../kit/Segmented.tsx'
import { Select as KitSelect } from '../../kit/Select.tsx'
import { Slider as KitSlider } from '../../kit/Slider.tsx'
import { Switch as KitSwitch } from '../../kit/Switch.tsx'
import { TextField as KitTextField } from '../../kit/Field.tsx'
import { TextArea as KitTextArea } from '../../kit/TextArea.tsx'
import { N } from '../../nav/glyphs.ts'
import { ink, Label, useTheme } from '../../ui.tsx'
import { GAP, UI_FONT, useUi } from './context.tsx'
import { bool, handler, json, num, oneOf, onlyText, options, str, textOf, type Option } from './props.ts'
import { iconSource } from './text.tsx'
import { UiChildren } from './Node.tsx'

/** The block's value, or the reader's newer change until the block answers with a value of its own. */
export function useEcho<T>(prop: T): [T, (value: T) => void] {
  const [state, setState] = useState({ prop, local: prop })
  const current = Object.is(state.prop, prop) ? state.local : prop
  return [current, value => setState({ prop, local: value })]
}

const labelOf = (node: UiElement, fallback = '') => str(node.props, 'label') ?? (textOf(node.children).trim() || fallback)

function useSend(node: UiElement, key: string) {
  const { dispatch, interactive } = useUi()
  const name = handler(node.props, key)
  return (...args: UiJson[]) => { if (interactive && name) dispatch(name, args) }
}

export function Button({ node }: { node: UiElement }) {
  const send = useSend(node, 'onClick')
  const variant = oneOf<ButtonVariant>(node.props, 'variant', ['primary', 'secondary', 'ghost'], 'secondary')
  const icon = iconSource(str(node.props, 'icon'))
  const text = labelOf(node, 'Continue')
  return <div style={{ display: 'flex', flexDirection: 'row' }}>
    <KitButton testId={`ui-${node.id}`} variant={variant} danger={bool(node.props, 'danger')} disabled={bool(node.props, 'disabled')} {...(icon ? { icon } : {})} onClick={() => send()}>{text}</KitButton>
  </div>
}

/** `format`: `"{value} min"`-style text for the value (else `unit` after it). */
export function formatValue(value: number, format: string | undefined, unit: string | undefined): string {
  const shown = Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (format) return /\{(value)?\}/.test(format) ? format.replace(/\{(value)?\}/g, shown) : format
  return unit ? `${shown} ${unit}` : shown
}

export function Slider({ node }: { node: UiElement }) {
  const t = useTheme()
  const send = useSend(node, 'onChange')
  const min = num(node.props, 'min', 0)
  const max = Math.max(min + 1e-9, num(node.props, 'max', 100))
  const step = Math.max((max - min) / 1000, num(node.props, 'step', 1) || 1)
  // The kit slider moves in whole steps: it runs over step indices and this maps them back.
  const stops = Math.max(1, Math.round((max - min) / step))
  const toValue = (i: number) => Number((min + i * step).toFixed(6))
  const [value, setValue] = useEcho(num(node.props, 'value', min))
  const index = Math.round((Math.min(max, Math.max(min, value)) - min) / step)
  const label = str(node.props, 'label')
  const shown = formatValue(value, str(node.props, 'format'), str(node.props, 'unit'))
  const last = useRef(0), pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current) }, [])
  const change = (i: number, commit: boolean) => {
    const next = toValue(i)
    setValue(next)
    if (pending.current) { clearTimeout(pending.current); pending.current = null }
    const wait = UI_LIMITS.minIntervalMs - (Date.now() - last.current)
    if (commit || wait <= 0) { last.current = Date.now(); send(next) }
    else pending.current = setTimeout(() => { pending.current = null; last.current = Date.now(); send(next) }, wait)
  }
  // With a label the track takes the rest of the row; alone it keeps the kit's width, so it sits well beside other controls.
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: GAP.md, minWidth: 0 }}>
    {label && <Label color={t.text} size={13} style={{ flexShrink: 1, maxWidth: 200, minWidth: 48 }} truncate>{label}</Label>}
    <KitSlider testId={`ui-${node.id}-slider`} fill={!!label} min={0} max={stops} value={index} valueLabel={shown.length <= 6 ? shown : ''} aria-label={label ?? 'Value'} ariaValueText={shown}
      onChange={i => change(i, false)} onCommit={i => change(i, true)} />
    {shown.length > 6 && <Label color={t.textTertiary} size={13} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{shown}</Label>}
  </div>
}

function LabeledToggle({ node, control }: { node: UiElement; control: React.ReactNode }) {
  const t = useTheme()
  const label = labelOf(node)
  const detail = str(node.props, 'detail')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: GAP.md, minWidth: 0 }}>
    {node.type === 'Checkbox' && control}
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      {label && <Label color={t.text} size={13} style={{ whiteSpace: 'normal' }}>{label}</Label>}
      {detail && <Label color={t.textSecondary} size={12} style={{ whiteSpace: 'normal' }}>{detail}</Label>}
    </div>
    {node.type !== 'Checkbox' && control}
  </div>
}

export function Switch({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const [checked, setChecked] = useEcho(bool(node.props, 'checked', bool(node.props, 'value')))
  return <LabeledToggle node={node} control={<KitSwitch testId={`ui-${node.id}-switch`} aria-label={labelOf(node, 'Switch')} checked={checked} disabled={bool(node.props, 'disabled')} onCheckedChange={next => { setChecked(next); send(next) }} />} />
}

export function Checkbox({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const [checked, setChecked] = useEcho(bool(node.props, 'checked', bool(node.props, 'value')))
  return <LabeledToggle node={node} control={<KitCheckbox testId={`ui-${node.id}-check`} aria-label={labelOf(node, 'Checkbox')} checked={checked} disabled={bool(node.props, 'disabled')} onCheckedChange={next => { setChecked(!!next); send(!!next) }} />} />
}

/** The option a value names (`value` compares as JSON). */
const keyOfValue = (list: Option[], value: UiJson | undefined) => list.find(o => JSON.stringify(o.value) === JSON.stringify(value))?.key ?? ''

export function Segmented({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const list = options(node.props).slice(0, 6)
  const [key, setKey] = useEcho(keyOfValue(list, json(node.props, 'value')) || list[0]?.key || '')
  if (!list.length) return null
  return <div style={{ display: 'flex', flexDirection: 'row' }}>
    <KitSegmented testId={`ui-${node.id}`} size="sm" aria-label={str(node.props, 'label', 'Options')} value={key}
      options={list.map(o => ({ value: o.key, label: o.label }))}
      onChange={next => { setKey(next); send(list.find(o => o.key === next)?.value ?? next) }} />
  </div>
}

export function Select({ node }: { node: UiElement }) {
  const t = useTheme()
  const send = useSend(node, 'onChange')
  const list = options(node.props).slice(0, 200)
  const [key, setKey] = useEcho(keyOfValue(list, json(node.props, 'value')) || null)
  const label = str(node.props, 'label')
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: GAP.md, minWidth: 0 }}>
    {label && <Label color={t.text} size={13} style={{ flexGrow: 1, flexBasis: 0 }} truncate>{label}</Label>}
    <KitSelect testId={`ui-${node.id}-select`} label={label ?? 'Choose'} placeholder={str(node.props, 'placeholder', 'Choose…')} value={key}
      options={list.map(o => ({ value: o.key, label: o.label }))}
      onValueChange={next => { setKey(next); send(list.find(o => o.key === next)?.value ?? next) }} />
  </div>
}

export function TextField({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const submit = useSend(node, 'onSubmit')
  const [text, setText] = useEcho(str(node.props, 'value', ''))
  const label = str(node.props, 'label', 'Text')
  const change = (next: string) => { setText(next); send(next) }
  // `multiline`: the kit's text area, three lines growing to twelve; Enter starts a new line, so leaving it submits.
  return <Field node={node} label={str(node.props, 'label')}>
    {bool(node.props, 'multiline')
      ? <KitTextArea testId={`ui-${node.id}-field`} label={label} placeholder={str(node.props, 'placeholder')} value={text} onChange={change} onBlur={() => submit(text)}
        minRows={3} maxRows={12} width="100%" />
      : <KitTextField testId={`ui-${node.id}-field`} label={label} placeholder={str(node.props, 'placeholder')} value={text} mono={bool(node.props, 'mono')}
        onChange={change} onSubmit={() => submit(text)} width="100%" />}
  </Field>
}

export function NumberField({ node }: { node: UiElement }) {
  const send = useSend(node, 'onChange')
  const min = num(node.props, 'min', -Infinity), max = num(node.props, 'max', Infinity)
  const value = num(node.props, 'value', 0)
  const [draft, setDraft] = useEcho(String(value))
  const unit = str(node.props, 'unit')
  const commit = () => {
    const next = Number(draft)
    if (draft.trim() === '' || !Number.isFinite(next)) { setDraft(String(value)); return }
    const bounded = Math.min(max, Math.max(min, next))
    setDraft(String(bounded))
    if (bounded !== value) send(bounded)
  }
  return <Field node={node} label={str(node.props, 'label')}>
    <KitTextField testId={`ui-${node.id}-field`} label={str(node.props, 'label', 'Number')} value={draft} width={112} style={{ fontVariantNumeric: 'tabular-nums' } as never}
      onChange={setDraft} onBlur={commit} onSubmit={commit}
      {...(unit ? { trailing: <UnitLabel unit={unit} /> } : {})} />
  </Field>
}

function UnitLabel({ unit }: { unit: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexShrink: 0, pointerEvents: 'none' }}><Label color={t.textTertiary} size={12}>{unit}</Label></div>
}

function Field({ node, label, children }: { node: UiElement; label?: string; children: React.ReactNode }) {
  const t = useTheme()
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    {label && <Label color={t.textSecondary} size={12} weight={500}>{label}</Label>}
    {children}
  </div>
}

/**
 * One tap answers: each option is a row; choosing it calls `onChoose` with the option's value, or, with no handler,
 * replies in the thread as the reader ("Chose Portland", the value as JSON for the agent). The chosen row keeps its
 * mark and the others step back, so the block reads as answered.
 */
export function Choice({ node }: { node: UiElement }) {
  const t = useTheme()
  const { act, interactive, dispatch } = useUi()
  const name = handler(node.props, 'onChoose')
  const list = options(node.props).slice(0, 12)
  const [chosen, setChosen] = useState<string | null>(() => keyOfValue(list, json(node.props, 'value')) || null)
  const choose = (option: Option) => {
    if (!interactive || (chosen && !name)) return
    setChosen(option.key)
    if (name) dispatch(name, [option.value])
    else act({ kind: 'reply', text: option.label, label: option.label, value: option.value })
  }
  return <div testId={`ui-${node.id}`} role="radiogroup" style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    {str(node.props, 'label') && <Label color={t.textSecondary} size={13} style={{ whiteSpace: 'normal' }}>{str(node.props, 'label')!}</Label>}
    {!onlyText(node.children) || textOf(node.children).trim() ? <UiChildren nodes={node.children} /> : null}
    {list.map(option => {
      const on = chosen === option.key
      const quiet = chosen !== null && !on
      return <div key={option.key} testId={`ui-${node.id}-option-${option.key}`} role="radio" aria-checked={on} tabIndex={0}
        onClick={() => choose(option)} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') choose(option) }}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderRadius: 9, borderWidth: 1,
          borderColor: on ? t.link : t.cardEdge, backgroundColor: on ? ink(t, 0.04) : 'transparent', opacity: quiet ? 0.55 : 1,
          ...(chosen && !name ? {} : { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.04) } }), focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 1 } }}>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <text style={{ color: t.text, fontSize: 14, lineHeight: 20, fontWeight: 500, fontFamily: UI_FONT }}>{option.label}</text>
          {option.detail && <text style={{ color: t.textSecondary, fontSize: 12, lineHeight: 17, fontFamily: UI_FONT }}>{option.detail}</text>}
        </div>
        {on && <svg source={N.check} style={{ width: 16, height: 16, flexShrink: 0, color: t.link }} />}
      </div>
    })}
  </div>
}
