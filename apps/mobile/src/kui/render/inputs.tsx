// Inputs: Button, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice (`Slider` has its own file). Each
// is the app's own control, so a block's control feels like every other one.
//
// The block owns the value and hears about changes through its handler. Each control shows the reader's change at once
// and takes the block's value when the block has answered (`useOptimistic`). Nothing buzzes but a step crossed, a
// segment changed and a choice sent.
import { memo, useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import Animated from "react-native-reanimated";
import type { UiElement, UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { answeredOption } from "../../../../../packages/kybern-client/src/ui/replies.ts";
import { CSS_EASE_OUT, DURATION } from "../../components/liquid/motion";
import { ValueMenu } from "../../ui/ActionMenu";
import { Button as InkButton, Field, Icon, T, type ButtonRole } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { showToast } from "../../ui/Toast";
import { Toggle } from "../../ui/Toggle";
import { alpha, GAP, useKept, useTextFactor, useUi, useWidth } from "./context";
import { UiChildren } from "./Node";
import { useOptimistic, useSend } from "./optimistic";
import { bool, handler, json, num, optionCount, options, str, textOf, type Option } from "./props";
import { Segments } from "./segments";
import { LeftOut } from "./leftOut";
import { tick } from "./slider";
import { GroupLine, GroupSurface, LEAD_GAP, Mark, PressRow, RowLine, TARGET, useInset } from "./surface";
import { CONTROL_MAX, STEPPER, wordWidth } from "./metrics";
import { iconName } from "./text";

const labelOf = (node: UiElement, fallback = "") => str(node.props, "label") || textOf(node.children).trim() || fallback;

const ROLE: Record<string, ButtonRole> = { primary: "prominent", secondary: "tinted", ghost: "plain" };
/** How long a Copy button says it copied. */
const COPIED_MS = 1500;

export const Button = memo(function Button({ node }: { node: UiElement }) {
  const send = useSend(node, "onClick");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = labelOf(node, "Continue");
  // A button that copies shows the copy glyph, whatever the block called it, and a check once it has.
  const copies = /^copy\b/i.test(label);
  const icon = copied ? "checkmark" : copies ? "doc.on.doc" : iconName(str(node.props, "icon"));
  return (
    <View style={{ flexDirection: "row" }}>
      <InkButton
        role={ROLE[str(node.props, "variant", "secondary")] ?? "tinted"}
        size="medium"
        disabled={bool(node.props, "disabled")}
        label={copied ? "Copied" : label}
        {...(icon ? { icon } : {})}
        onPress={() =>
          void send().then((acted) => {
            if (!acted.includes("copy")) return;
            if (icon) setCopied(true);
            else showToast("Copied");
          })
        }
      >
        {label}
      </InkButton>
    </View>
  );
});

/** Above and below a label of several lines, so rows of them stay apart; one line has it inside the target. */
const ROW_AIR = 7;

export const Switch = memo(function Switch({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const { value, show, until } = useOptimistic(bool(node.props, "checked", bool(node.props, "value")));
  const label = labelOf(node);
  const detail = str(node.props, "detail");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: GAP.md, minHeight: TARGET, paddingVertical: ROW_AIR, minWidth: 0, maxWidth: CONTROL_MAX }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        {label ? <T variant="callout">{label}</T> : null}
        {detail ? (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        ) : null}
      </View>
      <Toggle
        accessibilityLabel={label || "Switch"}
        value={value}
        disabled={bool(node.props, "disabled")}
        onValueChange={(next) => {
          show(next);
          until(send(next));
        }}
      />
    </View>
  );
});

export const Checkbox = memo(function Checkbox({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const { value, show, until } = useOptimistic(bool(node.props, "checked", bool(node.props, "value")));
  const label = labelOf(node, "Checkbox");
  const detail = str(node.props, "detail");
  const disabled = bool(node.props, "disabled");
  return (
    <PressRow
      bleed={GAP.sm}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityHint={detail}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => {
        show(!value);
        until(send(!value));
      }}
      style={{ flexDirection: "row", alignItems: "center", gap: LEAD_GAP, minHeight: TARGET, paddingVertical: ROW_AIR, opacity: disabled ? 0.38 : 1 }}
    >
      <Mark on={value} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="callout">{label}</T>
        {detail ? (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        ) : null}
      </View>
    </PressRow>
  );
});

/** The option a value names (`value` compares as JSON). */
const keyOfValue = (list: Option[], value: UiJson | undefined) => list.find((o) => JSON.stringify(o.value) === JSON.stringify(value))?.key ?? "";

export const Segmented = memo(function Segmented({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const list = options(node.props, UI_DRAW.segments);
  // With no value the first option is the start; a value that is none of them (a slider between two presets) is no option.
  const { value: key, show, until } = useOptimistic(node.props.value === undefined ? (list[0]?.key ?? "") : keyOfValue(list, json(node.props, "value")));
  if (!list.length) return null;
  // Past a handful it is a menu.
  if (optionCount(node.props) > UI_DRAW.segments) return <Select node={node} />;
  return (
    <Segments
      role="radio"
      label={str(node.props, "label") || list.map((o) => o.label).join(", ")}
      segments={list}
      index={list.findIndex((o) => o.key === key)}
      onChange={(i) => {
        const option = list[i]!;
        show(option.key);
        until(send(option.value));
      }}
    />
  );
});

/** A "Name   value ⌄" row whose menu grows out of the value (the app's `ValueMenu`). */
export const Select = memo(function Select({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const inset = useInset();
  const send = useSend(node, "onChange");
  const list = options(node.props, UI_DRAW.menuOptions);
  const { value: key, show, until } = useOptimistic<string>(keyOfValue(list, json(node.props, "value")));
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
          show(o.key);
          until(send(o.value));
        },
      }))}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: GAP.md, minHeight: TARGET, maxWidth: CONTROL_MAX }}
      valueStyle={{ maxWidth: label ? "60%" : "100%" }}
    >
      {(value) => (
        <>
          {label ? (
            <T variant="callout" numberOfLines={2} style={{ flexShrink: 1 }}>
              {label}
            </T>
          ) : null}
          {value(
            <View style={[{ flexDirection: "row", alignItems: "center", gap: 6 }, label ? null : { minHeight: 44, paddingStart: 16, paddingEnd: 12, borderRadius: radius.full, backgroundColor: inset ? alpha(colors.ink, dark ? 0.1 : 0.06) : colors.raised }]}>
              <T variant="callout" tone={current && !label ? "ink" : "secondary"} numberOfLines={1} style={{ flexShrink: 1 }}>
                {shown}
              </T>
              <Icon name="chevron.up.chevron.down" size={13} color={colors.secondary} />
            </View>,
          )}
        </>
      )}
    </ValueMenu>
  );
});

