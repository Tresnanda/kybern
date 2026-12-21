// Inputs: Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice. Each is the app's own
// control (Ink buttons, Toggle, Segmented, ValueMenu, Field), so a block's control feels like every other one.
//
// The block owns the value (`value` prop) and hears about changes through its handler. The runtime answers in its own
// time, so each control echoes the reader's change at once and takes the block's value again as soon as the block sends
// a new one (`useEcho`). A `Slider` sends its value at most every `UI_LIMITS.minIntervalMs` while it moves and once more
// on release.
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { UI_LIMITS, type UiElement, type UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { RECOIL, SELECT } from "../../components/liquid/motion";
import { ValueMenu } from "../../ui/ActionMenu";
import { Check } from "../../ui/CheckRow";
import { haptics } from "../../ui/haptics";
import { Button as InkButton, Field, Icon, T, Tap, type ButtonRole } from "../../ui/primitives";
import { Segmented as InkSegmented } from "../../ui/Segmented";
import { radius, useTheme } from "../../ui/theme";
import { Toggle } from "../../ui/Toggle";
import { GAP, useUi } from "./context";
import { UiChildren } from "./Node";
import { bool, handler, json, num, onlyText, options, str, textOf, type Option } from "./props";
import { iconName } from "./text";

/** The block's value, or the reader's newer change until the block answers with a value of its own. */
export function useEcho<T>(prop: T): [T, (value: T) => void] {
  const [state, setState] = useState({ prop, local: prop });
  const current = Object.is(state.prop, prop) ? state.local : prop;
  return [current, (value) => setState({ prop, local: value })];
}

const labelOf = (node: UiElement, fallback = "") => str(node.props, "label") || textOf(node.children).trim() || fallback;

function useSend(node: UiElement, key: string) {
  const { dispatch, interactive } = useUi();
  const name = handler(node.props, key);
  return (...args: UiJson[]) => {
    if (interactive && name) dispatch(name, args);
  };
}

const ROLE: Record<string, ButtonRole> = { primary: "prominent", secondary: "tinted", ghost: "plain" };

export function Button({ node }: { node: UiElement }) {
  const send = useSend(node, "onClick");
  const icon = iconName(str(node.props, "icon"));
  return (
    <View style={{ flexDirection: "row" }}>
      <InkButton
        role={ROLE[str(node.props, "variant", "secondary")] ?? "tinted"}
        size="medium"
        disabled={bool(node.props, "disabled")}
        {...(icon ? { icon } : {})}
        onPress={() => send()}
      >
        {labelOf(node, "Continue")}
      </InkButton>
    </View>
  );
}

/** `format`: `"{value} min"`-style text for the value (else `unit` after it). */
export function formatValue(value: number, format: string | undefined, unit: string | undefined): string {
  const shown = Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (format) return /\{(value)?\}/.test(format) ? format.replace(/\{(value)?\}/g, shown) : format;
  return unit ? `${shown} ${unit}` : shown;
}

const TRACK = 4;
const THUMB = 26;
const HEIGHT = 32;

export function Slider({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const send = useSend(node, "onChange");
  const min = num(node.props, "min", 0);
  const max = Math.max(min + 1e-9, num(node.props, "max", 100));
  const step = Math.max((max - min) / 1000, num(node.props, "step", 1) || 1);
  const stops = Math.max(1, Math.round((max - min) / step));
  const toValue = (i: number) => Number((min + i * step).toFixed(6));
  const [value, setValue] = useEcho(num(node.props, "value", min));
  const index = Math.round((Math.min(max, Math.max(min, value)) - min) / step);
  const label = str(node.props, "label");
  const shown = formatValue(value, str(node.props, "format"), str(node.props, "unit"));
  const [width, setWidth] = useState(0);
  const span = Math.max(0, width - THUMB);
  const x = useSharedValue(0);
  const held = useSharedValue(1);
  const dragging = useSharedValue(false);
  const last = useSharedValue(index);
  const start = useSharedValue(0);
  // Few stops tick like detents; a long range (a day of the year) would buzz on every step.
  const detents = stops <= 24;

  useEffect(() => {
    last.set(index);
    if (!dragging.get()) x.set(span ? withSpring((index / stops) * span, SELECT) : 0);
  }, [index, stops, span, x, last, dragging]);

  const lastSent = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (pending.current && clearTimeout(pending.current)), []);
  const change = (i: number, commit: boolean) => {
    const next = toValue(i);
    setValue(next);
    if (detents && !commit) haptics.select();
    if (pending.current) {
      clearTimeout(pending.current);
      pending.current = null;
    }
    const wait = UI_LIMITS.minIntervalMs - (Date.now() - lastSent.current);
    if (commit || wait <= 0) {
      lastSent.current = Date.now();
      send(next);
    } else {
      pending.current = setTimeout(() => {
        pending.current = null;
        lastSent.current = Date.now();
        send(next);
      }, wait);
    }
  };

  const pan = Gesture.Pan()
    .activeOffsetX([-4, 4])
    .failOffsetY([-12, 12])
    .hitSlop({ top: 6, bottom: 6 })
    .onBegin((event) => {
      const onThumb = Math.abs(event.x - (x.get() + THUMB / 2)) <= THUMB;
      start.set(onThumb ? x.get() - event.x : -THUMB / 2);
      held.set(withSpring(1.1, SELECT));
    })
    .onStart(() => dragging.set(true))
    .onUpdate((event) => {
      const at = Math.max(0, Math.min(span, event.x + start.get()));
      x.set(at);
      const i = span ? Math.round((at / span) * stops) : 0;
      if (i !== last.get()) {
        last.set(i);
        scheduleOnRN(change, i, false);
      }
    })
    .onEnd(() => {
      const i = last.get();
      x.set(withSpring(span ? (i / stops) * span : 0, SELECT));
      scheduleOnRN(change, i, true);
    })
    .onFinalize(() => {
      dragging.set(false);
      held.set(withSpring(1, RECOIL));
    });
  const tap = Gesture.Tap()
    .hitSlop({ top: 6, bottom: 6 })
    .onEnd((event) => {
      const at = Math.max(0, Math.min(span, event.x - THUMB / 2));
      const i = span ? Math.round((at / span) * stops) : 0;
      x.set(withSpring((i / stops) * span, SELECT));
      last.set(i);
      scheduleOnRN(change, i, true);
    });

  const fill = useAnimatedStyle(() => ({ width: x.get() + THUMB / 2 }));
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }, { scale: held.get() }] }));
  return (
    <View style={{ gap: 6, minWidth: 0 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
        {label ? (
          <T variant="subhead" numberOfLines={1} style={{ flexShrink: 1 }}>
            {label}
          </T>
        ) : (
          <View />
        )}
        <T variant="subhead" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
          {shown}
        </T>
      </View>
      <GestureDetector gesture={Gesture.Race(pan, tap)}>
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={label ?? "Value"}
          accessibilityValue={{ text: shown }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => {
            const i = Math.max(0, Math.min(stops, index + (event.nativeEvent.actionName === "increment" ? 1 : -1)));
            if (i !== index) change(i, true);
          }}
          onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
          style={{ height: HEIGHT, justifyContent: "center" }}
        >
          <View pointerEvents="none" style={{ position: "absolute", left: THUMB / 2, right: THUMB / 2, top: (HEIGHT - TRACK) / 2, height: TRACK, borderRadius: TRACK / 2, backgroundColor: colors.line }} />
          <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: (HEIGHT - TRACK) / 2, height: TRACK, borderRadius: TRACK / 2, backgroundColor: colors.accent }, fill]} />
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                left: 0,
                top: (HEIGHT - THUMB) / 2,
                width: THUMB,
                height: THUMB,
                borderRadius: THUMB / 2,
                opacity: width ? 1 : 0,
                backgroundColor: dark ? colors.prominent : colors.surface,
                boxShadow: dark ? "0 1px 4px #00000066" : "0 2px 6px #0000002E, 0 0 0 0.5px #0000000F",
              },
              thumb,
            ]}
          />
        </View>
      </GestureDetector>
    </View>
  );
}