export const TextField = memo(function TextField({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const submit = useSend(node, "onSubmit");
  const { value: text, show, until } = useOptimistic(str(node.props, "value", ""));
  const label = str(node.props, "label");
  return (
    <View style={{ maxWidth: CONTROL_MAX }}>
    <Field
      label={label ?? "Text"}
      hideLabel={!label}
      value={text}
      placeholder={str(node.props, "placeholder")}
      multiline={bool(node.props, "multiline")}
      onChangeText={(next) => {
        show(next);
        // Typing is never pulled back mid-word: a field with no handler keeps what was typed.
        if (send.bound) until(send(next));
      }}
      onSubmitEditing={() => void submit(text)}
      returnKeyType={handler(node.props, "onSubmit") ? "send" : "done"}
    />
    </View>
  );
});

export const NumberField = memo(function NumberField({ node }: { node: UiElement }) {
  const send = useSend(node, "onChange");
  const min = num(node.props, "min", -Infinity);
  const max = num(node.props, "max", Infinity);
  const value = num(node.props, "value", 0);
  const { value: draft, show, until } = useOptimistic(String(value));
  const label = str(node.props, "label");
  const commit = () => {
    const next = Number(draft);
    const bounded = draft.trim() === "" || !Number.isFinite(next) ? value : Math.min(max, Math.max(min, next));
    show(String(bounded));
    until(bounded !== value ? send(bounded) : Promise.resolve());
  };
  const step = num(node.props, "step", 1) || 1;
  const now = Number(draft) || 0;
  const move = (by: number) => {
    const next = Math.min(max, Math.max(min, Number((now + by * step).toFixed(6))));
    if (next === now) return;
    tick();
    show(String(next));
    until(send(next));
  };
  return (
    <Stepper label={label} name={label ?? "Number"} canLess={now > min} canMore={now < max} onLess={() => move(-1)} onMore={() => move(1)}>
    <Field
      label={label ?? "Number"}
      hideLabel
      value={draft}
      keyboardType="decimal-pad"
      onChangeText={show}
      onBlur={commit}
      onSubmitEditing={commit}
      style={{ fontVariant: ["tabular-nums"], textAlign: "center" }}
    />
    </Stepper>
  );
});

/** A number with a step either side of it: one tap for the next one, or type it. */
function Stepper({ label, name, canLess, canMore, onLess, onMore, children }: { label?: string; name: string; canLess: boolean; canMore: boolean; onLess: () => void; onMore: () => void; children: ReactNode }) {
  const { colors, dark } = useTheme();
  const width = useWidth();
  const factor = useTextFactor();
  const step = (icon: "minus" | "plus", can: boolean, press: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={`${icon === "minus" ? "Less" : "More"}: ${name}`} accessibilityState={{ disabled: !can }} disabled={!can} onPress={press} hitSlop={4} style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: alpha(colors.ink, (dark ? 0.12 : 0.07) + (pressed ? 0.06 : 0)), opacity: can ? 1 : 0.4 })}>
      <Icon name={icon} size={18} color={colors.ink} />
    </Pressable>
  );
  // Its name leads the line, or stands over it where the line has no room for the longest word.
  const over = !!label && width < STEPPER + 12 + wordWidth(label, 16) * factor;
  const title = label ? <T variant="callout" style={[{ minWidth: 0, fontWeight: "500" }, over ? null : { flex: 1 }]}>{label}</T> : null;
  return (
    <View style={{ gap: GAP.xs, maxWidth: CONTROL_MAX }}>
      {over ? title : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: TARGET }}>
        {over ? null : title}
        {step("minus", canLess, onLess)}
        <View style={{ width: 72 }}>{children}</View>
        {step("plus", canMore, onMore)}
      </View>
    </View>
  );
}