function LabeledControl({ node, control, leading = false }: { node: UiElement; control: React.ReactNode; leading?: boolean }) {
  const label = labelOf(node);
  const detail = str(node.props, "detail");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: GAP.md, minHeight: 44, minWidth: 0 }}>
      {leading ? control : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        {label ? <T variant="callout">{label}</T> : null}
        {detail ? (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        ) : null}
      </View>
      {leading ? null : control}
    </View>
  );
}

export function Switch({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const [checked, setChecked] = useEcho(bool(node.props, "checked", bool(node.props, "value")));
  return (
    <LabeledControl
      node={node}
      control={
        <Toggle
          accessibilityLabel={labelOf(node, "Switch")}
          value={checked}
          disabled={bool(node.props, "disabled")}
          onValueChange={(next) => {
            setChecked(next);
            send(next);
          }}
        />
      }
    />
  );
}

export function Checkbox({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const [checked, setChecked] = useEcho(bool(node.props, "checked", bool(node.props, "value")));
  const label = labelOf(node, "Checkbox");
  const detail = str(node.props, "detail");
  return (
    <Tap
      label={label}
      selected={checked}
      feedback="highlight"
      disabled={bool(node.props, "disabled")}
      onPress={() => {
        haptics.select();
        setChecked(!checked);
        send(!checked);
      }}
      style={{ flexDirection: "row", alignItems: "center", gap: GAP.md }}
    >
      <Check checked={checked} size={22} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="callout">{label}</T>
        {detail ? (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        ) : null}
      </View>
    </Tap>
  );
}

/** The option a value names (`value` compares as JSON). */
const keyOfValue = (list: Option[], value: UiJson | undefined) => list.find((o) => JSON.stringify(o.value) === JSON.stringify(value))?.key ?? "";

export function Segmented({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const list = options(node.props).slice(0, 5);
  const [key, setKey] = useEcho(keyOfValue(list, json(node.props, "value")) || list[0]?.key || "");
  if (!list.length) return null;
  return (
    <InkSegmented
      compact
      label={str(node.props, "label", "Options")}
      value={key}
      options={list.map((o) => ({ value: o.key, label: o.label }))}
      onChange={(next) => {
        setKey(next);
        send(list.find((o) => o.key === next)?.value ?? next);
      }}
    />
  );
}

/** A "Name   value ⌄" row whose menu grows out of the value (the app's `ValueMenu`). */
export function Select({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const send = useSend(node, "onChange");
  const list = options(node.props).slice(0, 50);
  const [key, setKey] = useEcho(keyOfValue(list, json(node.props, "value")) || null);
  const label = str(node.props, "label");
  const current = list.find((o) => o.key === key);
  const shown = current?.label ?? str(node.props, "placeholder", "Choose");
  return (
    <ValueMenu
      title={label}
      label={`${label ?? "Choose"}: ${shown}`}
      items={list.map((o) => ({
        title: o.label,
        ...(o.detail ? { subtitle: o.detail } : {}),
        checked: o.key === key,
        onPress: () => {
          setKey(o.key);
          send(o.value);
        },
      }))}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: GAP.md }}
      valueStyle={{ maxWidth: "60%" }}
    >
      {(value) => (
        <>
          <T variant="callout" numberOfLines={1} style={{ flexShrink: 1 }}>
            {label ?? ""}
          </T>
          {value(
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <T variant="callout" tone={current ? "ink" : "secondary"} numberOfLines={1} style={{ flexShrink: 1 }}>
                {shown}
              </T>
              <Icon name="chevron.up.chevron.down" size={13} color={colors.secondary} />
            </View>,
          )}
        </>
      )}
    </ValueMenu>
  );
}

export function TextField({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const submit = useSend(node, "onSubmit");
  const [text, setText] = useEcho(str(node.props, "value", ""));
  const label = str(node.props, "label");
  return (
    <Field
      label={label ?? "Text"}
      hideLabel={!label}
      value={text}
      placeholder={str(node.props, "placeholder")}
      multiline={bool(node.props, "multiline")}
      onChangeText={(next) => {
        setText(next);
        send(next);
      }}
      onSubmitEditing={() => submit(text)}
      returnKeyType={handler(node.props, "onSubmit") ? "send" : "done"}
    />
  );
}

export function NumberField({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const min = num(node.props, "min", -Infinity);
  const max = num(node.props, "max", Infinity);
  const value = num(node.props, "value", 0);
  const [draft, setDraft] = useEcho(String(value));
  const label = str(node.props, "label");
  const commit = () => {
    const next = Number(draft);
    if (draft.trim() === "" || !Number.isFinite(next)) {
      setDraft(String(value));
      return;
    }
    const bounded = Math.min(max, Math.max(min, next));
    setDraft(String(bounded));
    if (bounded !== value) send(bounded);
  };
  return (
    <Field
      label={label ?? "Number"}
      hideLabel={!label}
      value={draft}
      keyboardType="decimal-pad"
      onChangeText={setDraft}
      onBlur={commit}
      onSubmitEditing={commit}
      style={{ fontVariant: ["tabular-nums"] }}
    />
  );
}

/**
 * One tap answers: each option is a row; choosing it calls `onChoose` with the option's value, or, with no handler,
 * replies in the thread as the reader. The chosen row keeps its mark and the others step back, so the block reads as
 * answered.
 */
export function Choice({ node }: { node: UiElement }) {
  const { colors } = useTheme();
  const { interactive, dispatch } = useUi();
  const name = handler(node.props, "onChoose");
  const list = options(node.props).slice(0, 12);
  const [chosen, setChosen] = useState<string | null>(() => keyOfValue(list, json(node.props, "value")) || null);
  const label = str(node.props, "label");
  const choose = (option: Option) => {
    if (!interactive || !name) return;
    // The session turns a Choice with no handler of its own into a reply (`$choose:`); once is enough.
    if (chosen && name.startsWith("$choose:")) return;
    haptics.select();
    setChosen(option.key);
    dispatch(name, [option.value]);
  };
  return (
    <View accessibilityRole="radiogroup" style={{ gap: GAP.sm, minWidth: 0 }}>
      {label ? (
        <T variant="subhead" tone="secondary">
          {label}
        </T>
      ) : null}
      {!onlyText(node.children) || textOf(node.children).trim() ? <UiChildren nodes={node.children} /> : null}
      {list.map((option) => {
        const on = chosen === option.key;
        const quiet = chosen !== null && !on;
        return (
          <Tap
            key={option.key}
            label={option.label}
            hint={option.detail}
            selected={on}
            pressScale={0.98}
            onPress={() => choose(option)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 52,
              paddingHorizontal: 16,
              paddingVertical: 10,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: on ? colors.accent : colors.line,
              backgroundColor: on ? colors.accentSoft : undefined,
              opacity: quiet ? 0.5 : 1,
            }}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="label">{option.label}</T>
              {option.detail ? (
                <T variant="footnote" tone="secondary">
                  {option.detail}
                </T>
              ) : null}
            </View>
            {on ? <Icon name="checkmark" size={17} color={colors.accent} /> : null}
          </Tap>
        );
      })}
    </View>
  );
}