/**
 * One tap answers: the options are one grouped list, each with an empty ring that says it can be picked. Choosing calls
 * `onChoose` with the option's value or, with no handler, replies in the thread as the reader. The chosen row settles
 * into its mark and the others go quiet; it reads the same after a restart and on another device, because the answer is
 * the conversation's (`answeredOption`). Tapping another option answers again.
 */
export const Choice = memo(function Choice({ node }: { node: UiElement }) {
  const { interactive, act, replies, canReply, kept, replied } = useUi();
  const send = useSend(node, "onChoose");
  const list = options(node.props, UI_DRAW.choices);
  const [picked, setPicked] = useKept<string | null>(node.id, () => keyOfValue(list, json(node.props, "value")) || null);
  // The session gives a Choice without `onChoose` a handler of its own. Replying through the host instead says which
  // Choice of the block was tapped.
  const bound = send.bound && !handler(node.props, "onChoose")!.startsWith("$choose:");
  // Without a handler the conversation is the only truth (an answer that could not be sent is not chosen); a handler's
  // choice is the reader's own tap until then.
  const answered = answeredOption(node.id, list, replies)?.key ?? null;
  const chosen = bound ? (picked ?? answered) : (answered ?? picked);
  const open = interactive && (bound || canReply);
  const label = str(node.props, "label");
  const choose = (option: Option) => {
    if (!open || option.key === chosen) return;
    if (bound || replies === undefined) setPicked(option.key);
    if (bound)
      void send(option.value).then(async (acted) => {
        // Not sent: the options are open again, unless the reader has moved on.
        if (acted.includes("reply") && !(await replied()) && kept.get(node.id) === option.key) setPicked(null);
      });
    else act({ kind: "reply", text: option.label, label: option.label, value: option.value, node: node.id });
  };
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ gap: GAP.sm, minWidth: 0 }}>
      {label ? (
        <T variant="label" style={{ fontWeight: "600" }} accessibilityRole="header">
          {label}
        </T>
      ) : null}
      <UiChildren nodes={node.children} />
      <GroupSurface>
        {list.map((option, i) => {
          const on = chosen === option.key;
          const quiet = chosen !== null && !on;
          return (
            <View key={option.key}>
              {i > 0 ? <GroupLine /> : null}
              <PressRow
                accessibilityRole="radio"
                accessibilityLabel={option.label}
                accessibilityHint={option.detail}
                accessibilityState={{ checked: on, selected: on, disabled: !open }}
                disabled={!open}
                onPress={() => choose(option)}
              >
                <RowLine>
                  <Mark on={on} quiet={quiet} />
                  <Animated.View style={{ flex: 1, minWidth: 0, opacity: quiet ? 0.5 : 1, transitionProperty: "opacity", transitionDuration: DURATION.enter, transitionTimingFunction: CSS_EASE_OUT }}>
                    <T variant="callout" style={{ fontWeight: "500", lineHeight: 22 }}>
                      {option.label}
                    </T>
                    {option.detail ? (
                      <T variant="footnote" tone="secondary">
                        {option.detail}
                      </T>
                    ) : null}
                  </Animated.View>
                </RowLine>
              </PressRow>
            </View>
          );
        })}
      </GroupSurface>
      <LeftOut shown={list.length} total={optionCount(node.props)} noun="options" />
    </View>
  );
});
